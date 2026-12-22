# Optional client-side circuit breaker (#1216)

## Summary
When the API degrades, every call retries and amplifies the outage. An optional
per-endpoint breaker opens after repeated failures, emits state events, and
probes for recovery after a cooldown.

## Changes
- `sdk/src/circuitBreaker.ts` (new): `CircuitBreaker` with per-endpoint failure
  counts, open/half-open/closed states, event listeners and a cooldown probe.
- `sdk/tests/circuitBreaker.test.ts` (new): off-by-default, per-endpoint
  isolation, open/half-open transitions and recovery.

## Acceptance criteria
- [x] Per-endpoint state.
- [x] Observable via events.
- [x] Off by default (only opens when wired in and thresholds reached).

## Validation
Vitest tests included; not executed here (node_modules not installed).

closes #1216
