# Client-side request/response redaction for logs (#1213)

## Summary
The SDK's logger option could leak API keys and signatures via request bodies
and headers. A redaction layer now sanitizes values before every log call, with
safe defaults and a configurable field list.

## Changes
- `sdk/src/redaction.ts` (new): `redactForLog`, `redactingLogger`, default
  sensitive-field list, nested and circular-safe redaction.
- `sdk/src/index.ts`: exports the helpers.
- `sdk/tests/redaction.test.ts` (new): default fields, custom fields, nested
  values and logger integration.
- `sdk/README.md`: documentation.

## Acceptance criteria
- [x] API keys/signatures never logged in tests (asserted).
- [x] Defaults cover Authorization and signing headers.
- [x] Documented and configurable.

## Validation
Vitest tests included; not executed here (node_modules not installed).

closes #1213
