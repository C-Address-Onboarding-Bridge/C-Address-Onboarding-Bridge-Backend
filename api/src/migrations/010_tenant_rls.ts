import type { PoolClient } from 'pg';
import { Migration, runDDLOnClient } from './runner';

/**
 * Migration 010 — row-level security for tenant isolation (#1198).
 *
 * Tenant leaks have kept coming back as application bugs (#863, #1023,
 * #1032). These policies make Postgres enforce isolation on `transactions`
 * and `webhook_registrations`, keyed on per-transaction settings that the
 * connection layer sets (see `withTenant` / `withSystemAccess` in
 * services/db.ts):
 *
 *   app.tenant_id   the caller's API key id; rows of other tenants are invisible
 *   app.rls_bypass  'on' for system work that spans tenants (dispatch, stats, migrations)
 *   app.rls_enforce 'on' once the rollout is finished (set per role or database)
 *
 * With enforcement on, a session that sets no tenant sees **zero rows** and
 * cannot write. Enforcement starts off so this migration is expand-only: the
 * old blue/green color, which sets no tenant, keeps working until operators
 * run `ALTER ROLE <app role> SET app.rls_enforce = 'on'`. See docs/database.md.
 *
 * FORCE makes the policies apply to the table owner too, which is usually the
 * role the API connects as. Superusers and BYPASSRLS roles still skip RLS.
 */
const tenantVisible = `
  COALESCE(current_setting('app.rls_enforce', true), '') <> 'on'
  OR current_setting('app.rls_bypass', true) = 'on'
  OR api_key_id = NULLIF(current_setting('app.tenant_id', true), '')
`;

export const TENANT_RLS_TABLES = ['transactions', 'webhook_registrations'] as const;

export const migration010: Migration = {
  version: '010',
  name: 'tenant_rls',

  async up(client: PoolClient) {
    await runDDLOnClient(
      `
      -- Migration 007 (webhook_persistence) adds this, but it was never registered
      -- in scripts/migrate.ts (#1194), so not every database has it.
      ALTER TABLE webhook_registrations ADD COLUMN IF NOT EXISTS api_key_id TEXT;
      ${TENANT_RLS_TABLES.map(
        (t) => `
      ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation ON ${t};
      CREATE POLICY tenant_isolation ON ${t}
        USING (${tenantVisible})
        WITH CHECK (${tenantVisible});`,
      ).join('\n')}
    `,
      client,
    );
  },

  async down(client: PoolClient) {
    await runDDLOnClient(
      TENANT_RLS_TABLES.map(
        (t) => `
      DROP POLICY IF EXISTS tenant_isolation ON ${t};
      ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY;
      ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY;`,
      ).join('\n'),
      client,
    );
  },
};
