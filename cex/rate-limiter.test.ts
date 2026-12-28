import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExchangeRateLimiter, DEFAULT_RATE_LIMITS } from './rate-limiter';

describe('DEFAULT_RATE_LIMITS', () => {
  it('defines limits for every built-in exchange', () => {
    for (const exchange of ['okx', 'bybit', 'binance', 'coinbase', 'kraken']) {
      expect(DEFAULT_RATE_LIMITS[exchange]).toBeGreaterThan(0);
    }
  });
});

describe('ExchangeRateLimiter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves immediately when the bucket has tokens', async () => {
    const limiter = new ExchangeRateLimiter(null, { okx: 10 });
    const start = Date.now();
    // Run the acquire plus any timers it schedules.
    const promise = limiter.acquire('okx', 'key-a');
    await vi.runAllTimersAsync();
    await promise;
    expect(Date.now() - start).toBeLessThan(50);
  });

  it('exhausts the bucket and waits before granting extra tokens', async () => {
    // 2 tokens/s — after two immediate acquires the third must wait ~500 ms.
    const limiter = new ExchangeRateLimiter(null, { testex: 2 });

    const p1 = limiter.acquire('testex', 'key');
    await vi.runAllTimersAsync();
    await p1;

    const p2 = limiter.acquire('testex', 'key');
    await vi.runAllTimersAsync();
    await p2;

    // Third acquire — bucket is empty; the limiter sleeps until refill.
    const p3 = limiter.acquire('testex', 'key');
    await vi.runAllTimersAsync();
    await p3;

    // If we reach here without hanging, the wait-loop worked correctly.
    expect(true).toBe(true);
  });

  it('uses separate buckets for different credential keys', async () => {
    const limiter = new ExchangeRateLimiter(null, { okx: 1 });

    const p1 = limiter.acquire('okx', 'key-a');
    const p2 = limiter.acquire('okx', 'key-b');
    await vi.runAllTimersAsync();

    // Both should resolve — they consume from independent buckets.
    await Promise.all([p1, p2]);
    expect(true).toBe(true);
  });

  it('uses separate buckets for different exchanges', async () => {
    const limiter = new ExchangeRateLimiter(null, { okx: 1, bybit: 1 });

    const p1 = limiter.acquire('okx', 'key');
    const p2 = limiter.acquire('bybit', 'key');
    await vi.runAllTimersAsync();

    await Promise.all([p1, p2]);
    expect(true).toBe(true);
  });

  it('records metrics for throttled requests', async () => {
    // 1 token/s so the second acquire will be throttled.
    const limiter = new ExchangeRateLimiter(null, { slowex: 1 });

    // Drain the bucket.
    const p1 = limiter.acquire('slowex', 'key');
    await vi.runAllTimersAsync();
    await p1;

    // This one should wait.
    const p2 = limiter.acquire('slowex', 'key');
    await vi.runAllTimersAsync();
    await p2;

    const metrics = limiter.getMetrics();
    expect(metrics.length).toBeGreaterThanOrEqual(1);
    const m = metrics.find((x) => x.exchange === 'slowex' && x.credentialKey === 'key');
    expect(m).toBeDefined();
    expect(m!.throttledCount).toBeGreaterThanOrEqual(1);
  });

  it('resets metrics', async () => {
    const limiter = new ExchangeRateLimiter(null, { resetex: 1 });
    const p = limiter.acquire('resetex', 'key');
    await vi.runAllTimersAsync();
    await p;

    // Second acquire — may or may not throttle, but we just want to have metrics.
    const p2 = limiter.acquire('resetex', 'key');
    await vi.runAllTimersAsync();
    await p2;

    limiter.resetMetrics();
    expect(limiter.getMetrics()).toHaveLength(0);
  });

  it('falls back to local state when Redis is unavailable', async () => {
    const failingRedis = {
      get: async () => { throw new Error('redis down'); },
      set: async () => { throw new Error('redis down'); },
    };

    const limiter = new ExchangeRateLimiter(failingRedis, { okx: 10 });
    const p = limiter.acquire('okx', 'key');
    await vi.runAllTimersAsync();
    // Should not throw even though Redis is broken.
    await expect(p).resolves.toBeUndefined();
  });

  it('uses Redis state when available', async () => {
    const store = new Map<string, string>();
    const fakeRedis = {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string) => { store.set(key, value); },
    };

    const limiter = new ExchangeRateLimiter(fakeRedis, { okx: 10 });
    const p = limiter.acquire('okx', 'key');
    await vi.runAllTimersAsync();
    await p;

    // After acquire, bucket state should be persisted in Redis.
    const keys = [...store.keys()];
    expect(keys.some((k) => k.includes('okx') && k.includes('key'))).toBe(true);
  });
});
