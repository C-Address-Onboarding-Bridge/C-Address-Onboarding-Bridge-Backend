// @vitest-environment jsdom
// #1226: TanStack Query adapter. These tests assert the option-object shapes
// and cache keys only, so they do not need a QueryClient or network.
import { describe, it, expect } from 'vitest';
import {
  bridgeQueryKeys,
  bridgeHealthQueryOptions,
  quoteQueryOptions,
  transactionStatusQueryOptions,
  transactionsInfiniteQueryOptions,
  flattenTransactionPages,
} from '../query.js';

const config = { baseUrl: 'http://mock' };
const params = {
  sourceAsset: 'XLM',
  amount: '1000000',
  targetAddress: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
};

describe('TanStack Query adapter (#1226)', () => {
  it('namespaces every cache key under the shared root key', () => {
    expect(bridgeQueryKeys.all[0]).toBe('c-address-bridge');
    expect(quoteQueryOptions(config, params).queryKey[0]).toBe('c-address-bridge');
    expect(transactionStatusQueryOptions(config, 'hash').queryKey[1]).toBe('transaction-status');
    expect(bridgeHealthQueryOptions(config).queryKey[1]).toBe('health');
    expect(transactionsInfiniteQueryOptions(config, {}).queryKey[1]).toBe('transactions');
  });

  it('derives distinct keys for distinct params and hashes', () => {
    const other = quoteQueryOptions(config, { ...params, amount: '2' }).queryKey;
    expect(quoteQueryOptions(config, params).queryKey).not.toEqual(other);
    expect(
      transactionStatusQueryOptions(config, 'hash-1').queryKey,
    ).not.toEqual(transactionStatusQueryOptions(config, 'hash-2').queryKey);
  });

  it('disables quote and status queries without required inputs', () => {
    expect(quoteQueryOptions(config, undefined).enabled).toBe(false);
    expect(transactionStatusQueryOptions(config, undefined).enabled).toBe(false);
    expect(quoteQueryOptions(config, params, { enabled: false }).enabled).toBe(false);
    expect(quoteQueryOptions(config, params).enabled).toBe(true);
  });

  it('stops status polling at a terminal status and keeps polling otherwise', () => {
    const options = transactionStatusQueryOptions(config, 'hash', { pollIntervalMs: 3000 });
    const callback = options.refetchInterval as (query: unknown) => number | false;

    expect(callback({ state: { data: { status: 'pending' } } })).toBe(3000);
    expect(callback({ state: { data: { status: 'success' } } })).toBe(false);
  });

  it('maps the cursor of a page to the next infinite-query page param', () => {
    const options = transactionsInfiniteQueryOptions(config, {}, { pageSize: 50 });
    expect(options.getNextPageParam({ data: [], nextCursor: 'cur', hasMore: true })).toBe('cur');
    expect(options.getNextPageParam({ data: [], nextCursor: null, hasMore: false })).toBeUndefined();
  });

  it('flattens infinite-query pages into one transaction list', () => {
    expect(
      flattenTransactionPages({
        pages: [
          { data: [{ id: 'a' }, { id: 'b' }], nextCursor: 'c', hasMore: true },
          { data: [], nextCursor: null, hasMore: false },
        ],
        pageParams: [undefined, 'c'],
      }),
    ).toEqual([{ id: 'a' }, { id: 'b' }]);
  });
});
