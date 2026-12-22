import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useTransactionStatus } from '../src';
import {
  createMockServer,
  fixtures,
  MOCK_TX_HASH,
} from '@c-address-bridge/sdk/testing';

const BASE_URL = 'http://localhost:3001';
const server = createMockServer();

const CONFIG = {
  baseUrl: BASE_URL,
  retry: { maxRetries: 0 },
  cache: { statusTtlMs: 0, staleWhileRevalidate: false },
};

function statusRequests() {
  return server.requests.filter((r) => r.pathname === `/api/v1/status/${MOCK_TX_HASH}`);
}

describe('useTransactionStatus', () => {
  beforeEach(() => {
    server.reset().install();
  });

  afterEach(() => {
    server.uninstall();
    vi.useRealTimers();
  });

  it('fetches transaction status from the mock server', async () => {
    server.onStatus(MOCK_TX_HASH).reply(200, fixtures.transactionStatus('success'));

    const { result } = renderHook(() => useTransactionStatus(CONFIG, MOCK_TX_HASH));

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.data).toEqual(fixtures.transactionStatus('success'));
    expect(result.current.error).toBeUndefined();
  });

  it('does not fetch when txHash is undefined', () => {
    renderHook(() => useTransactionStatus(CONFIG, undefined));

    expect(server.requests).toHaveLength(0);
  });

  it('polls while pending and stops once the status is terminal', async () => {
    server.onStatus().reply(200, fixtures.transactionStatus('pending'));

    const { result } = renderHook(() =>
      useTransactionStatus(CONFIG, MOCK_TX_HASH, { pollIntervalMs: 10 }),
    );

    await waitFor(() => expect(result.current.data?.status).toBe('pending'));

    // Register a more specific route after the first poll: overrides are
    // LIFO, so the exact-hash success reply wins over the pending prefix one.
    server.onStatus(MOCK_TX_HASH).reply(200, fixtures.transactionStatus('success'));

    await waitFor(() => expect(result.current.data?.status).toBe('success'));
    expect(statusRequests().length).toBeGreaterThanOrEqual(2);

    const settled = statusRequests().length;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(statusRequests()).toHaveLength(settled);
  });

  it('surfaces errors from the bridge client', async () => {
    server.onStatus(MOCK_TX_HASH).replyError(500, 'boom');

    const { result } = renderHook(() => useTransactionStatus(CONFIG, MOCK_TX_HASH));

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBeInstanceOf(Error);
  });

  it('reports timeout errors when the server never responds', async () => {
    vi.useFakeTimers();
    server.onStatus(MOCK_TX_HASH).timeout();

    const { result } = renderHook(() => useTransactionStatus(CONFIG, MOCK_TX_HASH));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_500);
    });

    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.loading).toBe(false);
  });

  it('clears the previous status as soon as txHash changes (#682)', async () => {
    server.onStatus(MOCK_TX_HASH).reply(200, fixtures.transactionStatus('success'));

    const { result, rerender } = renderHook(
      (txHash: string) => useTransactionStatus(CONFIG, txHash),
      { initialProps: MOCK_TX_HASH },
    );

    await waitFor(() => expect(result.current.data?.hash).toBe(MOCK_TX_HASH));

    server.onStatus('pending-hash-forever').timeout();
    rerender('pending-hash-forever');

    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBeUndefined();
  });

  it('keeps polling after a failed request until the status is terminal (#682)', async () => {
    server.onStatus().reply(200, fixtures.transactionStatus('pending'));

    const { result } = renderHook(() =>
      useTransactionStatus(CONFIG, MOCK_TX_HASH, { pollIntervalMs: 10 }),
    );

    await waitFor(() => expect(result.current.data?.status).toBe('pending'));

    server.onStatus(MOCK_TX_HASH).replyError(503, 'blip');
    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));

    server.onStatus(MOCK_TX_HASH).reply(200, fixtures.transactionStatus('success'));

    await waitFor(() => expect(result.current.data?.status).toBe('success'));
    expect(result.current.error).toBeUndefined();
    expect(statusRequests().length).toBeGreaterThanOrEqual(3);
  });
});
