import type { NextFunction, Request, Response } from 'express';
import { getApiKey, rbacAuth } from '../middleware/rbacAuth';
import { verifyAccessToken, type OAuthStore, type TenantKeyView } from './oauth';

/**
 * Authentication for every protected route (#1183, #1184):
 *
 *   1. X-Api-Key            → rbacAuth, exactly as before.
 *   2. Authorization: Bearer → an OAuth2 access token (client credentials).
 *   3. a bound client cert   → that tenant's key (mTLS, when enabled).
 *
 * All three end with the same req.apiKeyRecord and req.resolvedScopes, so
 * requireScopes() and tenant scoping work unchanged. When a client
 * certificate is presented alongside a key or token, it must map to the same
 * tenant.
 */
export function tenantKeyView(id: string): TenantKeyView | undefined {
  const k = getApiKey(id);
  return k ? { id: k.id, scopes: k.scopes, revoked: k.revoked, expiresAt: k.expiresAt } : undefined;
}

function attachTenant(req: Request, keyId: string, scopes: string[]): boolean {
  const k = getApiKey(keyId);
  if (!k) return false;
  req.apiKeyRecord = k as Request['apiKeyRecord'];
  req.resolvedScopes = [...scopes] as Request['resolvedScopes'];
  return true;
}

export function createAuthenticate(deps: { oauthStore: () => OAuthStore | null }) {
  return function authenticate(req: Request, res: Response, next: NextFunction): void {
    const certTenant = req.mtlsTenantKeyId;
    const mismatch = (tenant: string | undefined) => certTenant !== undefined && tenant !== certTenant;

    if (req.headers['x-api-key']) {
      rbacAuth(req, res, () => {
        if (mismatch(req.apiKeyRecord?.id)) {
          res.status(401).json({ error: 'client_certificate_mismatch' });
          return;
        }
        next();
      });
      return;
    }

    const auth = req.headers.authorization;
    if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
      const store = deps.oauthStore();
      if (!store) {
        res.status(401).json({ error: 'invalid_token' });
        return;
      }
      verifyAccessToken(store, auth.replace(/^Bearer\s+/i, '').trim(), tenantKeyView)
        .then((r) => {
          if (!r.ok) {
            res.set('WWW-Authenticate', `Bearer error="invalid_token"`).status(401).json({ error: r.error });
            return;
          }
          if (mismatch(r.tenantKeyId)) {
            res.status(401).json({ error: 'client_certificate_mismatch' });
            return;
          }
          if (!attachTenant(req, r.tenantKeyId, r.scopes)) {
            res.status(401).json({ error: 'revoked_token' });
            return;
          }
          next();
        })
        .catch(next);
      return;
    }

    if (certTenant) {
      const key = tenantKeyView(certTenant);
      if (!key || key.revoked || (key.expiresAt && Date.now() > key.expiresAt)) {
        res.status(401).json({ error: 'revoked_api_key' });
        return;
      }
      attachTenant(req, certTenant, key.scopes);
      next();
      return;
    }

    rbacAuth(req, res, next); // → 401 missing_api_key, as before
  };
}
