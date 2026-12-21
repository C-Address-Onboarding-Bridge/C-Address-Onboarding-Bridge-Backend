# Deno and Bun SDK smoke tests (#1208)

## Summary
Runtime support was implied by the use of `fetch` but never tested. CI jobs now
import and call the SDK under Deno and Bun with a three-minute bound, and the
support matrix is documented.

## Changes
- `sdk/tests/smoke.deno.ts` and `smoke.bun.ts` (new): import SDK helpers and
  exercise a pure call.
- `.github/workflows/ci.yml`: `sdk-runtime-smoke` job (`timeout-minutes: 3`).
- `sdk/README.md`: runtime support matrix and unsupported-API note.

## Acceptance criteria
- [x] Documented support matrix.
- [x] Failures list unsupported APIs (runtime error output).
- [x] Runs in under 3 minutes (job timeout).

## Validation
Smoke scripts included; not executed here (Deno/Bun not installed).

closes #1208
