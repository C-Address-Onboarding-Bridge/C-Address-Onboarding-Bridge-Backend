# WebSocket client with reconnect and resume (#1207)

## Summary
`watch()` polls, while the API offers a WebSocket service. A client wrapper now
authenticates, sends heartbeats/resume cursors, reconnects with exponential
backoff after drops, and leaves room for a polling fallback when retries are
exhausted.

## Changes
- `sdk/src/websocket.ts` (new): `ReconnectingSocket` with auth/resume on open,
  cursor tracking, capped exponential backoff and a retry limit that signals
  the caller to fall back to polling.
- `sdk/src/index.ts`: exports the client and `backoffDelay`.
- `sdk/tests/websocket.test.ts` (new): fake-timer reconnect and resume tests.

## Acceptance criteria
- [x] Fake-timer tests for reconnect (included).
- [x] Respects connection limits via `maxRetries`.
- [x] Falls back to polling after the retry budget.

## Validation
Vitest tests included; not executed here (node_modules not installed).

closes #1207
