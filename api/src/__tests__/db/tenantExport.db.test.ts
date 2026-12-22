/**
 * Per-tenant data export (#1185), end to end on real Postgres: request → worker
 * → download. Skipped unless TEST_DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { Client, Pool } from 'pg';
import { migration001 } from '../../migrations/001_initial_schema';
import { migration002 } from '../../migrations/002_api_keys_schema';
import { migration015 } from '../../migrations/015_event_outbox';
import { migration016 } from '../../migrations/016_tenant_data_exports';
import { createExportsRouter, createTenantExportWorker } from '../../routes/exports';
import { buildTenantExport, EXPORT_TABLES, TenantExportWorker } from '../../services/tenantExport';

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DB = `export_${process.pid}_${Date.now()}`;
const SECRETS = ['KEYHASH-A-PLANTED', 'KEYHASH-B-PLANTED', 'whsec_A_PLANTED', 'whsec_B_PLANTED'];

describe.skipIf(!ADMIN_URL)('tenant data export (real Postgres)', () => {
  let pool: Pool;
  const audit: Array<{ event: string; payload: Record<string, unknown>; actor: string }> = [];

  function appAs(apiKeyId: string | null) {
    const app = express();
    app.use((req, _res, next) => {
      if (apiKeyId) (req as unknown as { apiKeyRecord: { id: string } }).apiKeyRecord = { id: apiKeyId };
      next();
    });
    app.use('/api/v1/exports', createExportsRouter({ pool: () => pool, audit: (event, payload, actor) => audit.push({ event, payload, actor }) }));
    return app;
  }
  const worker = (opts = {}) =>
    new TenantExportWorker(pool, { onEvent: (e, r) => audit.push({ event: `tenant_data_export.${e}`, payload: r, actor: 'system' }), ...opts });

  async function seed() {
    for (const t of ['A', 'B']) {
      const key = `key_${t}`;
      await pool.query(
        `INSERT INTO api_keys (id, key_hash, name, created_by, created_at, updated_at, scopes) VALUES ($1, $2, $3, 'admin', 1, 1, 'transactions:read')`,
        [key, `KEYHASH-${t}-PLANTED`, `tenant ${t}`],
      );
      await pool.query(`INSERT INTO api_key_audit_log (id, key_id, ip, path, method, ts) VALUES ($1, $2, '10.0.0.1', '/api/v2/fund', 'POST', 5)`, [`aud_${t}`, key]);
      for (let i = 1; i <= 3; i++) {
        await pool.query(
          `INSERT INTO transactions (id, tx_hash, status, source_addr, target_addr, token_addr, amount, created_at, updated_at, api_key_id)
           VALUES ($1, $2, 'success', 'G', 'C', 'native', '10', $3, $3, $4)`,
          [`tx_${t}${i}`, `hash_${t}${i}`, i, key],
        );
      }
      await pool.query(`INSERT INTO webhook_registrations (id, url, secret, events, api_key_id) VALUES ($1, $2, $3, '{funding.submitted}', $4)`, [
        `wh_${t}`,
        `https://hooks.example/${t}`,
        `whsec_${t}_PLANTED`,
        key,
      ]);
      await pool.query(`INSERT INTO webhook_delivery_log (id, registration_id, event, status) VALUES ($1, $2, 'funding.submitted', 'delivered')`, [`dl_${t}`, `wh_${t}`]);
      await pool.query(`INSERT INTO webhook_dlq (id, registration_id, event, payload) VALUES ($1, $2, 'funding.submitted', '{"n":1}')`, [`dlq_${t}`, `wh_${t}`]);
      await pool.query(`INSERT INTO event_outbox (api_key_id, event_type, payload) VALUES ($1, 'funding.submitted', $2)`, [key, JSON.stringify({ tenant: t })]);
    }
  }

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
      for (const m of [migration001, migration002]) await m.up(c);
      // 009 and the webhook persistence columns, as the repository expects them.
      await c.query(`ALTER TABLE transactions ADD COLUMN api_key_id TEXT NOT NULL DEFAULT 'legacy'`);
      await c.query(`ALTER TABLE webhook_registrations ADD COLUMN api_key_id TEXT`);
      for (const m of [migration015, migration016]) await m.up(c);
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
    audit.length = 0;
    await pool.query(
      'TRUNCATE tenant_data_exports, event_outbox, webhook_dlq, webhook_delivery_log, webhook_registrations, api_key_audit_log, api_keys, transactions CASCADE',
    );
    await seed();
  });

  it('requests asynchronously, builds in the worker, and downloads only the tenant’s own rows with no secrets', async () => {
    const created = await request(appAs('key_A')).post('/api/v1/exports');
    expect(created.status).toBe(202);
    expect(created.body).toMatchObject({ status: 'pending' });
    expect(created.headers.location).toBe(`/api/v1/exports/${created.body.id}`);
    const id = created.body.id as string;

    expect((await request(appAs('key_A')).get(`/api/v1/exports/${id}/download`)).status).toBe(409); // not ready yet
    expect(await worker().runOnce()).toBe(id);

    const status = await request(appAs('key_A')).get(`/api/v1/exports/${id}`);
    expect(status.body).toMatchObject({ status: 'ready', downloadUrl: `/api/v1/exports/${id}/download` });
    expect(new Date(status.body.expiresAt).getTime() - Date.now()).toBeGreaterThan(23 * 3600_000);

    const dl = await request(appAs('key_A'))
      .get(`/api/v1/exports/${id}/download`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dl.status).toBe(200);
    expect(dl.headers['content-type']).toBe('application/gzip');
    expect(dl.headers['cache-control']).toBe('no-store');
    const text = gunzipSync(dl.body as Buffer).toString('utf8');
    expect(createHash('sha256').update(text).digest('hex')).toBe(dl.headers['x-content-sha256']);
    const doc = JSON.parse(text);

    // Nothing secret, nothing of tenant B's, anywhere in the file.
    for (const s of SECRETS) expect(text).not.toContain(s);
    expect(text).not.toMatch(/key_B|tx_B|wh_B|dl_B|dlq_B|aud_B|"tenant":"B"/);
    expect(doc.tables.api_keys.columns).not.toContain('key_hash');
    expect(doc.tables.webhook_registrations.columns).not.toContain('secret');

    expect(Object.fromEntries(Object.entries(doc.tables).map(([t, v]) => [t, (v as { rows: unknown[] }).rows.length]))).toEqual({
      api_keys: 1,
      api_key_audit_log: 1,
      transactions: 3,
      webhook_registrations: 1,
      webhook_delivery_log: 1,
      webhook_dlq: 1,
      event_outbox: 1,
    });
    expect(doc.tables.transactions.rows.map((r: { id: string }) => r.id)).toEqual(['tx_A1', 'tx_A2', 'tx_A3']);

    expect(audit.map((a) => a.event)).toEqual(['tenant_data_export.requested', 'tenant_data_export.completed', 'tenant_data_export.downloaded']);
    expect(audit[0]).toMatchObject({ actor: 'key_A', payload: { exportId: id, apiKeyId: 'key_A' } });
    // The audit trail never carries export content.
    expect(JSON.stringify(audit)).not.toContain('tx_A1');
  });

  it('another tenant cannot see, list or download it', async () => {
    const id = (await request(appAs('key_A')).post('/api/v1/exports')).body.id;
    await worker().runOnce();
    expect((await request(appAs('key_B')).get(`/api/v1/exports/${id}`)).status).toBe(404);
    expect((await request(appAs('key_B')).get(`/api/v1/exports/${id}/download`)).status).toBe(404);
    expect((await request(appAs('key_B')).get('/api/v1/exports')).body.data).toEqual([]);
    expect((await request(appAs(null)).get(`/api/v1/exports/${id}/download`)).status).toBe(401);
  });

  it('the link expires: 410 afterwards, and the expiry sweep deletes the bytes', async () => {
    const id = (await request(appAs('key_A')).post('/api/v1/exports')).body.id;
    const w = worker({ linkTtlMs: 50 });
    await w.runOnce();
    await new Promise((r) => setTimeout(r, 80));
    expect((await request(appAs('key_A')).get(`/api/v1/exports/${id}/download`)).status).toBe(410);
    expect(await w.expire()).toBe(1);
    const row = (await pool.query('SELECT status, content FROM tenant_data_exports WHERE id = $1', [id])).rows[0];
    expect(row).toEqual({ status: 'expired', content: null });
    expect(audit.map((a) => a.event)).toContain('tenant_data_export.expired');
  });

  it('allows one export in flight per tenant', async () => {
    const first = await request(appAs('key_A')).post('/api/v1/exports');
    const second = await request(appAs('key_A')).post('/api/v1/exports');
    expect(second.status).toBe(409);
    expect(second.body).toEqual({ error: 'export_in_progress', exportId: first.body.id });
    expect((await request(appAs('key_B')).post('/api/v1/exports')).status).toBe(202);
  });

  it('fails closed: a table whose tenant column is missing is omitted, not exported whole', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('ALTER TABLE webhook_registrations DROP COLUMN api_key_id');
      const doc = await buildTenantExport(c, 'key_A', 'exp_x');
      expect(doc.tables.webhook_registrations).toBeUndefined();
      expect(doc.tables.webhook_delivery_log).toBeUndefined();
      expect(doc.tables.webhook_dlq).toBeUndefined();
      expect(doc.omitted.map((o) => o.table)).toEqual(expect.arrayContaining(['webhook_registrations', 'webhook_delivery_log', 'webhook_dlq']));
      expect(JSON.stringify(doc)).not.toContain('wh_B');
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('a crashed worker’s job is re-claimed after its lease; jobs fail after max attempts', async () => {
    const id = (await request(appAs('key_A')).post('/api/v1/exports')).body.id;
    await pool.query(`UPDATE tenant_data_exports SET status = 'running', attempts = 1, locked_until = now() - interval '1 second' WHERE id = $1`, [id]);
    expect(await worker().runOnce()).toBe(id);
    expect((await pool.query('SELECT status, attempts FROM tenant_data_exports WHERE id = $1', [id])).rows[0]).toEqual({ status: 'ready', attempts: 2 });

    const id2 = (await request(appAs('key_B')).post('/api/v1/exports')).body.id;
    const tiny = worker({ maxBytes: 10, maxAttempts: 2 });
    await tiny.runOnce();
    await tiny.runOnce();
    const row = (await pool.query('SELECT status, error FROM tenant_data_exports WHERE id = $1', [id2])).rows[0];
    expect(row.status).toBe('failed');
    expect(row.error).toMatch(/over the 10 byte limit/);
    expect((await request(appAs('key_B')).get(`/api/v1/exports/${id2}`)).body.error).toBe('export_failed');
  });

  it('every exported table declares an explicit column list without secret columns', () => {
    for (const t of EXPORT_TABLES) expect(t.columns).not.toEqual(expect.arrayContaining([expect.stringMatching(/(^|_)(secret|key_hash|password|token)$/)]));
    expect(createTenantExportWorker(pool, () => undefined, { EXPORT_WORKER_ENABLED: 'false' })).toBeNull();
  });
});
