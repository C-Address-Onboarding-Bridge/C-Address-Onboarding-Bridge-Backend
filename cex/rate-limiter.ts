/**
 * Token-bucket rate limiter for CEX adapters (#1233).
 *
 * Each exchange + credential pair gets an isolated bucket so a burst on one
 * API key cannot consume tokens from another. When Redis is available the
 * bucket state is shared across worker processes; otherwise an in-process
 * fallback is used.
 *
 * Usage
 * -----
 * ```ts
 * const limiter = new ExchangeRateLimiter(redisClient);
 * await limiter.acquire('okx', 'api-key-abc');  // blocks until a token is available
 * await postToExchange(...);
 * ```
 *
 * Rate limits (requests per second) are sourced from the documented exchange
 * API specifications and can be overridden via `ExchangeRateLimiter` options.
 */

/** Documented rate limits (tokens per second) per exchange. */
export const DEFAULT_RATE_LIMITS: Record<string, number> = {
  okx: 6,      // OKX v5: 6 req/s on the asset withdrawal endpoint
  bybit: 10,   // Bybit v5: 10 req/s on asset endpoints
  binance: 10, // Binance SAPI: 10 req/s weight limit approximation
  coinbase: 5, // Coinbase Exchange: 5 req/s
  kraken: 1,   // Kraken private API: 1 req/s (tier 0)
};

export interface RateLimitMetrics {
  exchange: string;
  credentialKey: string;
  throttledCount: number;
  totalWaitMs: number;
}

/** Minimal Redis interface — compatible with `ioredis` and `@upstash/redis`. */
export interface RedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, exSeconds?: number): Promise<unknown>;
}

interface BucketState {
  tokens: number;
  lastRefillAt: number;
}

/**
 * Shared token-bucket rate limiter, optionally backed by Redis for
 * multi-process consistency.
 */
export class ExchangeRateLimiter {
  private readonly limits: Record<string, number>;
  private readonly redis: RedisClient | null;
  private readonly localBuckets = new Map<string, BucketState>();
  private readonly metrics = new Map<string, RateLimitMetrics>();

  constructor(
    redis: RedisClient | null = null,
    limits: Record<string, number> = DEFAULT_RATE_LIMITS,
  ) {
    this.redis = redis;
    this.limits = { ...DEFAULT_RATE_LIMITS, ...limits };
  }

  /**
   * Acquires one token for the given exchange + credential key.
   * Waits until a token is available, then resolves.
   *
   * @param exchange - Exchange identifier (e.g. `"okx"`).
   * @param credentialKey - API key or unique credential identifier.
   */
  async acquire(exchange: string, credentialKey: string): Promise<void> {
    const bucketKey = `rate-limiter:${exchange}:${credentialKey}`;
    const ratePerSecond = this.limits[exchange.toLowerCase()] ?? 1;
    const startWait = Date.now();

    // Spin until we have a token, waiting one token-interval at a time.
    while (true) {
      const state = await this.loadBucket(bucketKey, ratePerSecond);
      const now = Date.now();
      const elapsed = (now - state.lastRefillAt) / 1000;
      const refilled = Math.floor(elapsed * ratePerSecond);
      const tokens = Math.min(state.tokens + refilled, ratePerSecond);

      if (tokens >= 1) {
        await this.saveBucket(bucketKey, { tokens: tokens - 1, lastRefillAt: now }, ratePerSecond);
        const waited = Date.now() - startWait;
        if (waited > 0) this.recordThrottle(exchange, credentialKey, waited);
        return;
      }

      // Wait for the next token to become available.
      const msUntilNextToken = Math.ceil((1 / ratePerSecond) * 1000);
      await sleep(msUntilNextToken);
    }
  }

  /** Returns a snapshot of throttling metrics for all tracked buckets. */
  getMetrics(): RateLimitMetrics[] {
    return [...this.metrics.values()];
  }

  /** Resets in-process metrics (useful between tests). */
  resetMetrics(): void {
    this.metrics.clear();
  }

  private async loadBucket(key: string, ratePerSecond: number): Promise<BucketState> {
    if (this.redis) {
      try {
        const raw = await this.redis.get(key);
        if (raw) return JSON.parse(raw) as BucketState;
      } catch {
        // Fall through to local state on Redis error.
      }
    }
    return this.localBuckets.get(key) ?? { tokens: ratePerSecond, lastRefillAt: Date.now() };
  }

  private async saveBucket(key: string, state: BucketState, ratePerSecond: number): Promise<void> {
    this.localBuckets.set(key, state);
    if (this.redis) {
      try {
        // TTL: 2× the full-refill window so idle buckets expire automatically.
        const ttlSeconds = Math.ceil((ratePerSecond / ratePerSecond) * 2);
        await this.redis.set(key, JSON.stringify(state), ttlSeconds);
      } catch {
        // Redis write failure is non-fatal; local state is authoritative.
      }
    }
  }

  private recordThrottle(exchange: string, credentialKey: string, waitMs: number): void {
    const key = `${exchange}:${credentialKey}`;
    const existing = this.metrics.get(key) ?? { exchange, credentialKey, throttledCount: 0, totalWaitMs: 0 };
    this.metrics.set(key, {
      ...existing,
      throttledCount: existing.throttledCount + 1,
      totalWaitMs: existing.totalWaitMs + waitMs,
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
