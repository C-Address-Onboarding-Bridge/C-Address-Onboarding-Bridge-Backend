import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { logger } from '../logger';
import { CircuitOpenError } from '../circuit-breaker';
import { getErrorReporter } from '../monitoring/errorReporter';

/**
 * Application-level error with an explicit HTTP status code.
 * Throw this from route handlers to produce a structured JSON error response.
 */
export class AppError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/**
 * Express error-handling middleware. Must be registered last.
 * Handles `ZodError` (validation), `AppError` (known errors), and unexpected errors.
 *
 * TODO: replace `console.error` with the shared pino logger once the logger is
 * extracted from `index.ts` into a standalone module (avoids circular import).
 */
export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  const problem = _req.accepts('application/problem+json');
  const respond = (status: number, body: Record<string, unknown>) => {
    if (!problem) { res.status(status).json(body); return; }
    res.status(status).type('application/problem+json').json({
      type: `https://c-address-bridge.dev/problems/${String(body.error ?? 'internal_server_error')}`,
      title: String(body.error ?? 'internal_server_error'),
      status,
      detail: String(body.message ?? body.error ?? 'Request failed'),
      instance: _req.originalUrl,
      ...body,
    });
  };
  if (err instanceof ZodError) {
    logger.error({ err, message: 'Validation error' });
    respond(400, {
      error: 'validation_error',
      details: err.errors,
    });
    return;
  }

  if (err instanceof CircuitOpenError) {
    logger.warn({ service: err.service, message: err.message });
    respond(503, {
      error: 'service_unavailable',
      message: `${err.service} is temporarily unavailable, please retry later`,
    });
    return;
  }

  if (err instanceof AppError) {
    logger.error({ err, message: err.message });
    respond(err.statusCode, {
      error: err.message,
    });
    return;
  }

  const codedError = err as Error & { code?: string; restorePreamble?: unknown };
  if (codedError.code === 'TRY_AGAIN_LATER') {
    const retryableError = codedError as typeof codedError & { hash?: string };
    logger.warn({ err, message: err.message });
    respond(503, {
      error: codedError.code,
      message: err.message,
      ...(retryableError.hash ? { hash: retryableError.hash } : {}),
    });
    return;
  }
  if (codedError.code === 'RESTORE_REQUIRED') {
    logger.warn({ err, message: err.message });
    respond(400, {
      error: codedError.code,
      message: err.message,
      restorePreamble: codedError.restorePreamble,
    });
    return;
  }
  if (codedError.code === 'SIMULATION_FAILED') {
    logger.error({ err, message: err.message });
    respond(400, { error: codedError.code, message: err.message });
    return;
  }

  // body-parser (and other upstream middleware) throws errors that carry
  // their own HTTP status, e.g. SyntaxError{status:400,type:'entity.parse.failed'}
  // for malformed JSON, or {status:413,type:'entity.too.large'} for oversized
  // bodies. Those are client errors, not server bugs: honour the status and
  // log at warn instead of error so malformed input can't fill error logs.
  const bodyParserErr = err as Error & { status?: number; statusCode?: number; type?: string };
  const status = bodyParserErr.status ?? bodyParserErr.statusCode;
  if (status && status >= 400 && status < 500) {
    logger.warn({ err, message: 'Client error' });
    if (bodyParserErr.type === 'entity.too.large' || status === 413) {
      respond(413, { error: 'payload_too_large' });
      return;
    }
    if (bodyParserErr.type === 'entity.parse.failed' || status === 400) {
      respond(400, { error: 'invalid_json' });
      return;
    }
    respond(status, { error: 'bad_request' });
    return;
  }

  logger.error({ err, message: 'Unexpected error' });
  // Only unexpected 5xx errors are aggregated (#1189); client errors and known
  // failures above are not bugs. No-op unless ERROR_REPORTING_DSN is set.
  getErrorReporter().captureException(err, {
    tags: {
      method: _req.method,
      // The route pattern, not the URL: no ids, addresses or query strings.
      route: `${_req.baseUrl ?? ''}${(_req.route as { path?: string } | undefined)?.path ?? ''}` || 'unmatched',
      status: 500,
    },
    extra: { requestId: (_req as Request & { id?: string }).id },
  });
  res.status(500).json({
    error: 'internal_server_error',
  });
}
