/**
 * Row-level security policies, against real Postgres (#1198).
 *
 * Superusers skip RLS, so the checks run as an ordinary LOGIN role, the way
 * the API should connect. Enforcement is switched on the way docs/database.md
 * tells operators to: `ALTER ROLE … SET app.rls_enforce = 'on'`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, type Pool } from 'pg';
import { withSystemAccess, withTenant } from '../../services/tenantDb';
import { applyMigrations, createDatabase, hasTestDatabase, pool, TEST_DATABASE_URL, urlFor } from './testDatabase';

const role = { name: `rls_app_${process.pid}`, password: 'rls-test-only' };

describe.skipIf(!hasTestDatabase)('tenant row-level security (#1198)', () => {
  let db: Awaited<ReturnType<typeof createDatabase>>;
  let app: Pool; // connects as the non-superuser role, enforcement on
  let owner: Client; // superuser, for seeding

  beforeAll(async () => {
    db = await createDatabase('rls');
    await applyMigrations(db.url);
    owner = new Client({ connectionString: db.url });
    await owner.connect();
    const admin = new Client({ connectionString: TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`DROP ROLE IF EXISTS ${role.name}`);
    await admin.query(`CREATE ROLE ${role.name} LOGIN PASSWORD '${role.password}' NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`ALTER ROLE ${role.name} SET app.rls_enforce = 'on'`);
    await admin.end();
    await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role.name}`);

    const now = Date.now();
    for (const [id, tenant] of [['t-a1', 'key-a'], ['t-a2', 'key-a'], ['t-b1', 'key-b']]) {
      await owner.query(
        `INSERT INTO transactions (id, tx_hash, status, source_addr, target_addr, token_addr, amount, created_at, updated_at, api_key_id)
         VALUES ($1, $1 || '-hash', 'success', 'GSRC', 'CTARGET', 'CTOKEN', '100', $2, $2, $3)`,
        [id, now, tenant],
      );
    }
    for (const [id, tenant] of [['w-a', 'key-a'], ['w-b', 'key-b']]) {
      await owner.query(`INSERT INTO webhook_registrations (id, url, secret, api_key_id) VALUES ($1, 'https://example.test/' || $1, 's', $2)`, [id, tenant]);
    }
    app = pool(urlFor(db.name, role), { max: 1 });
  });

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await db?.drop();
    const admin = new Client({ connectionString: TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`DROP ROLE IF EXISTS ${role.name}`);
    await admin.end();
  });

  const ids = async (table: string, run: (sql: string) => Promise<{ rows: Array<{ id: string }> }>) =>
    (await run(`SELECT id FROM ${table} ORDER BY id`)).rows.map((r) => r.id);

  describe.each([
    ['transactions', ['t-a1', 't-a2'], ['t-a1', 't-a2', 't-b1']],
    ['transactions_partitioned', ['t-a1', 't-a2'], ['t-a1', 't-a2', 't-b1']],
    ['webhook_registrations', ['w-a'], ['w-a', 'w-b']],
  ])('%s', (table, tenantA, all) => {
    it('a missing tenant setting returns zero rows', async () => {
      expect(await ids(table, (sql) => app.query(sql))).toEqual([]);
    });

    it('a tenant sees only its own rows', async () => {
      expect(await ids(table, (sql) => withTenant(app, 'key-a', (c) => c.query(sql)))).toEqual(tenantA);
    });

    it('an empty tenant id is treated as missing', async () => {
      expect(await ids(table, (sql) => withTenant(app, '', (c) => c.query(sql)))).toEqual([]);
    });

    it('system access sees every tenant', async () => {
      expect(await ids(table, (sql) => withSystemAccess(app, (c) => c.query(sql)))).toEqual(all);
    });

    it('a tenant cannot write a row for another tenant', async () => {
      const sql =
        table === 'webhook_registrations'
          ? `UPDATE webhook_registrations SET api_key_id = 'key-b' WHERE id = 'w-a'`
          : `UPDATE ${table} SET api_key_id = 'key-b' WHERE id = 't-a1'`;
      await expect(withTenant(app, 'key-a', (c) => c.query(sql))).rejects.toThrow(/row-level security/);
    });
  });

  it('the settings never outlive their transaction on a pooled connection', async () => {
    // max: 1, so the next query reuses the very same connection.
    expect(await ids('transactions', (sql) => withSystemAccess(app, (c) => c.query(sql)))).toHaveLength(3);
    expect(await ids('transactions', (sql) => app.query(sql))).toEqual([]);
  });

  it('with enforcement off (the rollout state), nothing changes for old code', async () => {
    const c = await app.connect();
    try {
      await c.query(`SET app.rls_enforce = 'off'`);
      expect((await c.query('SELECT COUNT(*)::INT AS n FROM transactions')).rows[0].n).toBe(3);
    } finally {
      await c.query('RESET app.rls_enforce');
      c.release();
    }
  });

  it('writes through the dual-write trigger keep the tenant (#1196 + #1198)', async () => {
    await withTenant(app, 'key-a', (c) =>
      c.query(
        `INSERT INTO transactions (id, tx_hash, status, source_addr, target_addr, token_addr, amount, created_at, updated_at, api_key_id)
         VALUES ('t-a3', 't-a3-hash', 'pending', 'GSRC', 'CTARGET', 'CTOKEN', '5', $1, $1, 'key-a')`,
        [Date.now()],
      ),
    );
    expect(await ids('transactions_partitioned', (sql) => withTenant(app, 'key-a', (c) => c.query(sql)))).toContain('t-a3');
    expect(await ids('transactions_partitioned', (sql) => withTenant(app, 'key-b', (c) => c.query(sql)))).toEqual(['t-b1']);
  });
});
