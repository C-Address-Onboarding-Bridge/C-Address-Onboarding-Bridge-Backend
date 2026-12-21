import type { NextFunction, Request, Response } from 'express';
import { markWrite } from '../services/db';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Read-your-writes for the read replica (#1197). After a tenant's successful
 * write request, that tenant's reads stay on the primary for
 * DB_REPLICA_READ_YOUR_WRITES_MS, so a resource it just created is visible to
 * its next list or status read even if the replica has not caught up.
 *
 * Registered before the routers: the API key is attached later by rbacAuth,
 * so it is read when the response finishes.
 *
 * The marker lives in this process. Behind a load balancer a follow-up read
 * can land on another instance; there it is bounded by DB_REPLICA_MAX_LAG_MS,
 * beyond which every instance reads from the primary anyway.
 */
export function readYourWritesMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (WRITE_METHODS.has(req.method)) {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 400) markWrite(req.apiKeyRecord?.id);
    });
  }
  next();
}
