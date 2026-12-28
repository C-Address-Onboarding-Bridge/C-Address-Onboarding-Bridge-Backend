# React (Vite) hooks example

A minimal React UI that drives the published hooks — `useQuote`, `useFund`, and
`useBridgeHealth` — against the repo's mock bridge API. It imports the `sdk` and
`react-hooks` workspaces straight from their TypeScript sources via Vite
aliases, so it always runs the code in this repository.

## Run it

```bash
npm install
npm run dev
```

`npm run dev` starts the mock API server (`examples/mock-server/server.mjs`,
port 3099) and the Vite dev server (port 5173) together, then opens the app at
http://localhost:5173. The dev server proxies `/api` and `/health` to the mock
server, so the browser never hits CORS. Ctrl-C stops both processes.

## What it shows

- a degraded-API maintenance banner driven by `useBridgeHealth` polling,
- a fee quote rendered from `useQuote`, with a refresh button,
- the full funding flow (`prepare` → demo "signing" → `submit` → status polling)
  driven by `useFund`, using the SDK testing fixtures for valid mock addresses.

## CI

The app is linted (`npm run lint`: strict `tsc --noEmit` plus ESLint) and built
(`npm run build`) on every change under `examples/`, `sdk/src/`, or `hooks/src/`
by the `React (Vite) Example` job in `.github/workflows/examples.yml`.

## TanStack Query variant

Apps that already run TanStack Query can drive the same SDK data through the optional adapter subpath `@c-address-bridge/react-hooks/query` instead of the hooks. The cache keys it uses are documented in [`hooks/README.md`](../../hooks/README.md#tanstack-query-adapter), along with a runnable `useQuery`/`useInfiniteQuery` example (#1226).
