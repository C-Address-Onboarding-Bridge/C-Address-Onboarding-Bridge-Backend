/**
 * Monthly partitioning against real Postgres (#1196): the dual-write
 * triggers, the partition creation job, backfill and retention.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, type Pool } from 'pg';
import { runPartitionMaintenance } from '../../jobs/processors/partitionMaintenance';
import { PARTITIONED_TABLES, backfillBatch, dropExpiredPartitions, ensureMonthlyPartitions } from '../../services/partitions';
import { withSystemAccess } from '../../services/tenantDb';
import { applyMigrations, createDatabase, hasTestDatabase, pool } from './testDatabase';

const [TX, AUDIT] = PARTITIONED_TABLES;
const NOW = Date.UTC(2026, 11, 21); // 21 Dec 2026
const at = (y: number, m: number, d = 15) => Date.UTC(y, m - 1, d);

describe.skipIf(!hasTestDatabase)('monthly partitions (#1196)', () => {
  let db: Awaited<ReturnType<typeof createDatabase>>;
  let c: Client;
  let p: Pool;

  const insertTx = (id: string, createdAt: number, tenant = 'key-a') =>
    c.query(
      `INSERT INTO transactions (id, tx_hash, status, source_addr, target_addr, token_addr, amount, created_at, updated_at, api_key_id)
       VALUES ($1, $1 || '-h', 'pending', 'GSRC', 'CTARGET', 'CTOKEN', '10', $2, $2, $3)`,
      [id, createdAt, tenant],
    );
  const whereIs = async (table: string, id: string) =>
    (await c.query(`SELECT tableoid::regclass::TEXT AS part FROM ${table} WHERE id = $1`, [id])).rows.map((r) => r.part);
  const partitions = async (parent: string) =>
    (
      await c.query(
        `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = $1::regclass ORDER BY 1`,
        [parent],
      )
    ).rows.map((r) => r.relname);

  beforeAll(async () => {
    db = await createDatabase('partitions');
    await applyMigrations(db.url);
    c = new Client({ connectionString: db.url });
    await c.connect();
    p = pool(db.url);
  });
  afterAll(async () => {
    await p?.end();
    await c?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    // Start each test from an empty, unpartitioned state.
    await c.query('TRUNCATE transactions, audit_log_checkpoints, audit_log_entries CASCADE');
    for (const t of PARTITIONED_TABLES) {
      for (const name of await partitions(t.parent)) {
        if (!name.endsWith('_default')) await c.query(`DROP TABLE ${name}`);
      }
      await c.query(`TRUNCATE ${t.parent}`);
    }
  });

  it('mirrors inserts, updates and deletes into the partitioned table', async () => {
    await insertTx('m1', at(2026, 12));
    await c.query(`UPDATE transactions SET status = 'success' WHERE id = 'm1'`);
    expect((await c.query(`SELECT status FROM transactions_partitioned WHERE id = 'm1'`)).rows).toEqual([{ status: 'success' }]);
    await c.query(`DELETE FROM transactions WHERE id = 'm1'`);
    expect((await c.query(`SELECT 1 FROM transactions_partitioned WHERE id = 'm1'`)).rowCount).toBe(0);
  });

  it('creates this month and the months ahead, and is idempotent', async () => {
    const created = await withSystemAccess(p, (cl) => ensureMonthlyPartitions(cl, TX, { now: NOW, monthsAhead: 2 }));
    expect(created).toEqual([
      'transactions_partitioned_y2026m12',
      'transactions_partitioned_y2027m01',
      'transactions_partitioned_y2027m02',
    ]);
    expect(await withSystemAccess(p, (cl) => ensureMonthlyPartitions(cl, TX, { now: NOW, monthsAhead: 2 }))).toEqual([]);

    await insertTx('jan', at(2027, 1));
    expect(await whereIs('transactions_partitioned', 'jan')).toEqual(['transactions_partitioned_y2027m01']);
    // Beyond the horizon still lands somewhere: DEFAULT.
    await insertTx('far', at(2027, 9));
    expect(await whereIs('transactions_partitioned', 'far')).toEqual(['transactions_partitioned_default']);
  });

  it('moves historical rows out of DEFAULT into their own months', async () => {
    await insertTx('sep', at(2026, 9));
    await insertTx('oct', at(2026, 10, 1));
    expect(await whereIs('transactions_partitioned', 'sep')).toEqual(['transactions_partitioned_default']);

    const created = await withSystemAccess(p, (cl) => ensureMonthlyPartitions(cl, TX, { now: NOW, monthsAhead: 0 }));
    expect(created).toEqual([
      'transactions_partitioned_y2026m09',
      'transactions_partitioned_y2026m10',
      'transactions_partitioned_y2026m11',
      'transactions_partitioned_y2026m12',
    ]);
    expect(await whereIs('transactions_partitioned', 'sep')).toEqual(['transactions_partitioned_y2026m09']);
    expect(await whereIs('transactions_partitioned', 'oct')).toEqual(['transactions_partitioned_y2026m10']);
    expect((await c.query('SELECT COUNT(*)::INT AS n FROM transactions_partitioned_default')).rows[0].n).toBe(0);
  });

  it('new transaction partitions deny direct access (RLS on, no policy of their own)', async () => {
    await withSystemAccess(p, (cl) => ensureMonthlyPartitions(cl, TX, { now: NOW, monthsAhead: 0 }));
    const { rows } = await c.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'transactions_partitioned_y2026m12'`,
    );
    expect(rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it('backfills rows that predate the trigger, in batches, idempotently', async () => {
    await c.query('ALTER TABLE transactions DISABLE TRIGGER trg_mirror_transactions');
    for (let i = 0; i < 7; i++) await insertTx(`old${i}`, at(2026, 6 + (i % 3)));
    await c.query('ALTER TABLE transactions ENABLE TRIGGER trg_mirror_transactions');
    await insertTx('live', at(2026, 12)); // already mirrored by the trigger

    let next: unknown[] | null = null;
    let copied = 0;
    let rounds = 0;
    do {
      const r = await withSystemAccess(p, (cl) => backfillBatch(cl, TX, { after: next, batchSize: 3 }));
      copied += r.copied;
      next = r.next;
      rounds++;
    } while (next && rounds < 10);
    expect(copied).toBe(7);
    expect((await c.query('SELECT COUNT(*)::INT AS n FROM transactions_partitioned')).rows[0].n).toBe(8);
    const again = await withSystemAccess(p, (cl) => backfillBatch(cl, TX, { batchSize: 100 }));
    expect(again).toEqual({ copied: 0, next: null });
  });

  it('retention drops whole expired months only', async () => {
    for (const [id, y, m] of [['jun', 2026, 6], ['aug', 2026, 8], ['sep', 2026, 9], ['dec', 2026, 12]] as const) {
      await insertTx(id, at(y, m));
    }
    await withSystemAccess(p, (cl) => ensureMonthlyPartitions(cl, TX, { now: NOW, monthsAhead: 0 }));
    // Keep 3 months: Sep, Oct, Nov, Dec stay (cutoff = 1 Sep 2026).
    const r = await withSystemAccess(p, (cl) => dropExpiredPartitions(cl, TX, { retentionMonths: 3, now: NOW }));
    expect(r.dropped).toEqual(['transactions_partitioned_y2026m06', 'transactions_partitioned_y2026m07', 'transactions_partitioned_y2026m08']);
    expect((await c.query('SELECT id FROM transactions_partitioned ORDER BY id')).rows.map((x) => x.id)).toEqual(['dec', 'sep']);
    await expect(withSystemAccess(p, (cl) => dropExpiredPartitions(cl, TX, { retentionMonths: 0 }))).rejects.toThrow();
  });

  it('keeps an expired audit month until a published checkpoint covers it', async () => {
    const audit = (seq: number, createdAt: number) =>
      c.query(
        `INSERT INTO audit_log_entries (sequence, id, event_type, actor, payload, previous_hash, hash, created_at, retention_until)
         VALUES ($1::BIGINT, 'a' || $1::TEXT, 'admin_operation', 'ops', '{}', 'p' || $1::TEXT, 'h' || $1::TEXT, $2, $2)`,
        [seq, createdAt],
      );
    await audit(1, at(2026, 1));
    await audit(2, at(2026, 2));
    await withSystemAccess(p, (cl) => ensureMonthlyPartitions(cl, AUDIT, { now: NOW, monthsAhead: 0 }));

    let r = await withSystemAccess(p, (cl) => dropExpiredPartitions(cl, AUDIT, { retentionMonths: 6, now: NOW }));
    // Empty expired months have nothing to protect; months with entries wait for a checkpoint.
    expect(r.dropped).toEqual([
      'audit_log_entries_partitioned_y2026m03',
      'audit_log_entries_partitioned_y2026m04',
      'audit_log_entries_partitioned_y2026m05',
    ]);
    expect(r.kept).toEqual(['audit_log_entries_partitioned_y2026m01', 'audit_log_entries_partitioned_y2026m02']);

    await c.query(`INSERT INTO audit_log_checkpoints (sequence, hash, published_at, publisher, publication_ref) VALUES (1, 'h1', 0, 'test', 'ref')`);
    r = await withSystemAccess(p, (cl) => dropExpiredPartitions(cl, AUDIT, { retentionMonths: 6, now: NOW }));
    expect(r.dropped).toEqual(['audit_log_entries_partitioned_y2026m01']);
    expect(r.kept).toEqual(['audit_log_entries_partitioned_y2026m02']); // sequence 2 is past the checkpoint
  });

  it('the maintenance job runs both tables end to end', async () => {
    await insertTx('nov', at(2026, 11));
    const report = await runPartitionMaintenance(p, {
      now: NOW,
      monthsAhead: 1,
      retentionMonths: { transactions_partitioned: 24 },
    });
    expect(report.created).toEqual([
      'transactions_partitioned_y2026m11',
      'transactions_partitioned_y2026m12',
      'transactions_partitioned_y2027m01',
      'audit_log_entries_partitioned_y2026m12',
      'audit_log_entries_partitioned_y2027m01',
    ]);
    expect(report.dropped).toEqual([]);
    expect((await runPartitionMaintenance(p, { now: NOW, monthsAhead: 1 })).created).toEqual([]);
  });
});
