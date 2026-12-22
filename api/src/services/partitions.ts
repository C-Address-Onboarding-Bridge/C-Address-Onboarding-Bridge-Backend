import type { PoolClient } from 'pg';

/**
 * Monthly range partitions (#1196, migration 011).
 *
 * Partitions are named `<parent>_yYYYYmMM` and cover one UTC calendar month of
 * `created_at` (epoch milliseconds): FROM the first millisecond of the month
 * TO the first millisecond of the next.
 *
 * All functions take an open client and run their statements on it; the
 * caller decides the transaction and RLS context (the job uses
 * withSystemAccess, because maintenance spans tenants).
 */

export interface PartitionedTable {
  /** The partitioned table. */
  parent: string;
  /** The live table it mirrors until the swap (backfill source). */
  source: string;
  /** Primary-key columns, partition key last. */
  key: readonly string[];
  /** Turn on RLS for each new partition, so direct access to it is denied. */
  rls: boolean;
  /** Only drop a month once every row in it is covered by a published audit checkpoint. */
  requireCheckpoint: boolean;
}

export const PARTITIONED_TABLES: readonly PartitionedTable[] = [
  { parent: 'transactions_partitioned', source: 'transactions', key: ['id', 'created_at'], rls: true, requireCheckpoint: false },
  {
    parent: 'audit_log_entries_partitioned',
    source: 'audit_log_entries',
    key: ['sequence', 'created_at'],
    rls: false,
    requireCheckpoint: true,
  },
];

export interface MonthRange {
  /** `yYYYYmMM` */
  suffix: string;
  fromMs: number;
  toMs: number;
}

/** The UTC month containing `at`, shifted by `offset` months. Pure. */
export function monthRange(at: Date | number, offset = 0): MonthRange {
  const d = new Date(at);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + offset;
  const from = Date.UTC(y, m, 1);
  const to = Date.UTC(y, m + 1, 1);
  const start = new Date(from);
  const suffix = `y${start.getUTCFullYear()}m${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
  return { suffix, fromMs: from, toMs: to };
}

/** Months from the one containing `fromMs` through `monthsAhead` months after `now`. Pure. */
export function monthsToCover(now: Date | number, monthsAhead: number, fromMs?: number | null): MonthRange[] {
  const first = fromMs != null && fromMs < monthRange(now).fromMs ? monthRange(fromMs) : monthRange(now);
  const last = monthRange(now, monthsAhead);
  const out: MonthRange[] = [];
  for (let r = first; r.fromMs <= last.fromMs; r = monthRange(r.fromMs, 1)) out.push(r);
  return out;
}

const ident = (name: string): string => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`unsafe identifier: ${name}`);
  return `"${name}"`;
};

async function existingPartitions(client: PoolClient, parent: string): Promise<Set<string>> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT c.relname AS name
       FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = $1::regclass`,
    [parent],
  );
  return new Set(rows.map((r) => r.name));
}

/**
 * Make sure a partition exists for every month from the oldest row parked in
 * the DEFAULT partition (or this month) through `monthsAhead` months ahead.
 * Rows already in DEFAULT for a month are moved into that month's partition
 * (Postgres refuses to create a partition whose range DEFAULT still holds).
 * Idempotent. Returns the partitions it created.
 */
export async function ensureMonthlyPartitions(
  client: PoolClient,
  table: PartitionedTable,
  opts: { now?: Date | number; monthsAhead?: number } = {},
): Promise<string[]> {
  const parent = table.parent;
  const def = `${parent}_default`;
  const { rows } = await client.query<{ min: string | null }>(`SELECT MIN(created_at)::TEXT AS min FROM ${ident(def)}`);
  const oldest = rows[0]?.min != null ? Number(rows[0].min) : null;
  const existing = await existingPartitions(client, parent);
  const created: string[] = [];

  for (const month of monthsToCover(opts.now ?? Date.now(), opts.monthsAhead ?? 3, oldest)) {
    const name = `${parent}_${month.suffix}`;
    if (existing.has(name)) continue;
    const bounds = `FOR VALUES FROM (${month.fromMs}) TO (${month.toMs})`;
    const parked = await client.query(
      `SELECT 1 FROM ${ident(def)} WHERE created_at >= $1 AND created_at < $2 LIMIT 1`,
      [month.fromMs, month.toMs],
    );
    if (parked.rowCount) {
      // Carve the month out of DEFAULT: build it standalone, move its rows, attach.
      await client.query(`CREATE TABLE ${ident(name)} (LIKE ${ident(parent)} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`);
      await client.query(
        `WITH moved AS (DELETE FROM ${ident(def)} WHERE created_at >= $1 AND created_at < $2 RETURNING *)
         INSERT INTO ${ident(name)} SELECT * FROM moved`,
        [month.fromMs, month.toMs],
      );
      await client.query(`ALTER TABLE ${ident(parent)} ATTACH PARTITION ${ident(name)} ${bounds}`);
    } else {
      await client.query(`CREATE TABLE ${ident(name)} PARTITION OF ${ident(parent)} ${bounds}`);
    }
    if (table.rls) {
      // Policies apply through the parent only; with RLS on and no policy of
      // its own, the partition denies direct access by default.
      await client.query(`ALTER TABLE ${ident(name)} ENABLE ROW LEVEL SECURITY`);
      await client.query(`ALTER TABLE ${ident(name)} FORCE ROW LEVEL SECURITY`);
    }
    created.push(name);
  }
  return created;
}

export interface RetentionResult {
  dropped: string[];
  /** Expired months kept because no published checkpoint covers them yet. */
  kept: string[];
}

/**
 * Retention: drop monthly partitions that end before the start of the month
 * `retentionMonths` months ago. Dropping a partition is instant and leaves no
 * bloat, unlike a DELETE. For the audit log a month is only dropped once its
 * last sequence is covered by a published checkpoint, so the hash chain can
 * still be verified from that checkpoint onwards.
 */
export async function dropExpiredPartitions(
  client: PoolClient,
  table: PartitionedTable,
  opts: { retentionMonths: number; now?: Date | number },
): Promise<RetentionResult> {
  if (!Number.isInteger(opts.retentionMonths) || opts.retentionMonths < 1) {
    throw new Error('retentionMonths must be a positive integer');
  }
  const cutoff = monthRange(opts.now ?? Date.now(), -opts.retentionMonths).fromMs;
  const result: RetentionResult = { dropped: [], kept: [] };
  const pattern = new RegExp(`^${table.parent}_y(\\d{4})m(\\d{2})$`);

  const names = [...(await existingPartitions(client, table.parent))].sort();
  for (const name of names) {
    const m = name.match(pattern);
    if (!m) continue; // DEFAULT and anything hand-made
    const range = monthRange(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
    if (range.toMs > cutoff) continue;

    if (table.requireCheckpoint) {
      const { rows } = await client.query<{ covered: boolean }>(
        `SELECT COALESCE((SELECT MAX(sequence) FROM ${ident(name)}), -1)
                  <= COALESCE((SELECT MAX(sequence) FROM audit_log_checkpoints), -1) AS covered`,
      );
      if (!rows[0]?.covered) {
        result.kept.push(name);
        continue;
      }
    }
    await client.query(`ALTER TABLE ${ident(table.parent)} DETACH PARTITION ${ident(name)}`);
    await client.query(`DROP TABLE ${ident(name)}`);
    result.dropped.push(name);
  }
  return result;
}

export interface BackfillResult {
  copied: number;
  /** Key of the last row looked at; pass it back to continue. Null when done. */
  next: unknown[] | null;
}

/**
 * Copy one batch of pre-existing rows from the live table into the
 * partitioned one, in key order. Rows the trigger already mirrored are
 * skipped (ON CONFLICT DO NOTHING), so it is safe to run while traffic flows
 * and to repeat. Call until `next` is null.
 */
export async function backfillBatch(
  client: PoolClient,
  table: PartitionedTable,
  opts: { after?: unknown[] | null; batchSize?: number } = {},
): Promise<BackfillResult> {
  const keys = table.key.map(ident).join(', ');
  const batchSize = opts.batchSize ?? 5000;
  const after = opts.after ?? null;
  const where = after ? `WHERE (${keys}) > (${table.key.map((_, i) => `$${i + 2}`).join(', ')})` : '';
  const { rows } = await client.query<{ copied: string; last: unknown[] | null }>(
    `WITH batch AS (
       SELECT * FROM ${ident(table.source)} ${where} ORDER BY ${keys} LIMIT $1
     ), ins AS (
       INSERT INTO ${ident(table.parent)}
         SELECT r.* FROM batch b, jsonb_populate_record(NULL::${ident(table.parent)}, to_jsonb(b)) r
         ON CONFLICT DO NOTHING RETURNING 1
     )
     SELECT (SELECT COUNT(*) FROM ins)::TEXT AS copied,
            (SELECT ARRAY[${table.key.map((k) => `${ident(k)}::TEXT`).join(', ')}]
               FROM batch ORDER BY ${keys} DESC LIMIT 1) AS last,
            (SELECT COUNT(*) FROM batch)::INT AS seen`,
    [batchSize, ...(after ?? [])],
  );
  const row = rows[0] as { copied: string; last: unknown[] | null; seen?: number };
  const seen = Number(row.seen ?? 0);
  return { copied: Number(row.copied), next: seen < batchSize ? null : row.last };
}
