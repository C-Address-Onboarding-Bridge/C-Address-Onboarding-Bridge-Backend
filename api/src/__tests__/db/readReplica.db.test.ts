/**
 * Read-replica routing against real Postgres (#1197). Skipped unless
 * TEST_DATABASE_URL points at a server where databases can be created.
 *
 * Two databases stand in for primary and replica, so each read shows which
 * one served it: a row exists only in the primary.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const suffix = `${process.pid}_${Date.now()}`;
const PRIMARY = `rr_primary_${suffix}`;
const REPLICA = `rr_replica_${suffix}`;
const urlFor = (db: string) => {
  const u = new URL(ADMIN_URL!);
  u.pathname = `/${db}`;
  return u.toString();
};

// Same columns as migrations 001 + 009.
const SCHEMA = `CREATE TABLE transactions (
  id TEXT PRIMARY KEY, tx_hash TEXT UNIQUE NOT NULL, status TEXT NOT NULL, source_addr TEXT NOT NULL,
  target_addr TEXT NOT NULL, token_addr TEXT NOT NULL, amount TEXT NOT NULL, fee_bps INTEGER NOT NULL DEFAULT 30,
  explorer_url TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, api_key_id TEXT NOT NULL DEFAULT 'legacy')`;

async function admin<T>(fn: (c: Client) => Promise<T>, url = ADMIN_URL!): Promise<T> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

describe.skipIf(!ADMIN_URL)('read replica routing (real Postgres)', () => {
  let db: typeof import('../../services/db');
  let tx: typeof import('../../services/transactions');
  let metrics: typeof import('../../services/metrics');

  beforeAll(async () => {
    await admin(async (c) => {
      for (const name of [PRIMARY, REPLICA]) await c.query(`CREATE DATABASE ${name} ENCODING 'UTF8' TEMPLATE template0`);
    });
    for (const name of [PRIMARY, REPLICA]) await admin((c) => c.query(SCHEMA), urlFor(name));
    await admin(
      (c) => c.query(`INSERT INTO transactions (id, tx_hash, status, source_addr, target_addr, token_addr, amount, created_at, updated_at, api_key_id) VALUES ('t1', 'h1', 'success', 'G', 'C', 'native', '10', 0, 0, 'tenant-a')`),
      urlFor(PRIMARY),
    );
    process.env.DATABASE_URL = urlFor(PRIMARY);
    process.env.DATABASE_REPLICA_URL = urlFor(REPLICA);
    process.env.DB_REPLICA_LAG_CHECK_INTERVAL_MS = '0';
    db = await import('../../services/db');
    tx = await import('../../services/transactions');
    metrics = await import('../../services/metrics');
  });

  afterAll(async () => {
    await db?.closePool();
    await admin(async (c) => {
      for (const name of [PRIMARY, REPLICA]) await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    });
  });

  it('the lag query runs on a real server (a primary reports 0)', async () => {
    db.getReadPool();
    await new Promise((r) => setTimeout(r, 200));
    expect(db.getReplicaStatus()).toEqual({ replicaConfigured: true, lagMs: 0, healthy: true });
  });

  it('list and stats reads go to the replica once it is known to be caught up', async () => {
    expect((await tx.listTransactions({ apiKeyId: 'tenant-a' })).data).toEqual([]);
    expect((await tx.getTransactionStats()).total).toBe(0);
  });

  it('a tenant that just wrote reads its own row from the primary; others still use the replica', async () => {
    db.markWrite('tenant-a');
    expect((await tx.listTransactions({ apiKeyId: 'tenant-a' })).data.map((r) => r.id)).toEqual(['t1']);
    expect((await tx.listTransactions({ apiKeyId: 'tenant-b' })).data).toEqual([]);
  });

  it('pool metrics are reported per target', async () => {
    const text = await metrics.register.metrics();
    expect(text).toMatch(/db_pool_connections_total\{target="primary"\} \d+/);
    expect(text).toMatch(/db_pool_connections_total\{target="replica"\} \d+/);
    expect(text).toMatch(/db_read_routes_total\{target="replica",reason="replica"\} [1-9]/);
    expect(text).toMatch(/db_read_routes_total\{target="primary",reason="read_your_writes"\} [1-9]/);
    expect(text).toMatch(/db_replica_lag_seconds 0/);
  });
});
