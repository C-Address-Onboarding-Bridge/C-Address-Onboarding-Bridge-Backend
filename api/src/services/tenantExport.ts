import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { Pool, PoolClient } from 'pg';
import { logger } from '../logger';

/**
 * Per-tenant data export (#1185).
 *
 * What goes in is an explicit allowlist: every table names the columns it may
 * export and the column that scopes it to the tenant. Nothing is `SELECT *`,
 * so a column added later (or a secret column like api_keys.key_hash or
 * webhook_registrations.secret) never leaks into an export by default.
 * Every query is parameterised on the requesting tenant's key id.
 *
 * The export is built inside one REPEATABLE READ READ ONLY transaction, so it
 * is a consistent snapshot.
 */

type Scope =
  /** WHERE <column> = tenant */
  | { kind: 'column'; column: string }
  /** WHERE <column> IN (SELECT id FROM webhook_registrations WHERE api_key_id = tenant) */
  | { kind: 'webhook_registration'; column: string };

export interface ExportTableSpec {
  table: string;
  scope: Scope;
  columns: string[];
  orderBy: string;
}

export const EXPORT_TABLES: ExportTableSpec[] = [
  {
    // key_hash is deliberately not here; the signing secret is never stored in this table.
    table: 'api_keys',
    scope: { kind: 'column', column: 'id' },
    columns: ['id', 'name', 'created_by', 'created_at', 'updated_at', 'last_used_at', 'scopes', 'ip_whitelist', 'expires_at', 'rate_limit', 'revoked'],
    orderBy: 'id',
  },
  {
    table: 'api_key_audit_log',
    scope: { kind: 'column', column: 'key_id' },
    columns: ['id', 'ip', 'path', 'method', 'ts'],
    orderBy: 'ts, id',
  },
  {
    table: 'transactions',
    scope: { kind: 'column', column: 'api_key_id' },
    columns: ['id', 'tx_hash', 'status', 'source_addr', 'target_addr', 'token_addr', 'amount', 'fee_bps', 'explorer_url', 'created_at', 'updated_at'],
    orderBy: 'created_at, id',
  },
  {
    // `secret` (the HMAC signing secret) is deliberately not here.
    table: 'webhook_registrations',
    scope: { kind: 'column', column: 'api_key_id' },
    columns: ['id', 'url', 'events', 'active', 'created_at'],
    orderBy: 'created_at, id',
  },
  {
    table: 'webhook_delivery_log',
    scope: { kind: 'webhook_registration', column: 'registration_id' },
    columns: ['id', 'registration_id', 'event', 'status', 'attempts', 'response_status', 'error', 'created_at'],
    orderBy: 'created_at, id',
  },
  {
    table: 'webhook_dlq',
    scope: { kind: 'webhook_registration', column: 'registration_id' },
    columns: ['id', 'registration_id', 'event', 'payload', 'attempts', 'last_error', 'created_at'],
    orderBy: 'created_at, id',
  },
  {
    table: 'event_outbox',
    scope: { kind: 'column', column: 'api_key_id' },
    columns: ['id', 'event_type', 'payload', 'created_at', 'delivered_at', 'failed_at'],
    orderBy: 'id',
  },
];

/** Tables that hold no per-tenant key and are therefore never exported. */
export const NOT_EXPORTED = [
  { table: 'audit_log_entries', reason: 'platform-wide integrity chain; entries are not keyed by tenant' },
  { table: 'provider_orders', reason: 'on-ramp orders are keyed by provider user, not by API key' },
  { table: 'webhook_events', reason: 'inbound provider events, not keyed by tenant' },
  { table: 'analytics_metrics', reason: 'platform aggregates' },
];

const IDENT = /^[a-z_][a-z0-9_]*$/;
const q = (ident: string) => {
  if (!IDENT.test(ident)) throw new Error(`unsafe identifier: ${ident}`);
  return `"${ident}"`;
};

export interface ExportTableResult {
  columns: string[];
  rows: Record<string, unknown>[];
  truncated: boolean;
}

export interface TenantExportDocument {
  format: 'bridge-tenant-export/v1';
  apiKeyId: string;
  exportId: string;
  generatedAt: string;
  tables: Record<string, ExportTableResult>;
  omitted: Array<{ table: string; reason: string }>;
}

/** Build the export for one tenant from a client already inside a snapshot transaction. */
export async function buildTenantExport(
  client: Pick<PoolClient, 'query'>,
  apiKeyId: string,
  exportId: string,
  opts: { maxRowsPerTable?: number; now?: () => Date } = {},
): Promise<TenantExportDocument> {
  const maxRows = opts.maxRowsPerTable ?? 100_000;
  const present = await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1)`,
    [EXPORT_TABLES.map((t) => t.table)],
  );
  const columnsOf = new Map<string, Set<string>>();
  for (const r of present.rows) {
    if (!columnsOf.has(r.table_name)) columnsOf.set(r.table_name, new Set());
    columnsOf.get(r.table_name)!.add(r.column_name);
  }

  const doc: TenantExportDocument = {
    format: 'bridge-tenant-export/v1',
    apiKeyId,
    exportId,
    generatedAt: (opts.now?.() ?? new Date()).toISOString(),
    tables: {},
    omitted: [...NOT_EXPORTED],
  };
  const registrationsScoped = columnsOf.get('webhook_registrations')?.has('api_key_id') ?? false;

  for (const spec of EXPORT_TABLES) {
    const have = columnsOf.get(spec.table);
    if (!have) {
      doc.omitted.push({ table: spec.table, reason: 'table not present in this database' });
      continue;
    }
    // Fail closed: if the tenant scope cannot be applied, export nothing from the table.
    if (!have.has(spec.scope.column) || (spec.scope.kind === 'webhook_registration' && !registrationsScoped)) {
      doc.omitted.push({ table: spec.table, reason: 'no tenant column in this database; not exported' });
      continue;
    }
    const cols = spec.columns.filter((c) => have.has(c));
    const where =
      spec.scope.kind === 'column'
        ? `${q(spec.scope.column)} = $1`
        : `${q(spec.scope.column)} IN (SELECT id FROM webhook_registrations WHERE api_key_id = $1)`;
    const order = spec.orderBy
      .split(',')
      .map((c) => c.trim())
      .filter((c) => have.has(c))
      .map(q)
      .join(', ');
    const res = await client.query(
      `SELECT ${cols.map(q).join(', ')} FROM ${q(spec.table)} WHERE ${where}${order ? ` ORDER BY ${order}` : ''} LIMIT $2`,
      [apiKeyId, maxRows + 1],
    );
    doc.tables[spec.table] = {
      columns: cols,
      rows: res.rows.slice(0, maxRows),
      truncated: res.rows.length > maxRows,
    };
  }
  return doc;
}

export interface ExportRecord {
  id: string;
  apiKeyId: string;
  status: 'pending' | 'running' | 'ready' | 'failed' | 'expired';
  requestedAt: Date;
  completedAt: Date | null;
  expiresAt: Date | null;
  sizeBytes: number | null;
  sha256: string | null;
  summary: Record<string, number> | null;
  error: string | null;
}

const RECORD_COLUMNS = `id, api_key_id, status, requested_at, completed_at, expires_at, size_bytes, sha256, summary, error`;
type Row = {
  id: string;
  api_key_id: string;
  status: ExportRecord['status'];
  requested_at: Date;
  completed_at: Date | null;
  expires_at: Date | null;
  size_bytes: number | null;
  sha256: string | null;
  summary: Record<string, number> | null;
  error: string | null;
};
const toRecord = (r: Row): ExportRecord => ({
  id: r.id,
  apiKeyId: r.api_key_id,
  status: r.status,
  requestedAt: r.requested_at,
  completedAt: r.completed_at,
  expiresAt: r.expires_at,
  sizeBytes: r.size_bytes,
  sha256: r.sha256,
  summary: r.summary,
  error: r.error,
});

export class ExportInProgressError extends Error {
  constructor(readonly existingId: string) {
    super('an export is already in progress for this tenant');
  }
}

export async function requestExport(pool: Pool, apiKeyId: string): Promise<ExportRecord> {
  const id = `exp_${randomUUID()}`;
  try {
    const res = await pool.query<Row>(
      `INSERT INTO tenant_data_exports (id, api_key_id, status) VALUES ($1, $2, 'pending') RETURNING ${RECORD_COLUMNS}`,
      [id, apiKeyId],
    );
    return toRecord(res.rows[0]!);
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      const existing = await pool.query<{ id: string }>(
        `SELECT id FROM tenant_data_exports WHERE api_key_id = $1 AND status IN ('pending','running') LIMIT 1`,
        [apiKeyId],
      );
      throw new ExportInProgressError(existing.rows[0]?.id ?? 'unknown');
    }
    throw err;
  }
}

/** The tenant's own export, or null. Never returns another tenant's. */
export async function getExport(pool: Pool, apiKeyId: string, id: string): Promise<ExportRecord | null> {
  const res = await pool.query<Row>(`SELECT ${RECORD_COLUMNS} FROM tenant_data_exports WHERE id = $1 AND api_key_id = $2`, [id, apiKeyId]);
  return res.rows[0] ? toRecord(res.rows[0]) : null;
}

export async function listExports(pool: Pool, apiKeyId: string, limit = 20): Promise<ExportRecord[]> {
  const res = await pool.query<Row>(
    `SELECT ${RECORD_COLUMNS} FROM tenant_data_exports WHERE api_key_id = $1 ORDER BY requested_at DESC LIMIT $2`,
    [apiKeyId, limit],
  );
  return res.rows.map(toRecord);
}

export type DownloadResult =
  | { ok: true; record: ExportRecord; content: Buffer }
  | { ok: false; reason: 'not_found' | 'not_ready' | 'expired' };

export async function getExportContent(pool: Pool, apiKeyId: string, id: string, now = new Date()): Promise<DownloadResult> {
  const res = await pool.query<Row & { content: Buffer | null }>(
    `SELECT ${RECORD_COLUMNS}, content FROM tenant_data_exports WHERE id = $1 AND api_key_id = $2`,
    [id, apiKeyId],
  );
  const row = res.rows[0];
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.status === 'expired' || (row.expires_at && row.expires_at <= now)) return { ok: false, reason: 'expired' };
  if (row.status !== 'ready' || !row.content) return { ok: false, reason: 'not_ready' };
  return { ok: true, record: toRecord(row), content: row.content };
}

export interface ExportWorkerOptions {
  linkTtlMs?: number;
  leaseMs?: number;
  maxAttempts?: number;
  maxRowsPerTable?: number;
  maxBytes?: number;
  pollIntervalMs?: number;
  /** Called after each state change, for the audit log. Never receives content. */
  onEvent?: (event: 'completed' | 'failed' | 'expired', record: Pick<ExportRecord, 'id' | 'apiKeyId'> & Record<string, unknown>) => void;
}

/**
 * Builds pending exports. Safe to run on every replica: jobs are claimed with
 * FOR UPDATE SKIP LOCKED and a lease, so a crashed worker's job is picked up again.
 */
export class TenantExportWorker {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = true;
  private readonly o: Required<Omit<ExportWorkerOptions, 'onEvent'>> & Pick<ExportWorkerOptions, 'onEvent'>;

  constructor(
    private readonly pool: Pool,
    opts: ExportWorkerOptions = {},
  ) {
    this.o = {
      linkTtlMs: opts.linkTtlMs ?? 24 * 3600_000,
      leaseMs: opts.leaseMs ?? 10 * 60_000,
      maxAttempts: opts.maxAttempts ?? 3,
      maxRowsPerTable: opts.maxRowsPerTable ?? 100_000,
      maxBytes: opts.maxBytes ?? 50 * 1024 * 1024,
      pollIntervalMs: opts.pollIntervalMs ?? 5_000,
      onEvent: opts.onEvent,
    };
  }

  /** Claim and build one export. Returns its id, or null when there was nothing to do. */
  async runOnce(): Promise<string | null> {
    const claimed = await this.pool.query<{ id: string; api_key_id: string; attempts: number }>(
      `UPDATE tenant_data_exports e
          SET status = 'running', started_at = now(), attempts = e.attempts + 1,
              locked_until = now() + ($1::int * interval '1 millisecond')
        WHERE e.id = (
          SELECT id FROM tenant_data_exports
           WHERE status = 'pending' OR (status = 'running' AND locked_until < now())
           ORDER BY requested_at
           LIMIT 1
           FOR UPDATE SKIP LOCKED)
        RETURNING e.id, e.api_key_id, e.attempts`,
      [this.o.leaseMs],
    );
    const job = claimed.rows[0];
    if (!job) return null;

    try {
      const doc = await this.snapshot(job.api_key_id, job.id);
      const json = Buffer.from(JSON.stringify(doc));
      const content = gzipSync(json);
      if (content.length > this.o.maxBytes) throw new Error(`export is ${content.length} bytes, over the ${this.o.maxBytes} byte limit`);
      const summary = Object.fromEntries(Object.entries(doc.tables).map(([t, r]) => [t, r.rows.length]));
      const sha256 = createHash('sha256').update(json).digest('hex');
      const done = await this.pool.query(
        `UPDATE tenant_data_exports
            SET status = 'ready', completed_at = now(), locked_until = NULL, error = NULL,
                expires_at = now() + ($2::bigint * interval '1 millisecond'),
                content = $3, size_bytes = $4, sha256 = $5, summary = $6::jsonb
          WHERE id = $1 AND status = 'running'`,
        [job.id, this.o.linkTtlMs, content, content.length, sha256, JSON.stringify(summary)],
      );
      if (done.rowCount) this.o.onEvent?.('completed', { id: job.id, apiKeyId: job.api_key_id, sizeBytes: content.length, sha256, summary });
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      const giveUp = job.attempts >= this.o.maxAttempts;
      await this.pool.query(
        `UPDATE tenant_data_exports SET status = $2, locked_until = NULL, error = $3 WHERE id = $1`,
        [job.id, giveUp ? 'failed' : 'pending', message],
      );
      logger.warn({ exportId: job.id, attempts: job.attempts, giveUp, err: message }, 'tenant export failed');
      if (giveUp) this.o.onEvent?.('failed', { id: job.id, apiKeyId: job.api_key_id, error: message });
    }
    return job.id;
  }

  private async snapshot(apiKeyId: string, exportId: string): Promise<TenantExportDocument> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const doc = await buildTenantExport(client, apiKeyId, exportId, { maxRowsPerTable: this.o.maxRowsPerTable });
      await client.query('COMMIT');
      return doc;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Drop the bytes of exports past their link expiry. */
  async expire(): Promise<number> {
    const res = await this.pool.query<{ id: string; api_key_id: string }>(
      `UPDATE tenant_data_exports SET status = 'expired', content = NULL
        WHERE status = 'ready' AND expires_at <= now()
        RETURNING id, api_key_id`,
    );
    for (const r of res.rows) this.o.onEvent?.('expired', { id: r.id, apiKeyId: r.api_key_id });
    return res.rowCount ?? 0;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const tick = async () => {
      if (this.stopped) return;
      let did: string | null = null;
      this.running = (async () => {
        await this.expire();
        did = await this.runOnce();
      })().catch((err) => logger.error({ err: err instanceof Error ? err.message : err }, 'tenant export worker tick failed'));
      await this.running;
      this.running = null;
      if (this.stopped) return;
      this.timer = setTimeout(() => void tick(), did ? 0 : this.o.pollIntervalMs);
      this.timer.unref?.();
    };
    void tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }
}
