import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  createApiKey,
  revokeApiKey,
  listApiKeys,
  getApiKey,
  updateApiKey,
  rotateApiKey,
  getAuditLog,
  requireScopes,
  validateIpOrCidr,
  PermissionScope,
} from '../middleware/rbacAuth';

export const apiKeysRouter = Router();

const PERMISSION_SCOPES: PermissionScope[] = [
  'quote:read',
  'fund:write',
  'status:read',
  'offramp:write',
  'cex:read',
  'cex:withdraw',
  'admin:keys',
  'transactions:read',
  'metrics:read',
];

const patchApiKeySchema = z
  .object({
    name: z.string().min(1),
    scopes: z.array(z.enum(PERMISSION_SCOPES as [PermissionScope, ...PermissionScope[]])).min(1),
    ipWhitelist: z.array(
      z.string().refine(validateIpOrCidr, { message: 'Invalid IP address or CIDR' })
    ),
    expiresAt: z.number().nullable(),
    rateLimit: z.enum(['low', 'standard', 'high']),
  })
  .partial();

const createApiKeySchema = z.object({
  name: z.string().min(1),
  scopes: z.array(z.enum(PERMISSION_SCOPES as [PermissionScope, ...PermissionScope[]])).min(1),
  ipWhitelist: z.array(
    z.string().refine(validateIpOrCidr, { message: 'Invalid IP address or CIDR' })
  ).optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
  rateLimit: z.enum(['low', 'standard', 'high']).optional(),
});

// A caller may only grant scopes it itself holds. Without this, any
// admin:keys holder could mint a key with cex:withdraw or admin:keys even
// though it never held those scopes to begin with (privilege escalation).
function disallowedScopes(requested: PermissionScope[], granted: PermissionScope[]): PermissionScope[] {
  return requested.filter((scope) => !granted.includes(scope));
}

apiKeysRouter.post('/', requireScopes('admin:keys'), (req: Request, res: Response, next: NextFunction) => {
  let parsed: z.infer<typeof createApiKeySchema>;
  try {
    parsed = createApiKeySchema.parse(req.body);
  } catch (err) {
    next(err);
    return;
  }

  const { name, scopes, ipWhitelist, expiresAt, rateLimit } = parsed;
  const granted = req.resolvedScopes ?? [];
  const disallowed = disallowedScopes(scopes, granted);
  if (disallowed.length > 0) {
    res.status(403).json({ error: 'insufficient_scope', message: 'cannot grant scopes you do not hold', disallowed });
    return;
  }

  const createdBy = req.apiKeyRecord?.id ?? 'unknown';
  const { rawKey, record } = createApiKey({ name, scopes, ipWhitelist, expiresAt, rateLimit, createdBy });

  res.status(201).json({ rawKey, signingSecret: record.signingSecret, id: record.id, name: record.name, scopes: record.scopes });
});

// Keys are tenant-scoped: an admin:keys holder can administer only keys it
// created itself, not every tenant's keys platform-wide.
apiKeysRouter.get('/', requireScopes('admin:keys'), (req: Request, res: Response) => {
  const callerId = req.apiKeyRecord?.id ?? '';
  res.json({ keys: listApiKeys().filter((k) => k.createdBy === callerId) });
});

apiKeysRouter.get('/me', (req: Request, res: Response) => {
  const key = req.apiKeyRecord;
  if (!key) { res.status(401).json({ error: 'missing_api_key' }); return; }
  res.json({ id: key.id, name: key.name, scopes: key.scopes, expiresAt: key.expiresAt, lastUsedAt: key.lastUsedAt, rateLimit: key.rateLimit });
});

apiKeysRouter.get('/limits', (req: Request, res: Response) => {
  const key = req.apiKeyRecord;
  if (!key) { res.status(401).json({ error: 'missing_api_key' }); return; }
  const limits = { low: 60, standard: 120, high: 500 } as const;
  const limit = limits[key.rateLimit] ?? limits.standard;
  res.json({ rateLimit: { limit, burst: limit, windowSeconds: 60, remaining: limit }, funding: { daily: Number(process.env.DAILY_FUNDING_LIMIT ?? 0) || null }, scopes: key.scopes });
});

apiKeysRouter.get('/:id/usage', (req: Request, res: Response) => {
  const record = getApiKey(req.params.id);
  const caller = req.apiKeyRecord;
  if (!record || !caller || (record.createdBy !== caller.id && !(req.resolvedScopes ?? []).includes('admin:keys'))) {
    res.status(404).json({ error: 'not_found' }); return;
  }
  const requestedDays = Number(req.query.days ?? 30);
  const days = Number.isFinite(requestedDays) ? Math.min(90, Math.max(1, Math.floor(requestedDays))) : 30;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const entries = getAuditLog(0, 1_000_000).entries.filter((entry) => entry.keyId === record.id && entry.ts >= cutoff);
  const byDay: Record<string, number> = {};
  for (const entry of entries) { const day = new Date(entry.ts).toISOString().slice(0, 10); byDay[day] = (byDay[day] ?? 0) + 1; }
  res.json({ keyId: record.id, days, total: entries.length, byDay });
});

apiKeysRouter.get('/audit', requireScopes('admin:keys'), (req: Request, res: Response) => {
  const callerId = req.apiKeyRecord?.id ?? '';
  const rawOffset = parseInt(req.query.offset as string, 10);
  const rawLimit = parseInt(req.query.limit as string, 10);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 100;
  // Pull a generously sized window from the full log, then filter and
  // re-paginate so the caller only ever sees its own key's activity.
  const ownKeyIds = new Set(listApiKeys().filter((k) => k.createdBy === callerId).map((k) => k.id));
  ownKeyIds.add(callerId);
  const full = getAuditLog(0, 1_000_000);
  const filtered = full.entries.filter((e) => ownKeyIds.has(e.keyId));
  res.json({
    entries: filtered.slice(offset, offset + limit),
    total: filtered.length,
    offset,
    limit,
  });
});

function ownsKey(req: Request, id: string): boolean {
  const record = getApiKey(id);
  if (!record) return false;
  return record.createdBy === (req.apiKeyRecord?.id ?? '');
}

apiKeysRouter.get('/:id', requireScopes('admin:keys'), (req: Request, res: Response) => {
  const record = getApiKey(req.params.id);
  if (!record || record.createdBy !== (req.apiKeyRecord?.id ?? '')) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  res.json(record);
});

apiKeysRouter.post('/:id/rotate', (req: Request, res: Response, next: NextFunction) => {
  try {
    const caller = req.apiKeyRecord;
    if (!caller) { res.status(401).json({ error: 'missing_api_key' }); return; }
    if (caller.id !== req.params.id && !(req.resolvedScopes ?? []).includes('admin:keys')) {
      res.status(403).json({ error: 'insufficient_scope', required: ['admin:keys'] });
      return;
    }
    const gracePeriodDays = z.object({ gracePeriodDays: z.number().int().min(1).max(30).default(7) }).parse(req.body ?? {}).gracePeriodDays;
    const rotated = rotateApiKey(req.params.id, gracePeriodDays);
    if (!rotated) { res.status(404).json({ error: 'not_found' }); return; }
    res.status(201).json({
      rawKey: rotated.rawKey,
      signingSecret: rotated.record.signingSecret,
      id: rotated.record.id,
      name: rotated.record.name,
      scopes: rotated.record.scopes,
      expiresAt: rotated.expiresAt,
    });
  } catch (err) { next(err); }
});

apiKeysRouter.patch('/:id', requireScopes('admin:keys'), (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!ownsKey(req, req.params.id)) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const patch = patchApiKeySchema.parse(req.body);
    if (patch.scopes !== undefined) {
      const granted = req.resolvedScopes ?? [];
      const disallowed = disallowedScopes(patch.scopes, granted);
      if (disallowed.length > 0) {
        res.status(403).json({ error: 'insufficient_scope', message: 'cannot grant scopes you do not hold', disallowed });
        return;
      }
    }
    const updated = updateApiKey(req.params.id, patch);
    if (!updated) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({ status: 'updated' });
  } catch (err) {
    next(err);
  }
});

apiKeysRouter.delete('/:id', requireScopes('admin:keys'), (req: Request, res: Response) => {
  if (!ownsKey(req, req.params.id)) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  const revoked = revokeApiKey(req.params.id);
  if (!revoked) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  res.json({ status: 'revoked' });
});
