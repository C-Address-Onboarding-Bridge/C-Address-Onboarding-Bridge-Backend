/**
 * Tenant offboarding with erasure (#1186), plus the Postgres stores for the
 * deny list (#1182) and OAuth (#1183), on real Postgres. Skipped unless
 * TEST_DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { Client, Pool } from 'pg';
import { migration001 } from '../../migrations/001_initial_schema';
import { migration002 } from '../../migrations/002_api_keys_schema';
import { migration004 } from '../../migrations/004_integrity_audit_log';
import { migration017 } from '../../migrations/017_address_deny_list';
import { migration018 } from '../../migrations/018_oauth_clients';
import { migration019 } from '../../migrations/019_tenant_erasure_receipts';
import { ERASURE_PLAN, offboardTenant, pseudonymFor, verifyReceipt, type ErasureReceipt } from '../../services/tenantOffboarding';
import { createAdminTenantsRouter } from '../../routes/adminTenants';
import { PostgresDenyListStore } from '../../security/denyList';
import { PostgresOAuthStore, sha256 } from '../../auth/oauth';

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DB = `offboard_${process.pid}_${Date.now()}`;

describe.skipIf(!ADMIN_URL)('tenant offboarding (real Postgres)', () => {
  let pool: Pool;

  async function seedTenant(t: string) {
    const key = `key_${t}`;
    await pool.query(
      `INSERT INTO api_keys (id, key_hash, name, created_by, created_at, updated_at, last_used_at, scopes, ip_whitelist)
       VALUES ($1, $2, $3, 'alice@ops', 1, 1, 9, 'fund:write', '["203.0.113.7"]')`,
      [key, `hash_${t}`, `Acme ${t}`],
    );
    await pool.query(`INSERT INTO api_key_audit_log (id, key_id, ip, path, method, ts) VALUES ($1, $2, '203.0.113.7', '/api/v2/fund', 'POST', 1)`, [`akl_${t}`, key]);
    for (let i = 1; i <= 2; i++) {
      await pool.query(
        `INSERT INTO transactions (id, tx_hash, status, source_addr, target_addr, token_addr, amount, created_at, updated_at, api_key_id)
         VALUES ($1, $2, 'success', 'G', 'C', 'native', '10', 1, 1, $3)`,
        [`tx_${t}${i}`, `hash_tx_${t}${i}`, key],
      );
    }
    await pool.query(`INSERT INTO webhook_registrations (id, url, secret, api_key_id) VALUES ($1, 'https://hooks.example/x', 'whsec', $2)`, [`wh_${t}`, key]);
    await pool.query(`INSERT INTO webhook_delivery_log (id, registration_id, event, status) VALUES ($1, $2, 'funding.submitted', 'delivered')`, [`dl_${t}`, `wh_${t}`]);
    await pool.query(`INSERT INTO webhook_dlq (id, registration_id, event, payload) VALUES ($1, $2, 'e', '{}')`, [`dlq_${t}`, `wh_${t}`]);
    const oauth = new PostgresOAuthStore(pool);
    await oauth.createClient({ clientId: `cl_${t}`, secretHash: sha256('s'), name: 'c', tenantKeyId: key, scopes: ['fund:write'], createdBy: 'admin' });
    await oauth.saveToken(sha256(`tok_${t}`), { clientId: `cl_${t}`, tenantKeyId: key, scopes: ['fund:write'], expiresAt: new Date(Date.now() + 60_000) });
  }

  /** A small valid hash chain, some of it about tenant A. */
  async function seedAuditChain() {
    let prev = '0'.repeat(64);
    for (let seq = 1; seq <= 4; seq++) {
      const payload = JSON.stringify({ event: 'x', apiKeyId: seq % 2 ? 'key_A' : 'key_B' });
      const hash = createHash('sha256').update(`${seq}|${prev}|${payload}`).digest('hex');
      await pool.query(
        `INSERT INTO audit_log_entries (sequence, id, event_type, actor, payload, previous_hash, hash, created_at, retention_until)
         VALUES ($1, $2, 'admin_operation', $3, $4, $5, $6, 1, 2)`,
        [seq, `ae_${seq}`, seq % 2 ? 'key_A' : 'key_B', payload, prev, hash],
      );
      prev = hash;
    }
  }
  const chainVerifies = async () => {
    const rows = (await pool.query('SELECT sequence, payload, previous_hash, hash FROM audit_log_entries ORDER BY sequence')).rows;
    let prev = '0'.repeat(64);
    for (const r of rows) {
      if (r.previous_hash !== prev) return false;
      if (createHash('sha256').update(`${r.sequence}|${prev}|${r.payload}`).digest('hex') !== r.hash) return false;
      prev = r.hash;
    }
    return rows.length === 4;
  };
  const count = async (sql: string, p: unknown[] = []) => Number((await pool.query(sql, p)).rows[0].n);
  const snapshotOf = async (keyId: string) => ({
    tx: await count('SELECT count(*) n FROM transactions WHERE api_key_id = $1', [keyId]),
    wh: await count('SELECT count(*) n FROM webhook_registrations WHERE api_key_id = $1', [keyId]),
    akl: await count('SELECT count(*) n FROM api_key_audit_log WHERE key_id = $1', [keyId]),
    oauth: await count('SELECT count(*) n FROM oauth_clients WHERE tenant_key_id = $1', [keyId]),
  });

  beforeAll(async () => {
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB} ENCODING 'UTF8' TEMPLATE template0`);
    await admin.end();
    const u = new URL(ADMIN_URL!);
    u.pathname = `/${DB}`;
    pool = new Pool({ connectionString: u.toString() });
    const c = await pool.connect();
    try {
      for (const m of [migration001, migration002, migration004]) await m.up(c);
      await c.query(`ALTER TABLE transactions ADD COLUMN api_key_id TEXT NOT NULL DEFAULT 'legacy'`);
      await c.query(`ALTER TABLE webhook_registrations ADD COLUMN api_key_id TEXT`);
      for (const m of [migration017, migration018, migration019]) await m.up(c);
    } finally {
      c.release();
    }
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE tenant_erasure_receipts, oauth_tokens, oauth_clients, address_deny_list, audit_log_entries, webhook_dlq,
                webhook_delivery_log, webhook_registrations, api_key_audit_log, api_keys, transactions CASCADE`,
    );
    await seedTenant('A');
    await seedTenant('B');
    await seedAuditChain();
  });

  it('dry run reports exactly what a real run does, and changes nothing', async () => {
    const before = await snapshotOf('key_A');
    const dry = await offboardTenant(pool, { tenantKeyId: 'key_A', requestedBy: 'key_admin', reason: 'contract ended', dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, receiptId: null, sha256: null });
    expect(await snapshotOf('key_A')).toEqual(before);
    expect(await count('SELECT count(*) n FROM tenant_erasure_receipts')).toBe(0);

    const real = await offboardTenant(pool, { tenantKeyId: 'key_A', requestedBy: 'key_admin', reason: 'contract ended', dryRun: false });
    expect(real.tables).toEqual(dry.tables);
  });

  it('erases per table, keeps the other tenant intact, and the audit chain still verifies', async () => {
    const bBefore = await snapshotOf('key_B');
    const auditBefore = (await pool.query('SELECT * FROM audit_log_entries ORDER BY sequence')).rows;
    const afterCommit = vi.fn(async () => undefined);
    const r = await offboardTenant(pool, { tenantKeyId: 'key_A', requestedBy: 'key_admin', reason: 'GDPR art. 17 request', dryRun: false, afterCommit });

    const rows = Object.fromEntries(r.tables.map((t) => [t.table, t.rows]));
    expect(rows).toEqual({
      webhook_delivery_log: 1,
      webhook_dlq: 1,
      webhook_registrations: 1,
      api_key_audit_log: 1,
      event_outbox: 0,
      tenant_data_exports: 0,
      oauth_tokens: 1,
      oauth_clients: 1,
      transactions: 2,
      api_keys: 1,
    });
    expect(r.tables.find((t) => t.table === 'event_outbox')?.skipped).toBe('table not present');
    expect(afterCommit).toHaveBeenCalledOnce();

    // Deleted
    expect(await count(`SELECT count(*) n FROM webhook_registrations WHERE id = 'wh_A'`)).toBe(0);
    expect(await count(`SELECT count(*) n FROM api_key_audit_log WHERE key_id = 'key_A'`)).toBe(0);
    expect(await count(`SELECT count(*) n FROM oauth_tokens WHERE tenant_key_id = 'key_A'`)).toBe(0);
    // Anonymised, not deleted
    const pseudo = pseudonymFor('key_A');
    expect(await count('SELECT count(*) n FROM transactions WHERE api_key_id = $1', [pseudo])).toBe(2);
    const key = (await pool.query(`SELECT name, created_by, ip_whitelist, last_used_at, revoked, key_hash FROM api_keys WHERE id = 'key_A'`)).rows[0];
    expect(key).toEqual({ name: 'erased', created_by: 'erased', ip_whitelist: '[]', last_used_at: null, revoked: 1, key_hash: 'erased:key_A' });

    // Other tenant untouched; audit log untouched and still a valid chain.
    expect(await snapshotOf('key_B')).toEqual(bBefore);
    expect((await pool.query('SELECT * FROM audit_log_entries ORDER BY sequence')).rows).toEqual(auditBefore);
    expect(await chainVerifies()).toBe(true);

    // The receipt names tables and counts only, and proves itself.
    expect(verifyReceipt(r)).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/Acme|203\.0\.113\.7|hooks\.example|whsec|alice@ops/);
    const tampered: ErasureReceipt = { ...r, tables: r.tables.map((t) => ({ ...t, rows: 0 })) };
    expect(verifyReceipt(tampered)).toBe(false);
  });

  it('admin route: dry run by default, real run with dryRun false, receipts retrievable, unknown tenant 404', async () => {
    const audit = vi.fn();
    const revokeOutsideDb = vi.fn(async () => undefined);
    const app = express().use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { apiKeyRecord: { id: string } }).apiKeyRecord = { id: 'key_admin' };
      next();
    });
    app.use('/tenants', createAdminTenantsRouter({ pool: () => pool, audit, revokeOutsideDb, manualStepsFor: () => ['Remove MTLS_CERT_BINDINGS entry ab…'] }));

    expect((await request(app).post('/tenants/key_A/offboard').send({})).body.error).toBe('invalid_reason');
    const dry = await request(app).post('/tenants/key_A/offboard').send({ reason: 'churned' });
    expect(dry.status).toBe(200);
    expect(dry.body.dryRun).toBe(true);
    expect(revokeOutsideDb).not.toHaveBeenCalled();

    const real = await request(app).post('/tenants/key_A/offboard').send({ reason: 'churned', dryRun: false });
    expect(real.status).toBe(201);
    expect(real.body.manualSteps).toEqual(['Remove MTLS_CERT_BINDINGS entry ab…']);
    expect(revokeOutsideDb).toHaveBeenCalledWith('key_A');
    expect(audit.mock.calls.map((c) => c[0])).toEqual(['tenant.offboard_dry_run', 'tenant.offboarded']);
    expect(audit.mock.calls[1]![1]).toMatchObject({ receiptId: real.body.receiptId, receiptSha256: real.body.sha256 });

    const fetched = await request(app).get(`/tenants/erasure-receipts/${real.body.receiptId}`);
    expect(fetched.body).toEqual({ receipt: real.body, verified: true });
    expect((await request(app).post('/tenants/key_nope/offboard').send({ reason: 'x y z', dryRun: false })).status).toBe(404);
    expect((await request(app).post('/tenants/key_admin/offboard').send({ reason: 'x y z' })).body.error).toBe('cannot_offboard_self');
  });

  it('documents every table it touches', () => {
    expect(ERASURE_PLAN.every((s) => s.why.length > 10)).toBe(true);
  });

  it('Postgres deny-list and OAuth stores', async () => {
    const deny = new PostgresDenyListStore(pool);
    const e = await deny.add({ address: 'GADDR', reason: 'fraud', addedBy: 'key_admin' });
    expect(e).toMatchObject({ address: 'GADDR', reason: 'fraud', addedBy: 'key_admin' });
    expect((await deny.add({ address: 'GADDR', reason: 'other', addedBy: 'key_x' })).reason).toBe('fraud');
    expect((await deny.findDenied(['GADDR', 'GOTHER'])).map((d) => d.address)).toEqual(['GADDR']);
    expect(await deny.remove('GADDR')).toMatchObject({ address: 'GADDR' });
    expect(await deny.findDenied(['GADDR'])).toEqual([]);

    const oauth = new PostgresOAuthStore(pool);
    expect(await oauth.getClientBySecret('cl_A', sha256('s'))).toMatchObject({ clientId: 'cl_A', tenantKeyId: 'key_A' });
    expect(await oauth.getClientBySecret('cl_A', sha256('wrong'))).toBeNull();
    expect(await oauth.revokeToken(sha256('tok_A'), 'cl_B')).toBe(false); // not its token
    expect(await oauth.revokeClient('cl_A')).toBe(true);
    expect((await oauth.getToken(sha256('tok_A')))?.revokedAt).toBeInstanceOf(Date);
    expect(await oauth.revokeTenant('key_B')).toEqual({ clients: 1, tokens: 1 });
  });
});
