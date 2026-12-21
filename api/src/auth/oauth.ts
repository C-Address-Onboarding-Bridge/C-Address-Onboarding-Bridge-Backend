import crypto from 'node:crypto';
import express, { Router, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import type { PermissionScope } from '../middleware/rbacAuth';

/**
 * OAuth2 client-credentials grant (#1183, ADR-009 amendment).
 *
 * An OAuth client is created by an admin for an existing API key (its
 * tenant) with a subset of that key's scopes. It exchanges its client_id and
 * client_secret at POST /api/v1/oauth/token for an access token:
 *
 *   - opaque (256 random bits), stored only as a SHA-256 hash;
 *   - short-lived (OAUTH_TOKEN_TTL_SECONDS, default 900, max 3600);
 *   - revocable: POST /api/v1/oauth/revoke (RFC 7009), revoking the client,
 *     or revoking/expiring the tenant's API key all end it immediately,
 *     because tokens are checked against the store and the key on every use;
 *   - scoped: the token's scopes are the requested subset of the client's,
 *     and on every request they are intersected with the tenant key's
 *     current scopes. The same requireScopes() checks then apply.
 *
 * Opaque tokens rather than JWTs: revocation is a row update, there is no
 * signing key to manage or rotate, and a token cannot outlive a revoked key.
 */

export interface OAuthClient {
  clientId: string;
  name: string;
  tenantKeyId: string;
  scopes: PermissionScope[];
  createdBy: string;
  createdAt: Date;
  revokedAt: Date | null;
}

export interface OAuthToken {
  clientId: string;
  tenantKeyId: string;
  scopes: PermissionScope[];
  expiresAt: Date;
  revokedAt: Date | null;
}

export interface OAuthStore {
  createClient(c: Omit<OAuthClient, 'createdAt' | 'revokedAt'> & { secretHash: string }): Promise<OAuthClient>;
  getClientBySecret(clientId: string, secretHash: string): Promise<OAuthClient | null>;
  getClient(clientId: string): Promise<OAuthClient | null>;
  listClients(): Promise<OAuthClient[]>;
  /** Revokes the client and every token it issued. */
  revokeClient(clientId: string): Promise<boolean>;
  saveToken(tokenHash: string, t: Omit<OAuthToken, 'revokedAt'>): Promise<void>;
  getToken(tokenHash: string): Promise<OAuthToken | null>;
  /** Revoke one token, only if it belongs to clientId. */
  revokeToken(tokenHash: string, clientId: string): Promise<boolean>;
  /** Revoke every client and token of a tenant (offboarding). */
  revokeTenant(tenantKeyId: string): Promise<{ clients: number; tokens: number }>;
}

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export class InMemoryOAuthStore implements OAuthStore {
  private clients = new Map<string, OAuthClient & { secretHash: string }>();
  private tokens = new Map<string, OAuthToken>();
  async createClient(c: Omit<OAuthClient, 'createdAt' | 'revokedAt'> & { secretHash: string }) {
    const rec = { ...c, createdAt: new Date(), revokedAt: null };
    this.clients.set(c.clientId, rec);
    return strip(rec);
  }
  async getClientBySecret(clientId: string, secretHash: string) {
    const c = this.clients.get(clientId);
    return c && timingSafeEqualHex(c.secretHash, secretHash) ? strip(c) : null;
  }
  async getClient(clientId: string) {
    const c = this.clients.get(clientId);
    return c ? strip(c) : null;
  }
  async listClients() {
    return [...this.clients.values()].map(strip);
  }
  async revokeClient(clientId: string) {
    const c = this.clients.get(clientId);
    if (!c || c.revokedAt) return false;
    c.revokedAt = new Date();
    for (const t of this.tokens.values()) if (t.clientId === clientId && !t.revokedAt) t.revokedAt = new Date();
    return true;
  }
  async saveToken(h: string, t: Omit<OAuthToken, 'revokedAt'>) {
    this.tokens.set(h, { ...t, revokedAt: null });
  }
  async getToken(h: string) {
    return this.tokens.get(h) ?? null;
  }
  async revokeToken(h: string, clientId: string) {
    const t = this.tokens.get(h);
    if (!t || t.clientId !== clientId || t.revokedAt) return false;
    t.revokedAt = new Date();
    return true;
  }
  async revokeTenant(tenantKeyId: string) {
    let clients = 0;
    let tokens = 0;
    for (const c of this.clients.values()) if (c.tenantKeyId === tenantKeyId && !c.revokedAt) (c.revokedAt = new Date()), clients++;
    for (const t of this.tokens.values()) if (t.tenantKeyId === tenantKeyId && !t.revokedAt) (t.revokedAt = new Date()), tokens++;
    return { clients, tokens };
  }
}

function strip<T extends { secretHash?: string }>(c: T): Omit<T, 'secretHash'> {
  const { secretHash: _s, ...rest } = c;
  return rest;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

type ClientRow = {
  client_id: string;
  name: string;
  tenant_key_id: string;
  scopes: string[];
  created_by: string;
  created_at: Date;
  revoked_at: Date | null;
};
const clientFromRow = (r: ClientRow): OAuthClient => ({
  clientId: r.client_id,
  name: r.name,
  tenantKeyId: r.tenant_key_id,
  scopes: r.scopes as PermissionScope[],
  createdBy: r.created_by,
  createdAt: r.created_at,
  revokedAt: r.revoked_at,
});
const CLIENT_COLS = 'client_id, name, tenant_key_id, scopes, created_by, created_at, revoked_at';

export class PostgresOAuthStore implements OAuthStore {
  constructor(private readonly pool: Pool) {}
  async createClient(c: Omit<OAuthClient, 'createdAt' | 'revokedAt'> & { secretHash: string }) {
    const res = await this.pool.query<ClientRow>(
      `INSERT INTO oauth_clients (client_id, secret_hash, name, tenant_key_id, scopes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${CLIENT_COLS}`,
      [c.clientId, c.secretHash, c.name, c.tenantKeyId, c.scopes, c.createdBy],
    );
    return clientFromRow(res.rows[0]!);
  }
  async getClientBySecret(clientId: string, secretHash: string) {
    const res = await this.pool.query<ClientRow & { secret_hash: string }>(
      `SELECT ${CLIENT_COLS}, secret_hash FROM oauth_clients WHERE client_id = $1`,
      [clientId],
    );
    const r = res.rows[0];
    return r && timingSafeEqualHex(r.secret_hash, secretHash) ? clientFromRow(r) : null;
  }
  async getClient(clientId: string) {
    const r = (await this.pool.query<ClientRow>(`SELECT ${CLIENT_COLS} FROM oauth_clients WHERE client_id = $1`, [clientId])).rows[0];
    return r ? clientFromRow(r) : null;
  }
  async listClients() {
    return (await this.pool.query<ClientRow>(`SELECT ${CLIENT_COLS} FROM oauth_clients ORDER BY created_at`)).rows.map(clientFromRow);
  }
  async revokeClient(clientId: string) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await c.query('UPDATE oauth_clients SET revoked_at = now() WHERE client_id = $1 AND revoked_at IS NULL', [clientId]);
      await c.query('UPDATE oauth_tokens SET revoked_at = now() WHERE client_id = $1 AND revoked_at IS NULL', [clientId]);
      await c.query('COMMIT');
      return (r.rowCount ?? 0) > 0;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }
  async saveToken(h: string, t: Omit<OAuthToken, 'revokedAt'>) {
    await this.pool.query(
      `INSERT INTO oauth_tokens (token_hash, client_id, tenant_key_id, scopes, expires_at) VALUES ($1, $2, $3, $4, $5)`,
      [h, t.clientId, t.tenantKeyId, t.scopes, t.expiresAt],
    );
  }
  async getToken(h: string) {
    const r = (
      await this.pool.query<{ client_id: string; tenant_key_id: string; scopes: string[]; expires_at: Date; revoked_at: Date | null }>(
        'SELECT client_id, tenant_key_id, scopes, expires_at, revoked_at FROM oauth_tokens WHERE token_hash = $1',
        [h],
      )
    ).rows[0];
    return r
      ? { clientId: r.client_id, tenantKeyId: r.tenant_key_id, scopes: r.scopes as PermissionScope[], expiresAt: r.expires_at, revokedAt: r.revoked_at }
      : null;
  }
  async revokeToken(h: string, clientId: string) {
    const r = await this.pool.query(
      'UPDATE oauth_tokens SET revoked_at = now() WHERE token_hash = $1 AND client_id = $2 AND revoked_at IS NULL',
      [h, clientId],
    );
    return (r.rowCount ?? 0) > 0;
  }
  async revokeTenant(tenantKeyId: string) {
    const c = await this.pool.query('UPDATE oauth_clients SET revoked_at = now() WHERE tenant_key_id = $1 AND revoked_at IS NULL', [tenantKeyId]);
    const t = await this.pool.query('UPDATE oauth_tokens SET revoked_at = now() WHERE tenant_key_id = $1 AND revoked_at IS NULL', [tenantKeyId]);
    return { clients: c.rowCount ?? 0, tokens: t.rowCount ?? 0 };
  }
}

/** What the auth middleware needs to know about the tenant key behind a token. */
export interface TenantKeyView {
  id: string;
  scopes: PermissionScope[];
  revoked: boolean;
  expiresAt: number | null;
}

export type TokenCheck =
  | { ok: true; tenantKeyId: string; clientId: string; scopes: PermissionScope[] }
  | { ok: false; error: 'invalid_token' | 'expired_token' | 'revoked_token' };

/** Validate a bearer token. Effective scopes = token ∩ tenant key's current scopes. */
export async function verifyAccessToken(
  store: OAuthStore,
  token: string,
  getKey: (id: string) => TenantKeyView | undefined,
  now = Date.now(),
): Promise<TokenCheck> {
  if (!/^cob_at_[A-Za-z0-9_-]{43}$/.test(token)) return { ok: false, error: 'invalid_token' };
  const t = await store.getToken(sha256(token));
  if (!t) return { ok: false, error: 'invalid_token' };
  if (t.revokedAt) return { ok: false, error: 'revoked_token' };
  if (t.expiresAt.getTime() <= now) return { ok: false, error: 'expired_token' };
  const key = getKey(t.tenantKeyId);
  if (!key || key.revoked || (key.expiresAt && now > key.expiresAt)) return { ok: false, error: 'revoked_token' };
  return { ok: true, tenantKeyId: t.tenantKeyId, clientId: t.clientId, scopes: t.scopes.filter((s) => key.scopes.includes(s)) };
}

function clientCredentials(req: Request): { clientId?: string; clientSecret?: string } {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    if (i > 0) return { clientId: decodeURIComponent(decoded.slice(0, i)), clientSecret: decodeURIComponent(decoded.slice(i + 1)) };
  }
  const b = (req.body ?? {}) as Record<string, unknown>;
  return {
    clientId: typeof b.client_id === 'string' ? b.client_id : undefined,
    clientSecret: typeof b.client_secret === 'string' ? b.client_secret : undefined,
  };
}

export type OAuthAudit = (event: string, payload: Record<string, unknown>, actor: string) => void;

/** POST /token and /revoke, mounted at /api/v1/oauth (no API key needed: the client authenticates itself). */
export function createOAuthRouter(deps: {
  store: () => OAuthStore;
  getKey: (id: string) => TenantKeyView | undefined;
  audit: OAuthAudit;
  ttlSeconds?: number;
}): Router {
  const ttl = Math.min(Math.max(deps.ttlSeconds ?? 900, 60), 3600);
  const router = Router();
  router.use(express.urlencoded({ extended: false, limit: '4kb' }));

  const oauthError = (res: Response, status: number, error: string, description?: string) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    if (status === 401) res.set('WWW-Authenticate', 'Basic realm="oauth"');
    res.status(status).json(description ? { error, error_description: description } : { error });
  };

  router.post('/token', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.grant_type !== 'client_credentials') {
        oauthError(res, 400, 'unsupported_grant_type');
        return;
      }
      const { clientId, clientSecret } = clientCredentials(req);
      if (!clientId || !clientSecret) {
        oauthError(res, 401, 'invalid_client');
        return;
      }
      const client = await deps.store().getClientBySecret(clientId, sha256(clientSecret));
      const key = client ? deps.getKey(client.tenantKeyId) : undefined;
      if (!client || client.revokedAt || !key || key.revoked || (key.expiresAt && Date.now() > key.expiresAt)) {
        deps.audit('oauth.token_denied', { clientId, ip: req.ip }, clientId);
        oauthError(res, 401, 'invalid_client');
        return;
      }
      const allowed = client.scopes.filter((s) => key.scopes.includes(s));
      let scopes = allowed;
      if (typeof body.scope === 'string' && body.scope.trim()) {
        const requested = body.scope.trim().split(/\s+/);
        const notAllowed = requested.filter((s) => !allowed.includes(s as PermissionScope));
        if (notAllowed.length) {
          oauthError(res, 400, 'invalid_scope', `not granted to this client: ${notAllowed.join(' ')}`);
          return;
        }
        scopes = requested as PermissionScope[];
      }
      const token = `cob_at_${crypto.randomBytes(32).toString('base64url')}`;
      const expiresAt = new Date(Date.now() + ttl * 1000);
      await deps.store().saveToken(sha256(token), { clientId, tenantKeyId: client.tenantKeyId, scopes, expiresAt });
      deps.audit('oauth.token_issued', { clientId, tenantKeyId: client.tenantKeyId, scopes, expiresAt: expiresAt.toISOString() }, clientId);
      res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' }).json({
        access_token: token,
        token_type: 'Bearer',
        expires_in: ttl,
        scope: scopes.join(' '),
      });
    } catch (err) {
      next(err);
    }
  });

  // RFC 7009: always 200 for an authenticated client, whether or not the token existed.
  router.post('/revoke', async (req, res, next) => {
    try {
      const { clientId, clientSecret } = clientCredentials(req);
      const client = clientId && clientSecret ? await deps.store().getClientBySecret(clientId, sha256(clientSecret)) : null;
      if (!client) {
        oauthError(res, 401, 'invalid_client');
        return;
      }
      const token = (req.body as Record<string, unknown>)?.token;
      if (typeof token === 'string' && (await deps.store().revokeToken(sha256(token), client.clientId))) {
        deps.audit('oauth.token_revoked', { clientId: client.clientId }, client.clientId);
      }
      res.set('Cache-Control', 'no-store').status(200).json({});
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/** Admin API for OAuth clients, mounted at /api/v1/admin/oauth/clients behind admin scope. */
export function createOAuthAdminRouter(deps: {
  store: () => OAuthStore;
  getKey: (id: string) => TenantKeyView | undefined;
  audit: OAuthAudit;
}): Router {
  const router = Router();
  const actor = (req: Request) => req.apiKeyRecord?.id ?? 'unknown-admin';

  router.get('/', async (_req, res, next) => {
    try {
      res.json({ data: await deps.store().listClients() });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const { name, tenantKeyId, scopes } = (req.body ?? {}) as { name?: unknown; tenantKeyId?: unknown; scopes?: unknown };
      if (typeof name !== 'string' || !name.trim() || typeof tenantKeyId !== 'string' || !Array.isArray(scopes) || scopes.length === 0) {
        res.status(400).json({ error: 'invalid_request', message: 'name, tenantKeyId and a non-empty scopes array are required' });
        return;
      }
      const key = deps.getKey(tenantKeyId);
      if (!key || key.revoked) {
        res.status(404).json({ error: 'tenant_key_not_found' });
        return;
      }
      // A client can never hold more than its tenant key.
      const excess = scopes.filter((s) => !key.scopes.includes(s as PermissionScope));
      if (excess.length) {
        res.status(400).json({ error: 'scope_exceeds_key', scopes: excess });
        return;
      }
      const clientId = `cob_client_${crypto.randomBytes(12).toString('hex')}`;
      const clientSecret = `cob_cs_${crypto.randomBytes(32).toString('base64url')}`;
      const client = await deps.store().createClient({
        clientId,
        secretHash: sha256(clientSecret),
        name: name.trim().slice(0, 200),
        tenantKeyId,
        scopes: scopes as PermissionScope[],
        createdBy: actor(req),
      });
      deps.audit('oauth.client_created', { clientId, tenantKeyId, scopes }, actor(req));
      // The secret is shown once and never stored in clear.
      res.status(201).set('Cache-Control', 'no-store').json({ ...client, clientSecret });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:clientId', async (req, res, next) => {
    try {
      if (!(await deps.store().revokeClient(req.params.clientId!))) {
        res.status(404).json({ error: 'client_not_found' });
        return;
      }
      deps.audit('oauth.client_revoked', { clientId: req.params.clientId }, actor(req));
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
