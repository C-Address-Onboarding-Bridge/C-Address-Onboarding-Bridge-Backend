import { Router, Request, Response, NextFunction } from 'express';
import { getPool } from '../services/db';
import { findArchivedTransaction } from '../services/transactionArchive';

/**
 * GET /api/v1/admin/archive/transactions/:idOrHash (#1201): lookup stub for
 * transactions moved to cold storage. Says whether and where a transaction
 * was archived; restoring it is an operator action
 * (scripts/archive-transactions.ts restore <objectKey>).
 * Mounted behind rbacAuth and the admin scope in index.ts.
 */
export const adminArchiveRouter = Router();

adminArchiveRouter.get('/transactions/:idOrHash', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const pool = getPool();
    if (!pool) {
      res.status(503).json({ error: 'database_not_configured' });
      return;
    }
    const ref = await findArchivedTransaction(pool, req.params.idOrHash!);
    if (!ref) {
      res.status(404).json({ error: 'not_archived' });
      return;
    }
    res.json({ archived: true, ...ref, archivedAt: new Date(ref.archivedAt).toISOString() });
  } catch (err) {
    next(err);
  }
});
