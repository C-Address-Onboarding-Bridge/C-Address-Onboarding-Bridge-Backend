import { Router } from 'express';
import type { Pool } from 'pg';
import { getErasureReceipt, offboardTenant, TenantNotFoundError, verifyReceipt } from '../services/tenantOffboarding';

/**
 * Tenant offboarding admin API (#1186), mounted at /api/v1/admin/tenants behind admin scope.
 *
 *   POST /:keyId/offboard  { reason, dryRun?: boolean = true }
 *   GET  /erasure-receipts/:receiptId
 *
 * Dry run is the default: erasing needs an explicit "dryRun": false.
 */
export function createAdminTenantsRouter(deps: {
  pool: () => Pool | null;
  audit: (event: string, payload: Record<string, unknown>, actor: string) => void;
  /** Revoke what lives outside Postgres (in-memory key store, OAuth fallback store). */
  revokeOutsideDb: (tenantKeyId: string) => Promise<void>;
  manualStepsFor: (tenantKeyId: string) => string[];
}): Router {
  const router = Router();

  router.post('/:keyId/offboard', async (req, res, next) => {
    const pool = deps.pool();
    if (!pool) {
      res.status(503).json({ error: 'offboarding_unavailable', message: 'Offboarding needs the database.' });
      return;
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length < 3 || reason.length > 500) {
      res.status(400).json({ error: 'invalid_reason', message: 'reason is required (3-500 characters)' });
      return;
    }
    if (req.body?.dryRun !== undefined && typeof req.body.dryRun !== 'boolean') {
      res.status(400).json({ error: 'invalid_dry_run' });
      return;
    }
    const dryRun = req.body?.dryRun !== false;
    const tenantKeyId = req.params.keyId!;
    const actor = req.apiKeyRecord?.id ?? 'unknown-admin';
    if (tenantKeyId === actor) {
      res.status(400).json({ error: 'cannot_offboard_self' });
      return;
    }
    try {
      const receipt = await offboardTenant(pool, {
        tenantKeyId,
        requestedBy: actor,
        reason,
        dryRun,
        afterCommit: () => deps.revokeOutsideDb(tenantKeyId),
        manualSteps: deps.manualStepsFor(tenantKeyId),
      });
      deps.audit(
        dryRun ? 'tenant.offboard_dry_run' : 'tenant.offboarded',
        {
          tenantKeyId,
          receiptId: receipt.receiptId,
          receiptSha256: receipt.sha256,
          rows: Object.fromEntries(receipt.tables.map((t) => [t.table, t.rows])),
          reason,
        },
        actor,
      );
      res.status(dryRun ? 200 : 201).set('Cache-Control', 'no-store').json(receipt);
    } catch (err) {
      if (err instanceof TenantNotFoundError) {
        res.status(404).json({ error: 'tenant_not_found' });
        return;
      }
      next(err);
    }
  });

  router.get('/erasure-receipts/:receiptId', async (req, res, next) => {
    const pool = deps.pool();
    if (!pool) {
      res.status(503).json({ error: 'offboarding_unavailable' });
      return;
    }
    try {
      const receipt = await getErasureReceipt(pool, req.params.receiptId!);
      if (!receipt) {
        res.status(404).json({ error: 'receipt_not_found' });
        return;
      }
      res.json({ receipt, verified: verifyReceipt(receipt) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
