import { Request, Response, NextFunction } from 'express';
import { requestTimeouts } from '../services/metrics';

const DEFAULT_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS ?? 30_000);

export function requestTimeoutMiddleware(req: Request, res: Response, next: NextFunction): void {
  const override = Number(req.header('x-request-timeout-ms') ?? 0);
  const timeoutMs = Number.isFinite(override) && override > 0 ? Math.min(override, DEFAULT_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => {
    if (res.headersSent) return;
    requestTimeouts.inc({ route: req.route?.path ?? req.path });
    res.status(504).json({ error: 'request_timeout', message: 'The request exceeded its time limit', correlationId: req.correlationId });
  }, timeoutMs);
  res.once('finish', () => clearTimeout(timer));
  res.once('close', () => clearTimeout(timer));
  next();
}
