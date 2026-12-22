/**
 * TanStack Query adapter (#1226).
 *
 * Optional adapter exposing the same data the React hooks expose, but as
 * TanStack Query `queryOptions` objects so apps that already run
 * `@tanstack/react-query` reuse its cache instead of duplicating one.
 *
 * `@tanstack/react-query` is an **optional peer dependency**: every import
 * from it here is type-only and erased at build time, so the adapter
 * compiles and ships even when the host app does not use TanStack Query.
 * Only importing this subpath (`@c-address-bridge/react-hooks/query`)
 * requires the host app to provide `@tanstack/react-query`.
 */
import { BridgeClient } from '@c-address-bridge/sdk';
import type {
  BridgeClientConfig,
  Quote,
  QuoteParams,
  Transaction,
  TransactionFilters,
  TransactionStatus,
  PaginatedResponse,
} from '@c-address-bridge/sdk';
import type { InfiniteData } from '@tanstack/react-query';

/**
 * Cache key namespace shared by every adapter option object. All keys are
 * documented in `hooks/README.md` (#1226).
 */
export const bridgeQueryKeys = {
  all: ['c-address-bridge'] as const,
  quotes: () => [...bridgeQueryKeys.all, 'quote'] as const,
  quote: (config: BridgeClientConfig, params: QuoteParams | undefined) =>
    [...bridgeQueryKeys.quotes(), stableParams(params), configKey(config)] as const,
  transactionStatuses: () => [...bridgeQueryKeys.all, 'transaction-status'] as const,
  transactionStatus: (config: BridgeClientConfig, txHash: string | undefined) =>
    [...bridgeQueryKeys.transactionStatuses(), txHash ?? null, configKey(config)] as const,
  transactions: () => [...bridgeQueryKeys.all, 'transactions'] as const,
  transactionsList: (config: BridgeClientConfig, filters: TransactionFilters | undefined, pageSize?: number) =>
    [...bridgeQueryKeys.transactions(), stableParams(filters), pageSize ?? null, configKey(config)] as const,
  health: (config: BridgeClientConfig) =>
    [...bridgeQueryKeys.all, 'health', configKey(config)] as const,
};

function configKey(config: BridgeClientConfig): string {
  return JSON.stringify({ baseUrl: config.baseUrl, apiKey: config.apiKey });
}

function stableParams(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.stringify(value);
}

/**
 * Runs one SDK call on a short-lived client. Unlike the hooks (which keep a
 * memoized client for the component's lifetime), each query execution owns
 * its client so background refetches never share request state.
 */
async function withClient<T>(config: BridgeClientConfig, run: (client: BridgeClient) => Promise<T>): Promise<T> {
  const client = new BridgeClient(config);
  try {
    return await run(client);
  } finally {
    client.destroy();
  }
}

/** Query options for `GET /api/v1/quote`, mirroring `useQuote`. */
export function quoteQueryOptions(
  config: BridgeClientConfig,
  params: QuoteParams | undefined,
  options: { enabled?: boolean } = {},
) {
  return {
    queryKey: bridgeQueryKeys.quote(config, params),
    enabled: options.enabled !== false && params !== undefined,
    queryFn: () => withClient(config, (client) => client.getQuote(params!)),
  };
}

/** Query options for `GET /api/v1/status/:hash`, mirroring `useTransactionStatus`. */
export function transactionStatusQueryOptions(
  config: BridgeClientConfig,
  txHash: string | undefined,
  options: { enabled?: boolean; pollIntervalMs?: number } = {},
) {
  return {
    queryKey: bridgeQueryKeys.transactionStatus(config, txHash),
    enabled: options.enabled !== false && txHash !== undefined,
    refetchInterval: (query: { state: { data?: TransactionStatus; error?: unknown } }) => {
      if (!options.pollIntervalMs) return false;
      const data = query.state.data;
      const terminal = data === undefined ? false : ['success', 'failed', 'expired'].includes(data.status);
      return terminal ? false : options.pollIntervalMs;
    },
    queryFn: () => withClient(config, (client) => client.getStatus(txHash!)),
  };
}

/** Query options for `GET /health`, mirroring `useBridgeHealth` polling. */
export function bridgeHealthQueryOptions(
  config: BridgeClientConfig,
  options: { enabled?: boolean; pollIntervalMs?: number } = {},
) {
  return {
    queryKey: bridgeQueryKeys.health(config),
    enabled: options.enabled !== false,
    refetchInterval: options.pollIntervalMs ?? 30_000,
    queryFn: () => withClient(config, (client) => client.health()),
  };
}

/**
 * Infinite query options for `GET /api/v1/transactions`, mirroring
 * `useTransactions` cursor pagination. Pages accumulate via
 * `useInfiniteQuery`'s `getNextPageParam`.
 */
export function transactionsInfiniteQueryOptions(
  config: BridgeClientConfig,
  filters: TransactionFilters | undefined,
  options: { enabled?: boolean; pageSize?: number } = {},
) {
  return {
    queryKey: bridgeQueryKeys.transactionsList(config, filters, options.pageSize),
    enabled: options.enabled !== false,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage: PaginatedResponse<Transaction>) =>
      lastPage.hasMore === false || !lastPage.nextCursor ? undefined : lastPage.nextCursor,
    queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
      withClient(config, (client) =>
        client.listTransactions({ ...filters, cursor: pageParam, limit: options.pageSize }),
      ),
  };
}

/** Flattens a `useInfiniteQuery` data object into a single transaction list. */
export function flattenTransactionPages(
  data: InfiniteData<PaginatedResponse<Transaction>> | undefined,
): Transaction[] {
  return (data?.pages ?? []).flatMap((page) => page.data);
}
