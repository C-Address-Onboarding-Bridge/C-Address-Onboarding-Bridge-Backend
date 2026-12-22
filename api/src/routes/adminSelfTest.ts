import { Router, Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { getPool } from '../services/db';
import { getCacheClient, isRedisEnabled } from '../services/cache';
import { rpcPool } from '../services/rpcPool';
import { contractInstanceKey, runSelfTest, wasmHashOf, type SelfTestDeps } from '../services/selfTest';

/**
 * POST /api/v1/admin/self-test (#1193). Mounted behind rbacAuth and the
 * admin scope in index.ts. POST, not GET: it does live work on every call
 * and must never be cached or prefetched.
 *
 * 200 when every configured dependency passes, 503 when any fails; the body
 * reports each one separately either way.
 */
export function selfTestDepsFromConfig(): SelfTestDeps {
  const pool = getPool();
  const redis = isRedisEnabled() ? getCacheClient() : null;
  const contractId = config.soroban.bridgeContractId;
  return {
    database: pool ? async () => { await pool.query('SELECT 1'); } : null,
    redis: redis ? () => redis.ping() : null,
    rpcHealth: async () => {
      const health = await rpcPool.execute((server) => server.getHealth(), 'getHealth');
      const ledger = await rpcPool.execute((server) => server.getLatestLedger(), 'getLatestLedger');
      return { status: health.status, latestLedger: ledger.sequence };
    },
    contractInstance: contractId
      ? async () => {
          const { entries } = await rpcPool.execute(
            (server) => server.getLedgerEntries(contractInstanceKey(contractId)),
            'getLedgerEntries',
          );
          const entry = entries[0];
          return {
            found: !!entry,
            wasmHash: entry ? wasmHashOf(entry) : null,
            lastModifiedLedger: entry?.lastModifiedLedgerSeq ?? null,
          };
        }
      : null,
    timeoutMs: parseInt(process.env.SELF_TEST_TIMEOUT_MS || '5000', 10),
  };
}

export function createSelfTestRouter(deps: () => SelfTestDeps = selfTestDepsFromConfig): Router {
  const router = Router();
  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const report = await runSelfTest(deps());
      req.log?.info(
        { status: report.status, checks: Object.fromEntries(Object.entries(report.checks).map(([k, v]) => [k, v.status])) },
        'admin self-test',
      );
      res.setHeader('Cache-Control', 'no-store');
      res.status(report.status === 'pass' ? 200 : 503).json(report);
    } catch (err) {
      next(err);
    }
  });
  return router;
}
