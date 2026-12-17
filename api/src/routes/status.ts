import { Router, Request, Response, NextFunction } from 'express';
import { sorobanService, SorobanRpcError } from '../services/soroban';
import { getQueueStats } from '../jobs/queue';
import crypto from 'crypto';

const router = Router();

const TX_HASH_REGEX = /^[0-9a-fA-F]{64}$/;

interface StatusCacheEntry {
  data: unknown;
  expiresAt: number;
}

const STATUS_CACHE_TTL_MS = 30_000;
const statusCache = new Map<string, StatusCacheEntry>();
const STATUS_FIELDS = new Set(['status', 'hash', 'error', 'explorerUrl']);
function sendStatus(res: Response, value: unknown, rawFields?: unknown): void {
  const fields = typeof rawFields === 'string' ? rawFields.split(',').map((field) => field.trim()).filter(Boolean) : [];
  const unknown = fields.filter((field) => !STATUS_FIELDS.has(field));
  if (unknown.length) { res.status(400).json({ error: 'invalid_fields', fields: unknown }); return; }
  const body = fields.length && value && typeof value === 'object'
    ? Object.fromEntries(fields.map((field) => [field, (value as Record<string, unknown>)[field]]).filter(([, item]) => item !== undefined))
    : value;
  const etag = `"${crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, max-age=0');
  if (res.req.headers['if-none-match'] === etag) { res.status(304).end(); return; }
  res.json(body);
}

function getCachedStatus(txHash: string): unknown | undefined {
  const entry = statusCache.get(txHash);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    statusCache.delete(txHash);
    return undefined;
  }
  return entry.data;
}

function setCachedStatus(txHash: string, data: unknown): void {
  statusCache.set(txHash, { data, expiresAt: Date.now() + STATUS_CACHE_TTL_MS });
}

export function invalidateStatusCache(txHash?: string): void {
  if (txHash) {
    statusCache.delete(txHash);
    return;
  }
  statusCache.clear();
}

router.get('/queues', async (_req: Request, res: Response) => {
  try {
    const stats = await getQueueStats();
    return res.json(stats);
  } catch (error) {
    return res.status(500).json({
      error: 'Failed to fetch queue stats',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

router.get('/health', (_req: Request, res: Response) => {
  return res.json({ status: 'ok' });
});

router.get('/:txHash', async (req: Request, res: Response, next: NextFunction) => {
  const { txHash } = req.params;

  if (!TX_HASH_REGEX.test(txHash)) {
    return res.status(400).json({
      error: 'Invalid transaction hash',
      message: 'Transaction hash must be a 64-character hex string',
    });
  }

  const cached = getCachedStatus(txHash);
  if (cached !== undefined) {
    return sendStatus(res, cached, req.query.fields);
  }

  try {
    const status = await sorobanService.getTransactionStatus(txHash);
    setCachedStatus(txHash, status);
    return sendStatus(res, status, req.query.fields);
  } catch (error) {
    if (error instanceof SorobanRpcError) {
      return res.status(503).json({
        error: 'Soroban RPC unavailable',
        message: error.message,
      });
    }
    next(error);
  }
});

router.post('/batch', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const hashes = Array.isArray(req.body?.txHashes) ? req.body.txHashes : req.body?.hashes;
    if (!Array.isArray(hashes) || hashes.length === 0 || hashes.length > 50 || hashes.some((hash) => typeof hash !== 'string' || !TX_HASH_REGEX.test(hash))) {
      res.status(400).json({ error: 'invalid_tx_hashes', message: 'Provide 1 to 50 64-character transaction hashes' });
      return;
    }
    const data = await Promise.all(hashes.map(async (hash: string) => {
      try {
        const cached = getCachedStatus(hash);
        const status = cached ?? await sorobanService.getTransactionStatus(hash);
        if (!cached) setCachedStatus(hash, status);
        return { hash, data: status };
      } catch (error) {
        return { hash, error: error instanceof Error ? error.message : 'status_unavailable' };
      }
    }));
    res.json({ data });
  } catch (error) { next(error); }
});

export const statusRouter = router;
export default router;
