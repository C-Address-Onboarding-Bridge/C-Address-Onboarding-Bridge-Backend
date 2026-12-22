import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

/**
 * Server-Timing header (#1192): where a request's time went, for browser dev
 * tools and SDK debugging.
 *
 *   Server-Timing: cache;dur=1.2;desc="2 lookups", rpc;dur=84.0;desc="1 call", handler;dur=91.7
 *
 * - `handler`: from this middleware to the response headers being written.
 * - `cache`:   total time in Redis cache lookups (cacheGet / swrGet).
 * - `rpc`:     total time in Soroban RPC calls (rpcPool.execute). Calls that
 *              overlap are summed, so this can exceed `handler`.
 *
 * Only these fixed metric names and a call count are ever emitted: no hosts,
 * URLs, keys or provider names, so the header reveals nothing about internal
 * topology. Off by default in production (SERVER_TIMING_ENABLED).
 */
export type TimingMetric = 'cache' | 'rpc';

interface Timings {
  totals: Map<TimingMetric, { ms: number; count: number }>;
}

const als = new AsyncLocalStorage<Timings>();

/** On by default except in production; SERVER_TIMING_ENABLED=true|false overrides. */
export function serverTimingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.SERVER_TIMING_ENABLED;
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return env.NODE_ENV !== 'production';
}

/** Time `fn` under `metric` when a request is being timed; otherwise just run it. */
export async function timed<T>(metric: TimingMetric, fn: () => Promise<T>): Promise<T> {
  const t = als.getStore();
  if (!t) return fn();
  const start = process.hrtime.bigint();
  try {
    return await fn();
  } finally {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const cur = t.totals.get(metric) ?? { ms: 0, count: 0 };
    cur.ms += ms;
    cur.count += 1;
    t.totals.set(metric, cur);
  }
}

const ORDER: TimingMetric[] = ['cache', 'rpc'];
const NOUN: Record<TimingMetric, [string, string]> = { cache: ['lookup', 'lookups'], rpc: ['call', 'calls'] };

/** The header value, per the Server-Timing spec: `name;dur=<ms>;desc="<text>"`. */
export function formatServerTiming(totals: Timings['totals'], handlerMs: number): string {
  const parts: string[] = [];
  for (const m of ORDER) {
    const v = totals.get(m);
    if (!v) continue;
    parts.push(`${m};dur=${v.ms.toFixed(1)};desc="${v.count} ${NOUN[m][v.count === 1 ? 0 : 1]}"`);
  }
  parts.push(`handler;dur=${handlerMs.toFixed(1)}`);
  return parts.join(', ');
}

export function createServerTimingMiddleware(enabled = serverTimingEnabled()) {
  return function serverTimingMiddleware(_req: Request, res: Response, next: NextFunction): void {
    if (!enabled) {
      next();
      return;
    }
    const timings: Timings = { totals: new Map() };
    const start = process.hrtime.bigint();
    const writeHead = res.writeHead;
    res.writeHead = function patchedWriteHead(this: Response, ...args: unknown[]) {
      if (!res.headersSent) {
        const handlerMs = Number(process.hrtime.bigint() - start) / 1e6;
        res.setHeader('Server-Timing', formatServerTiming(timings.totals, handlerMs));
      }
      return (writeHead as (...a: unknown[]) => Response).apply(this, args);
    } as typeof res.writeHead;
    als.run(timings, next);
  };
}
