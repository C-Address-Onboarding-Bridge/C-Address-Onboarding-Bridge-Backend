/**
 * #1194 on real Postgres: a database built by the old scripts/migrate.ts
 * (which registered only one migration of each duplicate pair) upgrades
 * cleanly, and so does one that recorded an orphan under its old version.
 * Skipped unless TEST_DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import type { Migration } from '../runner';

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DB = `dup_versions_${process.pid}_${Date.now()}`;

async function admin(sql: string, url = ADMIN_URL!) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await c.query(sql);
  } finally {
    await c.end();
  }
}

describe.skipIf(!ADMIN_URL)('duplicate migration versions (real Postgres)', () => {
  let dbUrl: string;
  let MigrationRunner: typeof import('../runner').MigrationRunner;
  let closePool: () => Promise<void>;
  let oldSet: Migration[];
  let newSet: Migration[];

  const q = (sql: string) => admin(sql, dbUrl);

  /** One migrate() per migration, the way a long-lived deployment got them over time. */
  async function applyOneByOne(migrations: Migration[]) {
    for (let i = 1; i <= migrations.length; i++) {
      const r = new MigrationRunner();
      for (const m of migrations.slice(0, i)) r.register(m);
      await r.migrate();
    }
  }

  beforeAll(async () => {
    await admin(`CREATE DATABASE ${DB} ENCODING 'UTF8' TEMPLATE template0`);
    const u = new URL(ADMIN_URL!);
    u.pathname = `/${DB}`;
    dbUrl = u.toString();
    process.env.DATABASE_URL = dbUrl;
    ({ MigrationRunner } = await import('../runner'));
    ({ closePool } = await import('../../services/db'));
    const m = {
      ...(await import('../001_initial_schema')),
      ...(await import('../002_api_keys_schema')),
      ...(await import('../003_analytics_schema')),
      ...(await import('../004_integrity_audit_log')),
      ...(await import('../005_query_optimization_indexes')),
      ...(await import('../006_provider_orders')),
      ...(await import('../007_audit_log_event_types')),
      ...(await import('../008_drop_redundant_indexes')),
      ...(await import('../009_transactions_api_key_id')),
      ...(await import('../012_webhook_persistence')),
      ...(await import('../013_audit_event_types')),
    };
    // Exactly what scripts/migrate.ts on main registered.
    oldSet = [m.migration001, m.migration002, m.migration003, m.migration004, m.migration005, m.migration006, m.migration007, m.migration008, m.migration009];
    newSet = [...oldSet, m.migration012, m.migration013];
  });

  afterAll(async () => {
    await closePool?.();
    await admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  });

  it('a database built by the old migrate.ts lacks what the orphaned migrations add', async () => {
    await applyOneByOne(oldSet);
    const cols = await q(`
      SELECT 1 FROM information_schema.columns
      WHERE (table_name, column_name) IN (('webhook_registrations','api_key_id'), ('webhook_delivery_log','webhook_url'))`);
    expect(cols.rowCount).toBe(0);
    const check = await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'audit_log_entries_event_type_check'`);
    expect(check.rows[0].def).not.toContain('server_start');
  });

  it('upgrading runs exactly 012 and 013 and leaves 005/007 alone', async () => {
    const r = new MigrationRunner();
    for (const m of newSet) r.register(m);
    const { applied, skipped } = await r.migrate();
    expect(applied).toEqual(['012', '013']);
    expect(skipped).toEqual(['001', '002', '003', '004', '005', '006', '007', '008', '009']);

    const cols = await q(`
      SELECT table_name || '.' || column_name AS c FROM information_schema.columns
      WHERE (table_name, column_name) IN (('webhook_registrations','api_key_id'), ('webhook_registrations','secret'),
                                          ('webhook_delivery_log','webhook_url'), ('webhook_dlq','attempts'))
      ORDER BY 1`);
    expect(cols.rows.map((x) => x.c)).toEqual([
      'webhook_delivery_log.webhook_url', 'webhook_dlq.attempts', 'webhook_registrations.api_key_id', 'webhook_registrations.secret',
    ]);
    const check = await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'audit_log_entries_event_type_check'`);
    expect(check.rows[0].def).toContain('server_start');
    expect(check.rows[0].def).toContain('direct_transaction_submission_result');
  });

  it('running again is a no-op', async () => {
    const r = new MigrationRunner();
    for (const m of newSet) r.register(m);
    expect((await r.migrate()).applied).toEqual([]);
  });

  it('a database that recorded an orphan under its old version is repaired, not skipped', async () => {
    // Pretend 005 was once applied as audit_event_types (the orphan) and
    // query_optimization_indexes never ran, and 012/013 are not recorded.
    await q(`DELETE FROM schema_migrations WHERE version IN ('012', '013')`);
    await q(`UPDATE schema_migrations SET name = 'audit_event_types' WHERE version = '005'`);
    const r = new MigrationRunner();
    for (const m of newSet) r.register(m);
    const { applied } = await r.migrate();
    // 005 is freed and runs; 013 is recognised as applied (renamed row); 012 runs.
    expect(applied).toEqual(['005', '012']);
    const rows = await q(`SELECT version, name FROM schema_migrations WHERE version IN ('005', '013') ORDER BY version`);
    expect(rows.rows).toEqual([
      { version: '005', name: 'query_optimization_indexes' },
      { version: '013', name: 'audit_event_types' },
    ]);
  });
});
