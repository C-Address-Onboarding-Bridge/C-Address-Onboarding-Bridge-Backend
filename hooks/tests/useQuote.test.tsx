import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useQuote } from '../src';
import { createMockServer, fixtures, MOCK_QUOTE_PARAMS } from '@c-address-bridge/sdk/testing';

// Same fixtures and mock server the SDK's own tests use (#1225), so shape or
// type drift between the hooks and the SDK fails here instead of in production.
const BASE_URL = 'http://localhost:3001';
const server = createMockServer();

const CONFIG = {
  baseUrl: BASE_URL,
  retry: { maxRetries: 0 },
  cache: { quoteTtlMs: 0, staleWhileRevalidate: false },
};

function quoteRequests() {
  return server.requests.filter((r) => r.pathname === '/api/v1/quote');
}

describe('useQuote', () => {
  beforeEach(() => {
    server.reset().install();
  });

  afterEach(() => {
    server.uninstall();
    vi.useRealTimers();
  });

  it('fetches a quote from the mock server and reports loading/data state', async () => {
    server.onQuote().reply(200, fixtures.quote());

    const { result } = renderHook(() => useQuote(CONFIG, MOCK_QUOTE_PARAMS));

    expect(result.current.loading).toBe(true);

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.data).toEqual(fixtures.quote());
    expect(result.current.error).toBeUndefined();
    expect(quoteRequests()[0].searchParams.amount).toBe(MOCK_QUOTE_PARAMS.amount);
    expect(quoteRequests()[0].searchParams.targetAddress).toBe(MOCK_QUOTE_PARAMS.targetAddress);
  });

  it('surfaces errors from the bridge client', async () => {
    server.onQuote().replyError(500, 'boom');

    const { result } = renderHook(() => useQuote(CONFIG, MOCK_QUOTE_PARAMS));

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBeInstanceOf(Error);
  });

  it('reports timeout errors when the server never responds', async () => {
    vi.useFakeTimers();
    server.onQuote().timeout();

    const { result } = renderHook(() => useQuote(CONFIG, MOCK_QUOTE_PARAMS));

    // The SDK aborts requests after 30s; the mock server honours that signal.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_500);
    });

    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.loading).toBe(false);
  });

  it('does not fetch when disabled', () => {
    renderHook(() => useQuote(CONFIG, MOCK_QUOTE_PARAMS, { enabled: false }));

    expect(quoteRequests()).toHaveLength(0);
  });

  it('does not fetch when params are undefined', () => {
    renderHook(() => useQuote(CONFIG, undefined));

    expect(quoteRequests()).toHaveLength(0);
  });

  it('clears the previous quote as soon as params change (#681)', async () => {
    server.onQuote().reply(200, fixtures.quote());

    const { result, rerender } = renderHook(
      (params: typeof MOCK_QUOTE_PARAMS) => useQuote(CONFIG, params),
      { initialProps: MOCK_QUOTE_PARAMS },
    );

    await waitFor(() => expect(result.current.data).toEqual(fixtures.quote()));

    server.onQuote().reply(200, fixtures.quote({ estimatedFee: '200' }));
    rerender({ ...MOCK_QUOTE_PARAMS, amount: '20000' });

    await waitFor(() => expect(result.current.data).toEqual(fixtures.quote({ estimatedFee: '200' })));
    expect(quoteRequests()[1].searchParams.amount).toBe('20000');
  });

  it('refetch() bypasses the SDK quote cache (#681)', async () => {
    server.onQuote().reply(200, fixtures.quote());

    // Fresh-looking cache: only refetch()'s invalidation produces a 2nd request.
    const cachedConfig = { ...CONFIG, cache: { quoteTtlMs: 60_000 } };
    const { result } = renderHook(() => useQuote(cachedConfig, MOCK_QUOTE_PARAMS));

    await waitFor(() => expect(result.current.data).toEqual(fixtures.quote()));
    expect(quoteRequests()).toHaveLength(1);

    server.onQuote().reply(200, fixtures.quote({ estimatedFee: '250' }));
    act(() => result.current.refetch());

    await waitFor(() => expect(result.current.data).toEqual(fixtures.quote({ estimatedFee: '250' })));
    expect(quoteRequests()).toHaveLength(2);
  });
});
