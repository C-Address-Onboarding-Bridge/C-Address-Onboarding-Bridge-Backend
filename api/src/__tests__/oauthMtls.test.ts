// OAuth2 client credentials (#1183) and mTLS cert-to-tenant mapping (#1184).
import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createApiKey, requireScopes, revokeApiKey } from '../middleware/rbacAuth';
import { createAuthenticate, tenantKeyView } from '../auth/authenticate';
import { InMemoryOAuthStore, createOAuthAdminRouter, createOAuthRouter } from '../auth/oauth';
import { createMtlsMiddleware, fingerprintFromHeader, isTrustedPeer, parseMtlsConfig } from '../auth/mtls';

const PEM = readFileSync(path.join(__dirname, 'fixtures', 'mtls-client.pem'), 'utf8');
const FP = '92d221db512c569a291065361c2f33380677dbb3f529ba950826a3da41a5ac68';

function setup(opts: { mtls?: NodeJS.ProcessEnv; ttl?: number } = {}) {
  const tenant = createApiKey({ name: 'tenant', createdBy: 'test', scopes: ['fund:write', 'quote:read', 'transactions:read'] });
  const admin = createApiKey({ name: 'admin', createdBy: 'test', scopes: ['admin:keys'] });
  const store = new InMemoryOAuthStore();
  const audit = vi.fn();
  const mtls = parseMtlsConfig(opts.mtls ?? {});
  const app = express();
  app.use('/api', createMtlsMiddleware(mtls));
  app.use('/api/v1/oauth', createOAuthRouter({ store: () => store, getKey: tenantKeyView, audit, ttlSeconds: opts.ttl }));
  app.use(express.json());
  const authenticate = createAuthenticate({ oauthStore: () => store });
  const whoami = (req: express.Request, res: express.Response) => res.json({ tenant: req.apiKeyRecord?.id, scopes: req.resolvedScopes });
  app.post('/api/v2/fund', authenticate, requireScopes('fund:write'), whoami);
  app.get('/api/v1/quote', authenticate, requireScopes('quote:read'), whoami);
  app.use('/api/v1/admin/oauth/clients', authenticate, requireScopes('admin:keys'), createOAuthAdminRouter({ store: () => store, getKey: tenantKeyView, audit }));
  return { app, tenant, admin, store, audit };
}

async function newClient(s: ReturnType<typeof setup>, scopes: string[]) {
  const res = await request(s.app)
    .post('/api/v1/admin/oauth/clients')
    .set('x-api-key', s.admin.rawKey)
    .send({ name: 'partner backend', tenantKeyId: s.tenant.record.id, scopes });
  expect(res.status).toBe(201);
  return res.body as { clientId: string; clientSecret: string };
}

const token = (s: ReturnType<typeof setup>, c: { clientId: string; clientSecret: string }, extra: Record<string, string> = {}) =>
  request(s.app).post('/api/v1/oauth/token').type('form').send({ grant_type: 'client_credentials', client_id: c.clientId, client_secret: c.clientSecret, ...extra });

describe('OAuth2 client credentials', () => {
  it('issues a short-lived bearer token that passes the same scope checks as the tenant key', async () => {
    const s = setup();
    const c = await newClient(s, ['fund:write', 'quote:read']);
    expect(c.clientSecret).toMatch(/^cob_cs_/);
    const t = await token(s, c);
    expect(t.status).toBe(200);
    expect(t.headers['cache-control']).toBe('no-store');
    expect(t.body).toMatchObject({ token_type: 'Bearer', expires_in: 900, scope: 'fund:write quote:read' });

    const fund = await request(s.app).post('/api/v2/fund').set('Authorization', `Bearer ${t.body.access_token}`).send({});
    expect(fund.body).toEqual({ tenant: s.tenant.record.id, scopes: ['fund:write', 'quote:read'] });

    // Narrower scope on request; requireScopes then refuses the rest.
    const narrow = await token(s, c, { scope: 'quote:read' });
    expect((await request(s.app).post('/api/v2/fund').set('Authorization', `Bearer ${narrow.body.access_token}`)).status).toBe(403);
    expect((await request(s.app).get('/api/v1/quote').set('Authorization', `Bearer ${narrow.body.access_token}`)).status).toBe(200);
  });

  it('accepts HTTP Basic client authentication and rejects wrong secrets and grants', async () => {
    const s = setup();
    const c = await newClient(s, ['quote:read']);
    const basic = await request(s.app).post('/api/v1/oauth/token').auth(c.clientId, c.clientSecret).type('form').send({ grant_type: 'client_credentials' });
    expect(basic.status).toBe(200);
    const bad = await token(s, { ...c, clientSecret: 'cob_cs_wrong' });
    expect(bad.status).toBe(401);
    expect(bad.body).toEqual({ error: 'invalid_client' });
    expect((await token(s, c, { grant_type: 'password' })).body).toEqual({ error: 'unsupported_grant_type' });
    expect((await token(s, c, { scope: 'fund:write' })).body.error).toBe('invalid_scope');
  });

  it('a client cannot be granted more than its tenant key, and secrets are stored only hashed', async () => {
    const s = setup();
    const res = await request(s.app)
      .post('/api/v1/admin/oauth/clients')
      .set('x-api-key', s.admin.rawKey)
      .send({ name: 'x', tenantKeyId: s.tenant.record.id, scopes: ['admin:keys'] });
    expect(res.body).toEqual({ error: 'scope_exceeds_key', scopes: ['admin:keys'] });
    const c = await newClient(s, ['quote:read']);
    expect(JSON.stringify(await s.store.listClients())).not.toContain(c.clientSecret);
    expect(JSON.stringify(s.audit.mock.calls)).not.toContain(c.clientSecret);
  });

  it('tokens are revocable: by RFC 7009 revoke, by revoking the client, and by revoking the tenant key', async () => {
    const s = setup();
    const c = await newClient(s, ['quote:read']);
    const call = (t: string) => request(s.app).get('/api/v1/quote').set('Authorization', `Bearer ${t}`);

    const t1 = (await token(s, c)).body.access_token;
    expect((await request(s.app).post('/api/v1/oauth/revoke').type('form').send({ token: t1, client_id: c.clientId, client_secret: c.clientSecret })).status).toBe(200);
    expect((await call(t1)).body).toEqual({ error: 'revoked_token' });

    const t2 = (await token(s, c)).body.access_token;
    expect((await request(s.app).delete(`/api/v1/admin/oauth/clients/${c.clientId}`).set('x-api-key', s.admin.rawKey)).status).toBe(204);
    expect((await call(t2)).status).toBe(401);
    expect((await token(s, c)).status).toBe(401);

    const c2 = await newClient(s, ['quote:read']);
    const t3 = (await token(s, c2)).body.access_token;
    expect((await call(t3)).status).toBe(200);
    revokeApiKey(s.tenant.record.id);
    expect((await call(t3)).status).toBe(401);
  });

  it('tokens expire', async () => {
    const s = setup({ ttl: 60 });
    const c = await newClient(s, ['quote:read']);
    const t = (await token(s, c)).body.access_token;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    try {
      expect((await request(s.app).get('/api/v1/quote').set('Authorization', `Bearer ${t}`)).body).toEqual({ error: 'expired_token' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('API-key auth is unchanged', async () => {
    const s = setup();
    expect((await request(s.app).post('/api/v2/fund').set('x-api-key', s.tenant.rawKey)).body.tenant).toBe(s.tenant.record.id);
    expect((await request(s.app).post('/api/v2/fund')).body).toEqual({ error: 'missing_api_key' });
    expect((await request(s.app).post('/api/v2/fund').set('x-api-key', 'nope')).body).toEqual({ error: 'invalid_api_key' });
    expect((await request(s.app).post('/api/v2/fund').set('Authorization', 'Bearer cob_at_garbage')).body).toEqual({ error: 'invalid_token' });
  });
});

describe('mTLS cert-to-tenant mapping', () => {
  const enc = encodeURIComponent(PEM);

  it('reads the fingerprint from URL-encoded PEM (ALB / Nginx) or a hex fingerprint', () => {
    expect(fingerprintFromHeader(enc)).toBe(FP);
    expect(fingerprintFromHeader(FP.toUpperCase().match(/../g)!.join(':'))).toBe(FP);
    expect(fingerprintFromHeader('garbage')).toBeNull();
    expect(fingerprintFromHeader(enc, new Date('2200-01-01'))).toBeNull(); // outside validity
  });

  it('is off by default: the header is stripped and ignored', async () => {
    const s = setup();
    const res = await request(s.app).post('/api/v2/fund').set('x-client-cert', enc);
    expect(res.body).toEqual({ error: 'missing_api_key' });
  });

  it('when enabled, a bound cert from a trusted proxy authenticates as its tenant', async () => {
    const mine = setup();
    const other = setup();
    const env = { MTLS_ENABLED: 'true', MTLS_TRUSTED_PROXIES: '127.0.0.1/32,::1/128' };
    const bound = parseMtlsConfig({ ...env, MTLS_CERT_BINDINGS: JSON.stringify({ [FP]: mine.tenant.record.id }) });
    const authenticate = createAuthenticate({ oauthStore: () => mine.store });
    const app = express().use('/api', createMtlsMiddleware(bound));
    app.post('/api/v2/fund', authenticate, requireScopes('fund:write'), (req, res) => res.json({ tenant: req.apiKeyRecord?.id }));

    expect((await request(app).post('/api/v2/fund').set('x-client-cert', enc)).body).toEqual({ tenant: mine.tenant.record.id });
    // Its own tenant's key with the cert: fine. Another tenant's key with this cert: refused.
    expect((await request(app).post('/api/v2/fund').set('x-client-cert', enc).set('x-api-key', mine.tenant.rawKey)).status).toBe(200);
    expect((await request(app).post('/api/v2/fund').set('x-client-cert', enc).set('x-api-key', other.tenant.rawKey)).body).toEqual({
      error: 'client_certificate_mismatch',
    });

    // An unbound certificate carries no identity.
    const unbound = express().use('/api', createMtlsMiddleware(parseMtlsConfig({ ...env, MTLS_CERT_BINDINGS: '{}' })));
    unbound.post('/api/v2/fund', authenticate, (req, res) => res.json({ tenant: req.apiKeyRecord?.id }));
    expect((await request(unbound).post('/api/v2/fund').set('x-client-cert', enc)).body).toEqual({ error: 'missing_api_key' });
  });

  it('trusts the header only from configured proxies, by TCP peer, never X-Forwarded-For', async () => {
    const s = setup();
    const cfg = parseMtlsConfig({ MTLS_ENABLED: 'true', MTLS_TRUSTED_PROXIES: '10.0.0.0/8', MTLS_CERT_BINDINGS: JSON.stringify({ [FP]: s.tenant.record.id }) });
    expect(isTrustedPeer(cfg, '::ffff:10.1.2.3')).toBe(true);
    expect(isTrustedPeer(cfg, '127.0.0.1')).toBe(false);
    const app = express().set('trust proxy', true).use('/api', createMtlsMiddleware(cfg));
    app.post('/api/v2/fund', createAuthenticate({ oauthStore: () => s.store }), (req, res) => res.json({ tenant: req.apiKeyRecord?.id }));
    const res = await request(app).post('/api/v2/fund').set('x-client-cert', enc).set('X-Forwarded-For', '10.0.0.5');
    expect(res.body).toEqual({ error: 'missing_api_key' });
  });

  it('refuses to start enabled without trusted proxies, and rejects malformed bindings', () => {
    expect(() => parseMtlsConfig({ MTLS_ENABLED: 'true' })).toThrow(/MTLS_TRUSTED_PROXIES/);
    expect(() => parseMtlsConfig({ MTLS_CERT_BINDINGS: '{"abc":"key"}' })).toThrow(/SHA-256/);
    expect(parseMtlsConfig({}).enabled).toBe(false);
  });
});
