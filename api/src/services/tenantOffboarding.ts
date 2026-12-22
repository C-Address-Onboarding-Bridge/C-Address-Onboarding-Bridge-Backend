import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

/**
 * Tenant offboarding with data erasure (#1186).
 *
 * One database transaction applies a fixed per-table plan for one API key
 * (the tenant). Personal and operational data is deleted, records we must
 * keep for financial retention are anonymised, and the integrity audit log
 * is never modified, so its hash chain still verifies. The erasure itself is
 * then appended to that chain, and a receipt is stored and returned.
 *
 * Dry run (the default) executes the same statements and rolls back, so the
 * row counts it reports are exactly what a real run would do.
 */

export type ErasureAction = 'delete' | 'anonymize' | 'retain';

type Where = { kind: 'column'; column: string } | { kind: 'webhook_registration' };

export interface ErasureStep {
  table: string;
  action: ErasureAction;
  where: Where;
  /** For anonymize: SET clause; $1 is the tenant key id, $2 its pseudonym. */
  set?: string;
  why: string;
}

/** Applied in this order (children before parents). Documented in docs/tenant-offboarding.md. */
export const ERASURE_PLAN: ErasureStep[] = [
  { table: 'webhook_delivery_log', action: 'delete', where: { kind: 'webhook_registration' }, why: 'delivery history of the tenant’s endpoints' },
  { table: 'webhook_dlq', action: 'delete', where: { kind: 'webhook_registration' }, why: 'undelivered event payloads' },
  { table: 'webhook_registrations', action: 'delete', where: { kind: 'column', column: 'api_key_id' }, why: 'endpoint URLs and signing secrets' },
  { table: 'api_key_audit_log', action: 'delete', where: { kind: 'column', column: 'key_id' }, why: 'request log with client IPs' },
  { table: 'event_outbox', action: 'delete', where: { kind: 'column', column: 'api_key_id' }, why: 'undelivered and delivered events' },
  { table: 'tenant_data_exports', action: 'delete', where: { kind: 'column', column: 'api_key_id' }, why: 'export files' },
  { table: 'oauth_tokens', action: 'delete', where: { kind: 'column', column: 'tenant_key_id' }, why: 'access tokens' },
  { table: 'oauth_clients', action: 'delete', where: { kind: 'column', column: 'tenant_key_id' }, why: 'OAuth client credentials' },
  {
    table: 'transactions',
    action: 'anonymize',
    where: { kind: 'column', column: 'api_key_id' },
    set: 'api_key_id = $2',
    why: 'financial records kept for retention; the link to the tenant is replaced by a pseudonym. Addresses and hashes are public on-chain data',
  },
  {
    table: 'api_keys',
    action: 'anonymize',
    where: { kind: 'column', column: 'id' },
    set: `name = 'erased', created_by = 'erased', ip_whitelist = '[]', last_used_at = NULL, revoked = 1, key_hash = 'erased:' || id`,
    why: 'the key is revoked and can never authenticate again; the row id is kept so audit entries naming it still resolve',
  },
];

export const RETAINED = [
  {
    table: 'audit_log_entries',
    action: 'retain' as const,
    why: 'append-only integrity chain: rewriting any entry would break verification. Entries reference the tenant only by its opaque key id',
  },
  { table: 'audit_log_checkpoints', action: 'retain' as const, why: 'part of the integrity chain' },
];

export interface ErasureTableResult {
  table: string;
  action: ErasureAction;
  rows: number;
  skipped?: string;
}

export interface ErasureReceipt {
  receiptId: string | null;
  tenantKeyId: string;
  pseudonym: string;
  dryRun: boolean;
  requestedBy: string;
  reason: string;
  startedAt: string;
  completedAt: string;
  tables: ErasureTableResult[];
  retained: Array<{ table: string; why: string }>;
  manualSteps: string[];
  /** SHA-256 over the receipt (without this field), recorded in the audit chain. */
  sha256: string | null;
}

export const pseudonymFor = (tenantKeyId: string) => `erased_${createHash('sha256').update(`tenant:${tenantKeyId}`).digest('hex').slice(0, 24)}`;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export const receiptHash = (r: Omit<ErasureReceipt, 'sha256'>) => createHash('sha256').update(canonical(r)).digest('hex');

async function columnsByTable(client: PoolClient, tables: string[]) {
  const res = await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ANY($1)`,
    [tables],
  );
  const map = new Map<string, Set<string>>();
  for (const r of res.rows) {
    if (!map.has(r.table_name)) map.set(r.table_name, new Set());
    map.get(r.table_name)!.add(r.column_name);
  }
  return map;
}

export class TenantNotFoundError extends Error {}

export interface OffboardOptions {
  tenantKeyId: string;
  requestedBy: string;
  reason: string;
  dryRun: boolean;
  /** Extra steps outside Postgres (in-memory key store, OAuth fallback store). Only run when not a dry run, after commit. */
  afterCommit?: () => Promise<void>;
  /** Steps an operator must do by hand (e.g. remove an mTLS binding from config). */
  manualSteps?: string[];
}

export async function offboardTenant(pool: Pool, o: OffboardOptions): Promise<ErasureReceipt> {
  const startedAt = new Date().toISOString();
  const pseudonym = pseudonymFor(o.tenantKeyId);
  const client = await pool.connect();
  const tables: ErasureTableResult[] = [];
  try {
    await client.query('BEGIN');
    const exists = await client.query('SELECT 1 FROM api_keys WHERE id = $1 FOR UPDATE', [o.tenantKeyId]);
    if (exists.rowCount === 0) throw new TenantNotFoundError(`no API key ${o.tenantKeyId}`);

    const cols = await columnsByTable(client, ERASURE_PLAN.map((s) => s.table));
    const regsScoped = cols.get('webhook_registrations')?.has('api_key_id') ?? false;
    for (const step of ERASURE_PLAN) {
      const have = cols.get(step.table);
      if (!have) {
        tables.push({ table: step.table, action: step.action, rows: 0, skipped: 'table not present' });
        continue;
      }
      let where: string;
      if (step.where.kind === 'webhook_registration') {
        if (!regsScoped || !have.has('registration_id')) {
          tables.push({ table: step.table, action: step.action, rows: 0, skipped: 'tenant cannot be identified in this schema; review manually' });
          continue;
        }
        where = 'registration_id IN (SELECT id FROM webhook_registrations WHERE api_key_id = $1)';
      } else {
        if (!have.has(step.where.column)) {
          tables.push({ table: step.table, action: step.action, rows: 0, skipped: 'tenant cannot be identified in this schema; review manually' });
          continue;
        }
        where = `"${step.where.column}" = $1`;
      }
      const sql =
        step.action === 'delete'
          ? `DELETE FROM "${step.table}" WHERE ${where}`
          : `UPDATE "${step.table}" SET ${step.set} WHERE ${where}`;
      const params = step.action === 'anonymize' && step.set!.includes('$2') ? [o.tenantKeyId, pseudonym] : [o.tenantKeyId];
      const r = await client.query(sql, params);
      tables.push({ table: step.table, action: step.action, rows: r.rowCount ?? 0 });
    }

    const body: Omit<ErasureReceipt, 'sha256'> = {
      receiptId: o.dryRun ? null : `erasure_${randomUUID()}`,
      tenantKeyId: o.tenantKeyId,
      pseudonym,
      dryRun: o.dryRun,
      requestedBy: o.requestedBy,
      reason: o.reason,
      startedAt,
      completedAt: new Date().toISOString(),
      tables,
      retained: RETAINED.map(({ table, why }) => ({ table, why })),
      manualSteps: o.manualSteps ?? [],
    };
    const receipt: ErasureReceipt = { ...body, sha256: o.dryRun ? null : receiptHash(body) };

    if (o.dryRun) {
      await client.query('ROLLBACK');
      return receipt;
    }
    await client.query(
      `INSERT INTO tenant_erasure_receipts (receipt_id, tenant_key_id, pseudonym, requested_by, reason, receipt, sha256)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [receipt.receiptId, o.tenantKeyId, pseudonym, o.requestedBy, o.reason, JSON.stringify(receipt), receipt.sha256],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  await o.afterCommit?.();
  const stored = await pool.query<{ receipt: ErasureReceipt }>(
    'SELECT receipt FROM tenant_erasure_receipts WHERE tenant_key_id = $1 ORDER BY created_at DESC LIMIT 1',
    [o.tenantKeyId],
  );
  return stored.rows[0]!.receipt;
}

export async function getErasureReceipt(pool: Pool, receiptId: string): Promise<ErasureReceipt | null> {
  const r = await pool.query<{ receipt: ErasureReceipt }>('SELECT receipt FROM tenant_erasure_receipts WHERE receipt_id = $1', [receiptId]);
  return r.rows[0]?.receipt ?? null;
}

/** Recompute a receipt's hash: proves it has not been edited since it was issued. */
export function verifyReceipt(r: ErasureReceipt): boolean {
  const { sha256, ...body } = r;
  return sha256 !== null && receiptHash(body) === sha256;
}
