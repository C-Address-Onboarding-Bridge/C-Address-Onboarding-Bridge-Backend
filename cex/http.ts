import crypto from 'crypto';
import type { WithdrawalRequest } from './withdrawal-router';

/**
 * Thrown when an exchange request times out before the exchange responds.
 * Signals that the outcome is **unknown** — the exchange may have processed
 * the request despite not replying in time.
 */
export class ExchangeTimeoutError extends Error {
  readonly isTimeout = true as const;
  constructor(url: string, timeoutMs: number) {
    super(`Exchange request to ${url} timed out after ${timeoutMs} ms — outcome unknown`);
    this.name = 'ExchangeTimeoutError';
  }
}

/** Runs an exchange request, aborting after `timeoutMs`. */
async function requestExchange(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    // AbortError means OUR timer fired — the connection was cut by us, not the
    // exchange. The exchange may have processed the request already.
    if (controller.signal.aborted) {
      throw new ExchangeTimeoutError(url, timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** POSTs to an exchange endpoint, aborting after `timeoutMs` (default 15 s). */
export function postToExchange(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs = 15_000,
): Promise<Response> {
  return requestExchange(url, { method: 'POST', headers, body }, timeoutMs);
}

/** GETs an exchange endpoint (status/reconciliation lookups), aborting after `timeoutMs`. */
export function getFromExchange(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 15_000,
): Promise<Response> {
  return requestExchange(url, { method: 'GET', headers }, timeoutMs);
}

/**
 * Returns `true` when an error is a network-level abort/timeout that means the
 * exchange outcome is unknown (safe to call repeatedly).
 */
export function isTimeoutError(err: unknown): err is ExchangeTimeoutError {
  return err instanceof ExchangeTimeoutError;
}

/**
 * Deterministic client-supplied idempotency key for a withdrawal request.
 * Stable across retries of the same logical withdrawal, so exchanges that
 * support a client order id (Binance `withdrawOrderId`, OKX `clientId`)
 * de-duplicate rather than double-send.
 */
export function clientOrderIdFor(exchange: string, req: WithdrawalRequest): string {
  return `bridge-${crypto
    .createHash('sha256')
    .update(`${exchange}:${req.destinationAddress}:${req.asset}:${req.amount}:${req.network}`)
    .digest('hex')
    .slice(0, 32)}`;
}
