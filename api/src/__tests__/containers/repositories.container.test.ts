/**
 * Repository tests against real Postgres (#1199): the transactions read model
 * built by the real migrations, queried through the real service.
 * Runs under `npm run test:containers`; skipped when no database is available.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DB = `repo_${process.pid}_${Date.now()}`;
const dbUrl = () => {
  const u = new URL(ADMIN_URL!);
  u.pathname = `/${DB}`;
  return u.toString();
};

async function withAdmin(fn: (c: Client) => Promise<unknown>) {
  const c = new Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    await fn(c);
  } finally {
    await c.end();
  }
}

describe.skipIf(!ADMIN_URL)('transactions repository (real Postgres)', () => {
  let db: typeof import('../../services/db');
  let tx: typeof import('../../services/transactions');

  beforeAll(async () => {
    await withAdmin((c) => c.query(`CREATE DATABASE ${DB} ENCODING 'UTF8' TEMPLATE template0`));
    process.env.DATABASE_URL = dbUrl();
    delete process.env.DATABASE_REPLICA_URL;
    db = await import('../../services/db');
    tx = await import('../../services/transactions');
    const { migration001 } = await import('../../migrations/001_initial_schema');
    const { migration009 } = await import('../../migrations/009_transactions_api_key_id');
    const client = await db.getPool()!.connect();
    try {
      await migration001.up(client);
    } finally {
      client.release();
    }
    await migration009.up(undefined as never);
    await db.getPool()!.query(`
      INSERT INTO transactions (id, tx_hash, source_addr, target_addr, token_addr, status, amount, api_key_id, created_at, updated_at)
      SELECT id, hash, 'GSRC', 'CDST', 'native', status, amount, tenant, ms, ms FROM (VALUES
        ('a1', 'h1', 'success', '1000', 'tenant-a', ${Date.parse('2026-01-01T00:00:00Z')}::bigint),
        ('a2', 'h2', 'pending',   '50', 'tenant-a', ${Date.parse('2026-02-01T00:00:00Z')}::bigint),
        ('a3', 'h3', 'failed',  '7000', 'tenant-a', ${Date.parse('2026-03-01T00:00:00Z')}::bigint),
        ('b1', 'h4', 'success',   '10', 'tenant-b', ${Date.parse('2026-01-15T00:00:00Z')}::bigint)
      ) AS v(id, hash, status, amount, tenant, ms)`);
  });

  afterAll(async () => {
    await db?.closePool();
    if (ADMIN_URL) await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`));
  });

  it('scopes to the tenant', async () => {
    expect((await tx.listTransactions({ apiKeyId: 'tenant-b' })).data.map((r) => r.id)).toEqual(['b1']);
  });

  it('filters by status, date range and amount on the real column types', async () => {
    const ids = async (p: Parameters<typeof tx.listTransactions>[0]) => (await tx.listTransactions(p)).data.map((r) => r.id);
    expect(await ids({ apiKeyId: 'tenant-a', status: 'success' })).toEqual(['a1']);
    expect(await ids({ apiKeyId: 'tenant-a', fromDate: '2026-01-20T00:00:00Z', toDate: '2026-02-20T00:00:00Z' })).toEqual(['a2']);
    expect(await ids({ apiKeyId: 'tenant-a', minAmount: '100', maxAmount: '5000' })).toEqual(['a1']);
  });

  it('pages with a cursor until hasMore is false', async () => {
    const first = await tx.listTransactions({ apiKeyId: 'tenant-a', limit: 2 });
    expect(first.data.map((r) => r.id)).toEqual(['a1', 'a2']);
    expect(first).toMatchObject({ hasMore: true, nextCursor: 'a2' });
    const second = await tx.listTransactions({ apiKeyId: 'tenant-a', limit: 2, cursor: first.nextCursor! });
    expect(second.data.map((r) => r.id)).toEqual(['a3']);
    expect(second).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it('maps the stored row: epoch-ms created_at to ISO, defaults for columns the table lacks', async () => {
    const [row] = (await tx.listTransactions({ apiKeyId: 'tenant-b' })).data;
    expect(row).toEqual({
      id: 'b1', txHash: 'h4', sourceAddr: 'GSRC', targetAddr: 'CDST', status: 'success',
      amount: '10', fee: '0', currency: 'XLM', apiKeyId: 'tenant-b', createdAt: '2026-01-15T00:00:00.000Z',
    });
  });

  it('aggregates stats across tenants', async () => {
    expect(await tx.getTransactionStats()).toEqual({ total: 4, byStatus: { pending: 1, success: 2, failed: 1 } });
  });
});
