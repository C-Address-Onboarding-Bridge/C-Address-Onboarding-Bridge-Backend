import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { STELLAR_ADDRESS_REGEX, isValidStellarAddress } from '../utils/constants';
import { sorobanService } from '../services/soroban';
import { buildCacheKey, cacheDelPattern, CACHE_TTL } from '../services/cache';
import { cacheMiddleware } from '../middleware/cache';
import { setFeeRateBps } from '../services/metrics';
import crypto from 'crypto';

/** Express router for quote endpoints. Mounted at `/api/v1/quote`. */
export const quoteRouter = Router();

const getQuoteSchema = z.object({
  sourceAsset: z.string().min(1),
  amount: z.string().regex(/^\d+$/, 'amount must be an integer string (stroops)'),
  targetAddress: z.string().regex(STELLAR_ADDRESS_REGEX).refine(isValidStellarAddress, 'invalid target Stellar address'),
  sourceAddress: z.string().regex(STELLAR_ADDRESS_REGEX).refine(isValidStellarAddress, 'invalid source Stellar address').optional(),
  token: z.string().regex(STELLAR_ADDRESS_REGEX).refine(isValidStellarAddress, 'invalid token Stellar address').optional(),
});

async function computeQuote(req: Request) {
  const params = getQuoteSchema.parse(req.query);
  const quote = await sorobanService.getQuote(
    params.sourceAsset,
    params.amount,
    params.targetAddress,
  );
  setFeeRateBps(quote.feeBps);
  return quote;
}

quoteRouter.get(
  '/',
  cacheMiddleware({
    ttl: CACHE_TTL.quote,
    keyFn: (req) => {
      const params = getQuoteSchema.parse(req.query);
      return buildCacheKey(
        'quote',
        `${params.sourceAsset}:${params.amount}:${params.targetAddress}:${params.sourceAddress ?? ''}:${params.token ?? ''}`,
      );
    },
    revalidate: computeQuote,
  }),
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const params = getQuoteSchema.parse(_req.query);
      const quote = await sorobanService.getQuote(
        params.sourceAsset,
        params.amount,
        params.targetAddress,
        params.sourceAddress,
        params.token,
      );

      setFeeRateBps(quote.feeBps);
      const expiresAt = Date.now() + 60_000;
      const payload = JSON.stringify({ keyId: _req.apiKeyRecord?.id ?? 'anonymous', sourceAsset: params.sourceAsset, amount: params.amount, targetAddress: params.targetAddress, expiresAt });
      const secret = process.env.QUOTE_SIGNING_SECRET ?? process.env.REQUEST_SIGNING_SECRET ?? 'development-quote-secret';
      const encoded = Buffer.from(payload).toString('base64url');
      const signature = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
      const body = { ...quote, quoteId: `${encoded}.${signature}`, expiresAt };
      const etag = `"${crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')}"`;
      res.setHeader('ETag', etag);
      if (_req.headers['if-none-match'] === etag) { res.status(304).end(); return; }
      res.json(body);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * Invalidate all quote cache entries for a given asset.
 * Called when a new ledger / block is detected.
 */
export async function invalidateQuoteCache(sourceAsset?: string): Promise<void> {
  if (sourceAsset) {
    await cacheDelPattern(buildCacheKey('quote', `${sourceAsset}:*`));
  } else {
    await cacheDelPattern(buildCacheKey('quote', '*'));
  }
}
