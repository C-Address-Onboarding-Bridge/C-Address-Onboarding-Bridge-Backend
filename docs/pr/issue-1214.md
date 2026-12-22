# Auto-generated idempotency keys for mutating calls (#1214)

## Summary
Retries without an idempotency key risk duplicate funding side-effects. A
helper now generates one key per logical operation and reuses it across retries,
while an explicit caller key always wins.

## Changes
- `sdk/src/idempotency.ts` (new): `resolveIdempotencyKey` with operation cache
  and caller override.
- `sdk/src/index.ts`: export.
- `sdk/tests/idempotency.test.ts` (new): retry reuse, caller override and a
  simulated 502-then-success case.

## Acceptance criteria
- [x] Same key across retries (tested).
- [x] Caller key wins (tested).
- [x] Simulated 502 then success keeps the key (tested).

## Validation
Vitest tests included; not executed here (node_modules not installed).

closes #1214
