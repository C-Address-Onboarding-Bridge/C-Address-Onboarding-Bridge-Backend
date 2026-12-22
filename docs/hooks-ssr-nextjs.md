# Server-side rendering with the Next.js App Router

The React hooks package (`@c-address-bridge/react-hooks`) renders on the server without any browser globals. This guide covers the three behaviours that matter for the Next.js App Router (#1224): import-time safety, hydration-safe initial state, and polling that only starts on the client.

The contract is pinned by `hooks/src/tests/ssr.test.tsx`, which runs in a `node` Vitest environment where `window` and `document` do not exist. If a future change touches a browser global at import time, that test fails instead of a user's Next.js build.

## Import-time safety

- No module in `hooks/src` reads `window`, `document` or `localStorage` while it is imported. All browser interaction happens inside effects, which React never runs during server rendering.
- Polling (`useTransactionStatus`, `useBridgeHealth`) is implemented with `setTimeout` inside `useEffect` cleanups and timers, so nothing schedules work while rendering on the server. A server render never leaves a timer behind, because effects do not run there at all.

Consequence for Next.js: import the hooks directly in a server component file or in a client component module; both are safe.

```ts
// app/quote/page.tsx
'use client';

import { useQuote } from '@c-address-bridge/react-hooks';
```

## Hydration-safe initial state

Both `useQuote` and `useTransactionStatus` start from `data: undefined`, `error: undefined`, `loading: false`, and only fetch inside an effect. The server render therefore produces exactly the same first markup as the client's first render, before any effect has run, so React finds no hydration mismatch. The initial HTML shows the empty/loading branch and the data appears after hydration, when the effect fires the first request.

If you want markup that already contains the quote in the initial HTML, fetch the data on the server yourself and pass it down; render the hooks with `enabled: false` until the client takes over:

```tsx
// app/quote/page.tsx (server component)
import { QuotePanel } from './quote-panel';

export default async function Page() {
  // Server-side fetch of the same endpoint the hook calls.
  const initialQuote = await fetchQuoteServerSide(/* params */);
  return <QuotePanel initialQuote={initialQuote} />;
}

// app/quote/quote-panel.tsx
'use client';

import { useState } from 'react';
import { useQuote } from '@c-address-bridge/react-hooks';

export function QuotePanel({ initialQuote }: { initialQuote: Quote }) {
  // Render the server-provided data immediately (hydration matches), then let
  // the hook take over refreshing it in the browser.
  const [takeover, setTakeover] = useState(false);
  const { data } = useQuote(config, params, { enabled: takeover });

  return <p>Fee: {(data ?? initialQuote).estimatedFee} stroops</p>;
}
```

The `useState` initial value is set from props on both the server and the client, so React's hydration pass compares identical trees.

## Polling on the server

Status and health polling is a client concern. Because the timers live in effects, a server component that renders `useTransactionStatus` with `pollIntervalMs` simply renders the initial state and returns; no polling request is ever issued from the server. Keep components that poll marked `'use client'` so Next.js never tries to serialize their state.

## Suspense and the App Router

Next.js streaming works with the opt-in Suspense mode (#1223). Wrap a client component that uses `{ suspense: true }` in `<Suspense>`; the fallback streams first and the content replaces it once the request settles. Errors thrown by Suspense-mode hooks reach an `error.tsx` boundary when it is mounted above the suspending component.
