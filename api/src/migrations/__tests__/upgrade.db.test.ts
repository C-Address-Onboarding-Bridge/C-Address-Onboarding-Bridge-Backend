/**
 * Upgrade test (#1200): migrate a *populated* database from the first schema
 * to the latest, the way production upgrades happen, and check that data and
 * the queries the app relies on survive.
 *
 *   1. fresh database, migration 001 only, via the real MigrationRunner
 *   2. load fixtures/schema-001-seed.sql
 *   3. run every registered migration (registry.ts, same list as `npm run migrate`)
 *   4. compare every seeded value; run representative queries
 *
 * It also proves it can fail: a deliberately data-losing migration must be
 * caught by the same comparison.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import type { Migration, MigrationRunner as Runner } from '../runner';
import { createDatabase, hasTestDatabase } from '../../__tests__/db/testDatabase';
import { diffSnapshots, MISSING, snapshot, type Snapshot } from './dataSnapshot';

const seed = readFileSync(path.join(__dirname, 'fixtures', 'schema-001-seed.sql'), 'utf8');

describe.skipIf(!hasTestDatabase)('upgrade from the first schema with seeded data (#1200)', () => {
  let db: Awaited<ReturnType<typeof createDatabase>>;
  let c: Client;
  let MigrationRunner: typeof Runner;
  let MIGRATIONS: readonly Migration[];
  let closePool: () => Promise<void>;
  let before: Snapshot;

  beforeAll(async () => {
    db = await createDatabase('upgrade');
    // config reads DATABASE_URL at import, so point it at this database first.
    process.env.DATABASE_URL = db.url;
    ({ MigrationRunner } = await import('../runner'));
    ({ MIGRATIONS } = await import('../registry'));
    ({ closePool } = await import('../../services/db'));
    c = new Client({ connectionString: db.url });
    await c.connect();

    const first = new MigrationRunner();
    first.register(MIGRATIONS[0]!);
    expect((await first.migrate()).applied).toEqual(['001']);
    await c.query(seed);
    before = await snapshot(c);
  }, 60_000);

  afterAll(async () => {
    await closePool?.();
    await c?.end();
    await db?.drop();
  });

  const runner = (extra: Migration[] = []) => {
    const r = new MigrationRunner();
    for (const m of [...MIGRATIONS, ...extra]) r.register(m);
    return r;
  };

  it('the fixture covers every seeded table', () => {
    expect(before['transactions']!.size).toBe(5);
    expect(before['webhook_registrations']!.size).toBe(2);
    expect(before['webhook_delivery_log']!.size).toBe(2);
    expect(before['webhook_dlq']!.size).toBe(1);
  });

  it('applies every later migration to the populated database', async () => {
    const { applied, skipped } = await runner().migrate();
    expect(skipped).toEqual(['001']);
    expect(applied).toEqual(MIGRATIONS.slice(1).map((m) => m.version));
  }, 60_000);

  it('keeps every seeded row and value', async () => {
    expect(diffSnapshots(before, await snapshot(c))).toEqual([]);
  });

  it('is idempotent: a second run applies nothing', async () => {
    expect((await runner().migrate()).applied).toEqual([]);
  });

  it('keeps the queries the app relies on working', async () => {
    // Migration 009 attributes pre-existing transactions to the 'legacy' key.
    const legacy = await c.query(`SELECT id FROM transactions WHERE api_key_id = 'legacy' ORDER BY id`);
    expect(legacy.rows.map((r) => r.id)).toEqual(['tx-0001', 'tx-0002', 'tx-0003', 'tx-0004', 'tx-0005']);

    // getTransactionStats
    const stats = await c.query(`SELECT status, COUNT(*)::INT AS n FROM transactions GROUP BY status ORDER BY status`);
    expect(stats.rows).toEqual([
      { status: 'failed', n: 1 },
      { status: 'pending', n: 1 },
      { status: 'success', n: 3 },
    ]);

    // Lookup by hash (the covering unique index from 005 survives 008).
    const byHash = await c.query(`SELECT id FROM transactions WHERE tx_hash = $1`, [
      'a1f0000000000000000000000000000000000000000000000000000000000004',
    ]);
    expect(byHash.rows).toEqual([{ id: 'tx-0004' }]);

    // webhookRetry's lookup
    const hook = await c.query(`SELECT url, secret, active FROM webhook_registrations WHERE id = 'wh-0001'`);
    expect(hook.rows).toEqual([{ url: 'https://hooks.example.test/one', secret: 'whsec_seed_one', active: true }]);

    // A query over the time range still hits the right rows (created_at is epoch ms).
    const range = await c.query(`SELECT id FROM transactions WHERE created_at >= $1 AND created_at < $2 ORDER BY id`, [
      Date.UTC(2025, 0, 1),
      Date.UTC(2026, 0, 1),
    ]);
    expect(range.rows.map((r) => r.id)).toEqual(['tx-0003', 'tx-0004', 'tx-0005']);
  });

  it('copies the seeded history into the partitioned tables without loss (#1196)', async () => {
    const { runPartitionMaintenance } = await import('../../jobs/processors/partitionMaintenance');
    const { backfillBatch, PARTITIONED_TABLES } = await import('../../services/partitions');
    const { getPool } = await import('../../services/db');
    const { withSystemAccess } = await import('../../services/tenantDb');
    const pool = getPool()!;
    let next: unknown[] | null = null;
    do {
      next = (await withSystemAccess(pool, (cl) => backfillBatch(cl, PARTITIONED_TABLES[0]!, { after: next, batchSize: 2 }))).next;
    } while (next);
    await runPartitionMaintenance(pool, { now: Date.UTC(2026, 11, 21), monthsAhead: 1 });

    const copy = await c.query(
      `SELECT id, amount, created_at::TEXT AS created_at, tableoid::regclass::TEXT AS part FROM transactions_partitioned ORDER BY id`,
    );
    expect(copy.rows.map((r) => [r.id, r.amount, r.created_at])).toEqual(
      [...before['transactions']!.values()].map((r) => [r['id'], r['amount'], r['created_at']]),
    );
    expect(copy.rows.find((r) => r.id === 'tx-0001')!.part).toBe('transactions_partitioned_y2024m01');
  });

  it('fails on a data-losing migration', async () => {
    const lossy: Migration = {
      version: '999',
      name: 'deliberately_lossy',
      async up(client) {
        await client.query(`ALTER TABLE transactions DROP COLUMN explorer_url`);
        await client.query(`UPDATE transactions SET amount = '0' WHERE id = 'tx-0003'`);
        await client.query(`DELETE FROM webhook_dlq`);
      },
      async down() {},
    };
    expect((await runner([lossy]).migrate()).applied).toEqual(['999']);
    const problems = diffSnapshots(before, await snapshot(c));
    expect(problems).toContain(`transactions[tx-0001].explorer_url: "https://stellar.expert/explorer/testnet/tx/a1f0001" -> "${MISSING}"`);
    expect(problems).toContain('transactions[tx-0003].amount: "922337203685477580700" -> "0"');
    expect(problems).toContain('webhook_dlq[dlq-0001]: row lost');
  });
});
