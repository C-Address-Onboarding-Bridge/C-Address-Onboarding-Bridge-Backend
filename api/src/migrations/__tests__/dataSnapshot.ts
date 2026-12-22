import type { Client } from 'pg';

/**
 * Data-survival checks for the upgrade test (#1200): a text snapshot of every
 * seeded table and column, and a diff that names each lost row or value.
 * Only the columns fixtures/schema-001-seed.sql fills are compared, so later
 * migrations may freely add columns and rows-to-be-added stay out of scope.
 */
export const SEEDED: Record<string, { key: string; columns: string[] }> = {
  transactions: {
    key: 'id',
    columns: ['id', 'tx_hash', 'status', 'source_addr', 'target_addr', 'token_addr', 'amount', 'fee_bps', 'explorer_url', 'created_at', 'updated_at'],
  },
  webhook_registrations: { key: 'id', columns: ['id', 'url', 'secret', 'events', 'active', 'created_at'] },
  webhook_delivery_log: {
    key: 'id',
    columns: ['id', 'registration_id', 'event', 'status', 'attempts', 'response_status', 'error', 'created_at'],
  },
  webhook_dlq: { key: 'id', columns: ['id', 'registration_id', 'event', 'payload', 'attempts', 'last_error', 'created_at'] },
};

export const MISSING = '<missing column>';
export type Snapshot = Record<string, Map<string, Record<string, string | null>>>;

export async function snapshot(client: Client): Promise<Snapshot> {
  const out: Snapshot = {};
  for (const [table, { key, columns }] of Object.entries(SEEDED)) {
    const present = new Set(
      (
        await client.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
          [table],
        )
      ).rows.map((r) => r.column_name),
    );
    const rows = new Map<string, Record<string, string | null>>();
    if (present.has(key)) {
      // Timestamps are compared in UTC so a session time zone cannot fake a change.
      const select = columns.map((c) => (present.has(c) ? `"${c}"::TEXT AS "${c}"` : `NULL AS "${c}"`)).join(', ');
      await client.query(`SET TIME ZONE 'UTC'`);
      for (const row of (await client.query(`SELECT ${select} FROM "${table}" ORDER BY "${key}"`)).rows) {
        for (const c of columns) if (!present.has(c)) row[c] = MISSING;
        rows.set(String(row[key]), row);
      }
    }
    out[table] = rows;
  }
  return out;
}

/** Every difference between two snapshots, as readable lines. Empty means nothing was lost. */
export function diffSnapshots(before: Snapshot, after: Snapshot): string[] {
  const problems: string[] = [];
  for (const [table, rows] of Object.entries(before)) {
    const later = after[table] ?? new Map();
    for (const [key, row] of rows) {
      const now = later.get(key);
      if (!now) {
        problems.push(`${table}[${key}]: row lost`);
        continue;
      }
      for (const [col, value] of Object.entries(row)) {
        if (now[col] !== value) problems.push(`${table}[${key}].${col}: ${JSON.stringify(value)} -> ${JSON.stringify(now[col])}`);
      }
    }
  }
  return problems;
}
