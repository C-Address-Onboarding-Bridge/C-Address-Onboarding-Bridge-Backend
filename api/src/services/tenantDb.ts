import type { Pool, PoolClient } from 'pg';

/**
 * Connection-layer helpers for row-level security (#1198, migration 010).
 *
 * Each helper checks out a client, opens a transaction, sets the RLS settings
 * with `set_config(..., true)` (local to that transaction, so they can never
 * leak to the next user of a pooled connection), runs `fn`, and commits.
 *
 *   withTenant      rows are filtered to one tenant (the API key id)
 *   withSystemAccess explicit, greppable opt-out for work that spans tenants
 *
 * A query that uses neither sets no tenant; once enforcement is on
 * (`app.rls_enforce`), it sees zero rows of the protected tables.
 */
export type Queryable = Pick<PoolClient, 'query'>;

export interface RlsSettings {
  tenantId: string;
  bypass: boolean;
}

export async function withRlsContext<T>(
  pool: Pick<Pool, 'connect'>,
  settings: RlsSettings,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.rls_bypass', $2, true)`,
      [settings.tenantId, settings.bypass ? 'on' : 'off'],
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Run `fn` as `tenantId`. An empty id is a missing tenant: zero rows under enforcement. */
export function withTenant<T>(
  pool: Pick<Pool, 'connect'>,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withRlsContext(pool, { tenantId, bypass: false }, fn);
}

/** Run `fn` across all tenants. Use only for system work: dispatch, retries, stats, admin. */
export function withSystemAccess<T>(pool: Pick<Pool, 'connect'>, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withRlsContext(pool, { tenantId: '', bypass: true }, fn);
}
