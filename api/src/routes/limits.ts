import { Router, Request, Response } from 'express';

export const limitsRouter = Router();

limitsRouter.get('/', (req: Request, res: Response) => {
  const key = req.apiKeyRecord;
  if (!key) { res.status(401).json({ error: 'missing_api_key' }); return; }
  const limits = { low: 60, standard: 120, high: 500 } as const;
  const limit = limits[key.rateLimit] ?? limits.standard;
  res.json({
    rateLimit: { limit, burst: limit, windowSeconds: 60, remaining: limit },
    funding: { daily: Number(process.env.DAILY_FUNDING_LIMIT ?? 0) || null },
    scopes: key.scopes,
  });
});
