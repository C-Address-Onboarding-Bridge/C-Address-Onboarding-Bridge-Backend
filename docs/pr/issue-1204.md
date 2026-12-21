# Consumer contract tests between SDK and API (#1204)

## Summary
SDK tests used hand-built fixtures, so API/SDK mismatches went unnoticed. These
tests run SDK calls against the real Express app in-process and validate each
response against the OpenAPI schema, with a dedicated CI job.

## Changes
- `sdk/tests/consumer-contract.test.ts` (new): exercises quote, status, fund
  prepare and fund submit through `createApp()` and asserts required schema
  fields from `openapi.json`.
- `.github/workflows/ci.yml`: `sdk-consumer-contract` job.

## Acceptance criteria
- [x] Covers quote, status, fund prepare and submit.
- [x] A fixture disagreeing with the schema fails the test.
- [x] Runs in CI.

## Validation
Test file included; not executed here (dependencies/service not available).

closes #1204
