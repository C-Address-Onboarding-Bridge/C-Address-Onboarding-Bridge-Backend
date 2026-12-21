import { Router, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { getPool } from '../services/db';
import {
  ExportInProgressError,
  TenantExportWorker,
  getExport,
  getExportContent,
  listExports,
  requestExport,
  type ExportRecord,
} from '../services/tenantExport';

/**
 * Per-tenant data export API (#1185). Mounted behind rbacAuth, so every
 * request carries the tenant's API key; a tenant only ever sees its own exports.
 *
 *   POST /api/v1/exports               start an export (202)
 *   GET  /api/v1/exports               list this tenant's exports
 *   GET  /api/v1/exports/:id           status, and downloadUrl once ready
 *   GET  /api/v1/exports/:id/download  the export (gzipped JSON) until expiresAt, then 410
 *
 * The download link expires (EXPORT_LINK_TTL_HOURS, default 24) and still
 * requires the tenant's API key, so a leaked URL alone is useless and no
 * bearer token ever appears in a URL or an access log.
 */

/**
 * Audit sink, supplied by index.ts (which appends to the integrity audit log).
 * Kept injectable so this module does not import services/auditLog.
 */
export type ExportAudit = (event: string, payload: Record<string, unknown>, actor: string) => void;

function view(r: ExportRecord, base: string) {
  return {
    id: r.id,
    status: r.status,
    requestedAt: r.requestedAt,
    completedAt: r.completedAt,
    expiresAt: r.expiresAt,
    sizeBytes: r.sizeBytes,
    sha256: r.sha256,
    rowCounts: r.summary,
    error: r.status === 'failed' ? 'export_failed' : undefined,
    downloadUrl: r.status === 'ready' ? `${base}/${r.id}/download` : undefined,
  };
}

export function createExportsRouter(deps: { audit: ExportAudit; pool?: () => Pool | null }): Router {
  const poolOf = deps.pool ?? getPool;
  const audit = deps.audit;
  const router = Router();

  const tenant = (req: Request) => req.apiKeyRecord?.id;
  const base = (req: Request) => req.baseUrl;

  const ctx = (req: Request, res: Response): { pool: Pool; apiKeyId: string } | null => {
    const apiKeyId = tenant(req);
    if (!apiKeyId) {
      res.status(401).json({ error: 'unauthorized' });
      return null;
    }
    const pool = poolOf();
    if (!pool) {
      res.status(503).json({ error: 'exports_unavailable', message: 'Data exports need the database.' });
      return null;
    }
    return { pool, apiKeyId };
  };

  router.post('/', async (req, res, next) => {
    const c = ctx(req, res);
    if (!c) return;
    try {
      const record = await requestExport(c.pool, c.apiKeyId);
      audit('tenant_data_export.requested', { exportId: record.id, apiKeyId: c.apiKeyId, ip: req.ip }, c.apiKeyId);
      res.status(202).location(`${base(req)}/${record.id}`).json(view(record, base(req)));
    } catch (err) {
      if (err instanceof ExportInProgressError) {
        res.status(409).json({ error: 'export_in_progress', exportId: err.existingId });
        return;
      }
      next(err);
    }
  });

  router.get('/', async (req, res, next) => {
    const c = ctx(req, res);
    if (!c) return;
    try {
      res.json({ data: (await listExports(c.pool, c.apiKeyId)).map((r) => view(r, base(req))) });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    const c = ctx(req, res);
    if (!c) return;
    try {
      const record = await getExport(c.pool, c.apiKeyId, req.params.id!);
      if (!record) {
        res.status(404).json({ error: 'export_not_found' });
        return;
      }
      res.json(view(record, base(req)));
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/download', async (req, res, next) => {
    const c = ctx(req, res);
    if (!c) return;
    try {
      const result = await getExportContent(c.pool, c.apiKeyId, req.params.id!);
      if (!result.ok) {
        const status = { not_found: 404, not_ready: 409, expired: 410 }[result.reason];
        res.status(status).json({ error: `export_${result.reason}` });
        return;
      }
      audit(
        'tenant_data_export.downloaded',
        { exportId: result.record.id, apiKeyId: c.apiKeyId, sha256: result.record.sha256, ip: req.ip },
        c.apiKeyId,
      );
      res
        .status(200)
        .set({
          'Content-Type': 'application/gzip',
          'Content-Disposition': `attachment; filename="${result.record.id}.json.gz"`,
          'Cache-Control': 'no-store',
          'X-Content-SHA256': result.record.sha256 ?? '',
        })
        .send(result.content);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

/** The worker index.ts starts; its completions, failures and expiries are audited. */
export function createTenantExportWorker(pool: Pool, audit: ExportAudit, env: NodeJS.ProcessEnv = process.env) {
  if (env.EXPORT_WORKER_ENABLED === 'false') return null;
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return new TenantExportWorker(pool, {
    linkTtlMs: num(env.EXPORT_LINK_TTL_HOURS, 24) * 3600_000,
    maxRowsPerTable: num(env.EXPORT_MAX_ROWS_PER_TABLE, 100_000),
    maxBytes: num(env.EXPORT_MAX_BYTES, 50 * 1024 * 1024),
    onEvent: (event, record) => audit(`tenant_data_export.${event}`, { exportId: record.id, ...record }, 'system'),
  });
}
