import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BridgeClientConfig,
  PaginatedResponse,
  Transaction,
  TransactionFilters,
} from '@c-address-bridge/sdk';
import { useCAddressBridge } from './useCAddressBridge.js';

export interface UseTransactionsOptions {
  /** When false, transactions are not fetched. Defaults to true. */
  enabled?: boolean;
  /** Page size requested from the API. Defaults to the server's page size. */
  pageSize?: number;
  /**
   * When true (the default), `fetchNextPage()` appends to the already loaded
   * transactions instead of replacing them.
   */
  accumulate?: boolean;
}

export interface UseTransactionsResult {
  /** Transactions loaded so far: the latest page, or all pages when accumulating. */
  data: Transaction[] | undefined;
  /** The raw last page response, exposing `nextCursor` / `hasMore`. */
  page: PaginatedResponse<Transaction> | undefined;
  error: Error | undefined;
  loading: boolean;
  /** True when a page has loaded successfully and contains no transactions. */
  isEmpty: boolean;
  /** Loads the next page using the cursor returned by the previous page. */
  fetchNextPage: () => void;
  /** Re-runs the request for the first page. */
  refetch: () => void;
}

/**
 * Lists transactions with filters and cursor pagination, using the SDK's
 * `iterateTransactions()` pagination helper.
 */
export function useTransactions(
  config: BridgeClientConfig,
  filters?: TransactionFilters,
  options: UseTransactionsOptions = {},
): UseTransactionsResult {
  const { enabled = true, pageSize, accumulate = true } = options;
  const client = useCAddressBridge(config);
  const [data, setData] = useState<Transaction[] | undefined>(undefined);
  const [page, setPage] = useState<PaginatedResponse<Transaction> | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [refetchToken, setRefetchToken] = useState(0);

  const filtersKey = filters ? JSON.stringify(filters) : undefined;
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const accumulateRef = useRef(accumulate);
  accumulateRef.current = accumulate;

  // Reset pagination as soon as the filters change so a page fetched under
  // the previous filters is never mixed into the new result set.
  const [dataFiltersKey, setDataFiltersKey] = useState(filtersKey);
  if (dataFiltersKey !== filtersKey) {
    setDataFiltersKey(filtersKey);
    setData(undefined);
    setPage(undefined);
    setError(undefined);
    setCursor(undefined);
  }

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError(undefined);

    // The helper wraps listTransactions({ ...filters, ...paginationParams }),
    // so getPage() applies the filters while we drive the cursor.
    const helper = client.iterateTransactions(filtersRef.current ?? undefined, {
      pageSize,
      signal: controller.signal,
    });

    helper
      .getPage({ cursor, limit: pageSize })
      .then((result) => {
        if (cancelled) return;
        setPage(result);
        setData((previous) =>
          accumulateRef.current && cursor !== undefined && previous ? [...previous, ...result.data] : result.data,
        );
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, filtersKey, enabled, pageSize, cursor, refetchToken]);

  const fetchNextPage = useCallback(() => {
    if (page?.hasMore && page.nextCursor) setCursor(page.nextCursor);
  }, [page]);

  const refetch = useCallback(() => {
    setCursor(undefined);
    setRefetchToken((n) => n + 1);
  }, []);

  const isEmpty = !loading && !error && Array.isArray(data) && data.length === 0;

  return { data, page, error, loading, isEmpty, fetchNextPage, refetch };
}
