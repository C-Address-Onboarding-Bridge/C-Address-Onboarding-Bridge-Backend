import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useBridgeHealth } from '../src';
import { createMockServer } from '@c-address-bridge/sdk/testing';

const BASE_URL = 'http://localhost:3001';
const server = createMockServer();

const CONFIG = {
  baseUrl: BASE_URL,
  retry: { maxRetries: 0 },
  cache: { healthTtlMs: 0, staleWhileRevalidate: false },
};

function healthRequests() {
  return server.requests.filter((r) => r.pathname === '/health');
}

describe('useBridgeHealth', () => {
  beforeEach(() => {
    server.reset().install();
    vi.useFakeTimers();
  });

  afterEach(() => {
    server.uninstall();
    vi.useRealTimers();
  });

  it('reports the first health check and keeps polling at the configured interval', async () => {
    server.onHealth().reply(200, { status: 'ok' });

    const { result } = renderHook(() => useBridgeHealth(CONFIG, { pollIntervalMs: 5_000 }));

    expect(result.current.loading).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.data).toEqual({ status: 'ok' });
    expect(result.current.healthy).toBe(true);
    expect(result.current.error).toBeUndefined();
    expect(result.current.lastCheckedAt).toBeTypeOf('number');
    expect(healthRequests()).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(healthRequests()).toHaveLength(2);
  });

  it('marks the API as degraded without stopping to poll', async () => {
    server.onHealth().reply(200, { status: 'degraded' });

    const { result } = renderHook(() => useBridgeHealth(CONFIG, { pollIntervalMs: 5_000 }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.data).toEqual({ status: 'degraded' });
    expect(result.current.healthy).toBe(false);
    expect(result.current.error).toBeUndefined();

    server.onHealth().reply(200, { status: 'ok' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(result.current.healthy).toBe(true);
  });

  it('exposes check errors and backs off before retrying', async () => {
    server.onHealth().replyError(503, 'unavailable');

    const { result } = renderHook(() => useBridgeHealth(CONFIG, { pollIntervalMs: 1_000 }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.data).toBeUndefined();
    expect(result.current.healthy).toBe(false);
    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.lastCheckedAt).toBeTypeOf('number');
    expect(healthRequests()).toHaveLength(1);

    // Backoff doubles the interval after one failure: no retry at t=1s.
    server.onHealth().reply(200, { status: 'ok' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(healthRequests()).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(healthRequests()).toHaveLength(2);
    expect(result.current.error).toBeUndefined();
    expect(result.current.healthy).toBe(true);
  });

  it('stops polling when unmounted', async () => {
    server.onHealth().reply(200, { status: 'ok' });

    const { unmount } = renderHook(() => useBridgeHealth(CONFIG, { pollIntervalMs: 1_000 }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const before = healthRequests().length;

    unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(healthRequests()).toHaveLength(before);
  });

  it('does not poll when disabled', async () => {
    renderHook(() => useBridgeHealth(CONFIG, { enabled: false }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(healthRequests()).toHaveLength(0);
  });
});
