import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useTransactions } from '../src';
import { createMockServer, fixtures } from '@c-address-bridge/sdk/testing';

const BASE_URL = 'http://mock.bridge.test';
const FILTERS = { status: 'pending' as const };

describe('useTransactions', () => {
  const mock = createMockServer();

  beforeEach(() => {
    mock.reset().install();
  });

  afterEach(() => {
    mock.uninstall();
    vi.restoreAllMocks();
  });

  it('reports loading, then the first page of transactions', async () => {
    const { result } = renderHook(() => useTransactions({ baseUrl: BASE_URL }, FILTERS));

    expect(result.current.loading).toBe(true);

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.error).toBeUndefined();
    expect(result.current.data).toHaveLength(2);
    expect(result.current.page?.hasMore).toBe(true);
    expect(result.current.isEmpty).toBe(false);
    // Filters are serialised onto the listing request.
    expect(mock.requests[mock.requests.length - 1].searchParams.status).toBe('pending');
  });

  it('reports an empty state when the page has no transactions', async () => {
    mock
      .onTransactions()
      .reply(200, fixtures.transactionsPage({ data: [], nextCursor: null, hasMore: false }, 0));

    const { result } = renderHook(() => useTransactions({ baseUrl: BASE_URL }, FILTERS));

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.data).toEqual([]);
    expect(result.current.isEmpty).toBe(true);
    expect(result.current.error).toBeUndefined();
  });

  it('surfaces errors from the bridge client', async () => {
    mock.onTransactions().replyError(500, 'boom');

    const { result } = renderHook(() =>
      useTransactions({ baseUrl: BASE_URL, retry: { maxRetries: 0 } }, FILTERS),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.isEmpty).toBe(false);
  });

  it('does not fetch when disabled', () => {
    const { result } = renderHook(() =>
      useTransactions({ baseUrl: BASE_URL }, FILTERS, { enabled: false }),
    );

    expect(result.current.loading).toBe(false);
    expect(mock.requests).toHaveLength(0);
  });

  it('paginates with the cursor returned by the previous page', async () => {
    // Route overrides resolve LIFO, so register the terminal page first and
    // the first page last — the first page override then wins request #1.
    mock
      .onTransactions()
      .reply(200, fixtures.transactionsPage({ nextCursor: null, hasMore: false }, 1))
      .onTransactions()
      .reply(200, fixtures.transactionsPage({ nextCursor: 'cursor-2', hasMore: true }, 2));

    const { result } = renderHook(() =>
      useTransactions({ baseUrl: BASE_URL }, FILTERS, { pageSize: 2 }),
    );

    await waitFor(() => expect(result.current.data).toHaveLength(2));

    result.current.fetchNextPage();

    await waitFor(() => expect(result.current.page?.hasMore).toBe(false));
    expect(result.current.data).toHaveLength(3);
    expect(result.current.page?.nextCursor).toBeNull();

    const listingRequests = mock.requests.filter(
      (r) => r.pathname === '/api/v1/transactions',
    );
    expect(listingRequests).toHaveLength(2);
    expect(listingRequests[0].searchParams.cursor).toBeUndefined();
    expect(listingRequests[1].searchParams.cursor).toBe('cursor-2');
    expect(listingRequests[1].searchParams.limit).toBe('2');
  });

  it('refetch() restarts from the first page', async () => {
    // Route overrides resolve LIFO: terminal page first, first page last.
    mock
      .onTransactions()
      .reply(200, fixtures.transactionsPage({ nextCursor: null, hasMore: false }, 1))
      .onTransactions()
      .reply(200, fixtures.transactionsPage({ nextCursor: 'cursor-2', hasMore: true }, 2));

    const { result } = renderHook(() => useTransactions({ baseUrl: BASE_URL }, FILTERS));

    await waitFor(() => expect(result.current.data).toHaveLength(2));

    result.current.fetchNextPage();
    await waitFor(() => expect(result.current.data).toHaveLength(3));

    result.current.refetch();

    const listing = mock.requests.filter((r) => r.pathname === '/api/v1/transactions');
    await waitFor(() => expect(listing).toHaveLength(3));
    await waitFor(() => expect(result.current.data).toHaveLength(2));
    // refetch() restarts at the first page, not the cursor it had reached.
    expect(listing[2].searchParams.cursor).toBeUndefined();
    expect(result.current.page?.hasMore).toBe(true);
  });
});
