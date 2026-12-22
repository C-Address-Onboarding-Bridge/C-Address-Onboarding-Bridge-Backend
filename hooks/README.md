# @c-address-bridge/react-hooks

React hooks for the C-Address Onboarding Bridge SDK.

## Installation

```bash
npm install @c-address-bridge/react-hooks @c-address-bridge/sdk react
```

## `useCAddressBridge`

Creates and memoizes a `BridgeClient` for use inside a React component. The client is destroyed when the component unmounts or when the config changes, so its telemetry timers do not outlive the component.

```tsx
import { useCAddressBridge } from '@c-address-bridge/react-hooks';

function MyComponent() {
  const client = useCAddressBridge({
    baseUrl: 'https://api.bridge.example.com',
    apiKey: 'my-api-key',
  });

  // client is stable across renders unless config changes
  // ...
}
```

## `useQuote`

Fetches a fee quote for the given parameters and keeps `data`, `error`, and `loading` in sync as parameters change. The previous quote is cleared immediately when parameters change so a stale fee is never displayed.

```tsx
import { useQuote } from '@c-address-bridge/react-hooks';

const config = { baseUrl: 'https://api.bridge.example.com', apiKey: 'my-key' };

function QuoteDisplay() {
  const { data, error, loading, refetch } = useQuote(config, {
    sourceAsset: 'XLM',
    amount: '10000000',
    targetAddress: 'C...',
  });

  if (loading) return <p>Loading quote...</p>;
  if (error)   return <p>Error: {error.message}</p>;
  if (!data)   return null;

  return (
    <div>
      <p>Fee: {data.estimatedFee} stroops ({data.feeBps} bps)</p>
      <p>You receive: {data.expectedReceive} stroops</p>
      <button onClick={refetch}>Refresh</button>
    </div>
  );
}
```

| Return field | Type | Description |
|---|---|---|
| `data` | `Quote \| undefined` | Current quote; `undefined` while loading or if params changed |
| `error` | `Error \| undefined` | Last fetch error |
| `loading` | `boolean` | `true` while a request is in-flight |
| `refetch` | `() => void` | Re-runs the request, bypassing the SDK's quote cache |

Options:

| Option | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Set to `false` to suppress fetching |
| `suspense` | `boolean` | `false` | Throw the in-flight promise (suspending the component) and throw errors so they reach error boundaries |

## `useTransactionStatus`

Fetches the status of a submitted transaction by hash. Optionally polls until the transaction reaches a terminal state (`success` or `failed`). Failed requests during polling use exponential backoff (capped at 30 s).

```tsx
import { useTransactionStatus } from '@c-address-bridge/react-hooks';

const config = { baseUrl: 'https://api.bridge.example.com', apiKey: 'my-key' };

function StatusBadge({ txHash }: { txHash: string }) {
  const { data, error, loading } = useTransactionStatus(config, txHash, {
    pollIntervalMs: 3_000, // poll every 3 s until success or failed
  });

  if (loading && !data) return <span>Checking...</span>;
  if (error)            return <span>Error: {error.message}</span>;
  if (!data)            return null;

  return <span>Status: {data.status}</span>;
}
```

| Return field | Type | Description |
|---|---|---|
| `data` | `TransactionStatus \| undefined` | Latest status |
| `error` | `Error \| undefined` | Last fetch error |
| `loading` | `boolean` | `true` while a request is in-flight |

Options:

| Option | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Set to `false` to suppress fetching |
| `pollIntervalMs` | `number` | — | When set, polls at this interval until a terminal status is reached |
| `suspense` | `boolean` | `false` | Throw the in-flight promise (suspending the component) and throw errors so they reach error boundaries |

## `useTransactions`

Lists transaction history with filters and cursor pagination, built on the SDK's `iterateTransactions()` pagination helper. Supports loading, error and empty states, page accumulation, `fetchNextPage()` and `refetch()`.

```tsx
import { useTransactions } from '@c-address-bridge/react-hooks';

const config = { baseUrl: 'https://api.bridge.example.com', apiKey: 'my-key' };

function History() {
  const { data, error, loading, isEmpty, fetchNextPage, refetch } = useTransactions(
    config,
    { status: 'pending', fromDate: '2024-01-01' },
    { pageSize: 50 },
  );

  if (loading && !data) return <p>Loading transactions...</p>;
  if (error)           return <p>Error: {error.message} <button onClick={refetch}>Retry</button></p>;
  if (isEmpty)         return <p>No transactions yet.</p>;

  return (
    <ul>
      {data?.map((tx) => (
        <li key={tx.id}>{tx.hash} — {tx.status}</li>
      ))}
    </ul>
  );
}
```

| Return field | Type | Description |
|---|---|---|
| `data` | `Transaction[] \| undefined` | Transactions loaded so far; pages are appended by `fetchNextPage()` |
| `page` | `PaginatedResponse<Transaction> \| undefined` | Raw last page, exposing `nextCursor` / `hasMore` |
| `error` | `Error \| undefined` | Last fetch error |
| `loading` | `boolean` | `true` while a page request is in-flight |
| `isEmpty` | `boolean` | `true` when a page loaded successfully with zero transactions |
| `fetchNextPage()` | `() => void` | Requests the next page using the cursor returned by the last page |
| `refetch()` | `() => void` | Restarts from the first page |

Options:

| Option | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Set to `false` to suppress fetching |
| `pageSize` | `number` | — | Page size sent as the `limit` query parameter |
| `accumulate` | `boolean` | `true` | Append pages on `fetchNextPage()` instead of replacing them |

Filters (`TransactionFilters`): `status`, `fromDate`, `toDate`, `minAmount`, `maxAmount`. Changing the filters resets pagination and clears loaded pages immediately.

## `useFund`

Drives the full funding flow: **prepare → sign in wallet → submit → poll status**. Manages step state, idempotency keys, and error handling.

```tsx
import { useFund } from '@c-address-bridge/react-hooks';

const config = { baseUrl: 'https://api.bridge.example.com', apiKey: 'my-key' };

function FundButton() {
  const fund = useFund(config, { pollIntervalMs: 3_000 });

  const handleFund = async () => {
    // Step 1: prepare the unsigned transaction
    const prepared = await fund.prepare({
      sourceAddress: 'G...',
      targetAddress: 'C...',
      tokenAddress: 'CC...',
      amount: '10000000',
    });

    // Step 2: sign prepared.unsignedXdr with the user's wallet
    // e.g. with Freighter: const { signedTxXdr } = await signTransaction(prepared.unsignedXdr, { ... });
    const signedXdr = prepared.unsignedXdr; // replace with real signing

    // Step 3: submit
    await fund.submit(signedXdr);
  };

  if (fund.error)  return <p>Error: {fund.error.message} <button onClick={fund.reset}>Retry</button></p>;
  if (fund.status) return <p>Transaction {fund.result?.hash}: {fund.status.status}</p>;

  return (
    <button onClick={handleFund} disabled={fund.step !== 'idle'}>
      {fund.step === 'idle'       && 'Fund'}
      {fund.step === 'preparing'  && 'Preparing...'}
      {fund.step === 'prepared'   && 'Sign in wallet...'}
      {fund.step === 'submitting' && 'Submitting...'}
      {fund.step === 'submitted'  && 'Submitted!'}
    </button>
  );
}
```

| Return field | Type | Description |
|---|---|---|
| `step` | `FundStep` | Current flow step: `'idle' \| 'preparing' \| 'prepared' \| 'submitting' \| 'submitted' \| 'error'` |
| `prepared` | `FundingPrepareResult \| undefined` | Result of `prepare()` — contains `unsignedXdr` to sign |
| `result` | `FundingResult \| undefined` | Result of `submit()` — contains `hash` |
| `status` | `TransactionStatus \| undefined` | Live polled status of the submitted transaction |
| `error` | `Error \| undefined` | Error from any step |
| `idempotencyKey` | `string \| undefined` | Stable key for the current attempt; reused on retry |
| `prepare(params)` | `(FundParams) => Promise<FundingPrepareResult>` | Starts a new attempt and prepares the transaction |
| `submit(signedXdr)` | `(string) => Promise<FundingResult>` | Submits the signed XDR and starts polling |
| `reset()` | `() => void` | Clears all state and returns to `idle` |

Options:

| Option | Type | Default | Description |
|---|---|---|---|
| `pollIntervalMs` | `number` | `3000` | How often to poll the submitted transaction's status |

## `useBridgeHealth`

Polls the API's `GET /health` endpoint so a UI can show a maintenance banner while the API is degraded. Polling continues after failures, with an exponentially backed-off interval (capped at 60 s), and stops when the component unmounts.

```tsx
import { useBridgeHealth } from '@c-address-bridge/react-hooks';

const config = { baseUrl: 'https://api.bridge.example.com', apiKey: 'my-key' };

function MaintenanceBanner() {
  const { healthy, data, lastCheckedAt, error } = useBridgeHealth(config, {
    pollIntervalMs: 5_000,
  });

  if (healthy === undefined) return null;
  if (healthy) return null;

  return (
    <p role="alert">
      Bridge API is degraded ({error ? error.message : `status: ${data?.status}`});
      last checked {new Date(lastCheckedAt!).toLocaleTimeString()}.
    </p>
  );
}
```

| Return field | Type | Description |
|---|---|---|
| `data` | `{ status: string } \| undefined` | Body of the last successful health check |
| `healthy` | `boolean \| undefined` | `true` on `status: 'ok'`, `false` when degraded or unreachable, `undefined` before the first check |
| `error` | `Error \| undefined` | Last failed check |
| `loading` | `boolean` | `true` while a check is in-flight |
| `lastCheckedAt` | `number \| undefined` | `Date.now()` of the last completed check, success or failure |

Options:

| Option | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Set to `false` to suppress polling |
| `pollIntervalMs` | `number` | `30000` | Polling interval; doubled after each failure, capped at 60 s |

## Suspense support

`useQuote` and `useTransactionStatus` accept an opt-in `suspense` option (#1223). When it is `true`:

- the hook throws the in-flight request promise while the first fetch is pending, so the component suspends and the nearest `<Suspense>` boundary shows its fallback;
- a failed request is thrown instead of returned in `error`, so it reaches the nearest error boundary.

The option defaults to `false`, so the documented `data` / `error` / `loading` contract and every existing consumer are unchanged.

```tsx
import { Suspense } from 'react';
import { useQuote } from '@c-address-bridge/react-hooks';

function Quote() {
  // Suspense mode: no loading branch needed, errors go to the error boundary.
  const { data } = useQuote(config, params, { suspense: true });
  return <p>Fee: {data?.estimatedFee} stroops</p>;
}

<Suspense fallback={<p>Loading quote…</p>}>
  <Quote />
</Suspense>;
```

Tests live in [`src/tests/useSuspense.test.tsx`](src/tests/useSuspense.test.tsx) and run under React's test renderer, which is also how the SSR tests render.

## TanStack Query adapter

Apps that already use [TanStack Query](https://tanstack.com/query) can reuse its cache instead of duplicating one (#1226). The adapter is a separate subpath, `@c-address-bridge/react-hooks/query`, and `@tanstack/react-query` is an **optional peer dependency**: installing the hooks package without it works exactly as before, and only importing the subpath pulls the adapter in.

```tsx
import { useQuery, useInfiniteQuery } from '@tanstack/react-query';
import {
  quoteQueryOptions,
  transactionStatusQueryOptions,
  flattenTransactionPages,
} from '@c-address-bridge/react-hooks/query';

const config = { baseUrl: 'https://api.bridge.example.com', apiKey: 'my-key' };
const params = { sourceAsset: 'XLM', amount: '10000000', targetAddress: 'C...' };

function Quote() {
  // Same data as useQuote(), but served from the app's QueryClient cache.
  const { data } = useQuery(quoteQueryOptions(config, params));
  return <p>Fee: {data?.estimatedFee} stroops</p>;
}

function History() {
  const { data, fetchNextPage } = useInfiniteQuery(
    transactionsInfiniteQueryOptions(config, { status: 'pending' }, { pageSize: 50 }),
  );
  const transactions = flattenTransactionPages(data);
  return <ul>{transactions.map((tx) => <li key={tx.id}>{tx.hash}</li>)}</ul>;
}
```

Available option builders, each mirroring a hook from this package:

| Builder | Mirrors | Notes |
|---|---|---|
| `quoteQueryOptions(config, params, opts)` | `useQuote` | `enabled: false` without params or when disabled |
| `transactionStatusQueryOptions(config, txHash, opts)` | `useTransactionStatus` | `pollIntervalMs` maps to `refetchInterval`, stopping at `success` / `failed` / `expired` |
| `bridgeHealthQueryOptions(config, opts)` | `useBridgeHealth` | Polls `GET /health` at `pollIntervalMs` (default 30 s) |
| `transactionsInfiniteQueryOptions(config, filters, opts)` | `useTransactions` | Cursor pagination via `getNextPageParam`; flatten pages with `flattenTransactionPages` |

### Cache keys

Every key the adapter produces is derived from `bridgeQueryKeys` and namespaced under the shared root `['c-address-bridge']`, so invalidation is predictable:

| Query | Cache key shape | Invalidates |
|---|---|---|
| Quote | `['c-address-bridge', 'quote', <JSON params>, <JSON config>]` | One quote |
| Transaction status | `['c-address-bridge', 'transaction-status', <txHash>, <JSON config>]` | One transaction's status |
| Transactions list | `['c-address-bridge', 'transactions', <JSON filters>, <pageSize>, <JSON config>]` | One filtered list |
| Bridge health | `['c-address-bridge', 'health', <JSON config>]` | The health banner |

Because the JSON-serialized config is part of every key, two different API endpoints or keys never share cached entries, and `queryClient.invalidateQueries({ queryKey: bridgeQueryKeys.all })` drops the whole namespace. Invalidation helpers for partial keys: `bridgeQueryKeys.quotes()`, `bridgeQueryKeys.transactionStatuses()`, `bridgeQueryKeys.transactions()`.

The adapter's cache-key and option-object contract is pinned by [`src/tests/queryAdapter.test.ts`](src/tests/queryAdapter.test.ts).

## Server-side rendering with Next.js

The package is SSR-safe for the Next.js App Router: no module touches `window` or `document` at import time, hooks render hydration-safe initial state (`data: undefined`, `loading: false`) on the server, and polling only starts in the browser. The pinned test is [`src/tests/ssr.test.tsx`](src/tests/ssr.test.tsx), which runs in a `node` Vitest environment with all browser globals absent.

See the short guide: [Server-side rendering with the Next.js App Router](../docs/hooks-ssr-nextjs.md).

## Dual ESM/CJS builds

The package is published as both ESM (`dist/esm/index.js`, `type: module`) and CommonJS (`dist/index.js`), and its `exports` map gives each condition its own `types` entry. `npm run check:exports` smoke-tests both import styles (plus the `.d.ts` files each condition points at) against the built output, and CI runs it on every pull request.

## Runnable example

A minimal React + Vite app that exercises `useQuote`, `useFund`, and `useBridgeHealth` against the repo's mock API server lives in [`examples/react-vite`](../examples/react-vite). Start it with one command:

```bash
cd examples/react-vite
npm install
npm run dev   # starts the mock server and the Vite dev server together
```
