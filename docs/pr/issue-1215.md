# BridgeClient.fromEnv for 12-factor configuration (#1215)

## Summary
Server integrators configured the client by hand. A `fromEnv` constructor now
reads `BRIDGE_API_URL`, `BRIDGE_API_KEY` and optional settings, with clear errors
that never include secret values.

## Changes
- `sdk/src/fromEnv.ts` (new): `configFromEnv` and `ConfigurationError`, with
  secret-free error messages.
- `sdk/tests/fromEnv.test.ts` (new): successful config and missing-value cases.
- `sdk/README.md`: documentation.

## Acceptance criteria
- [x] Missing required values throw a clear error.
- [x] Documented.
- [x] No secrets in error messages (tested).

## Validation
Vitest tests included; not executed here (node_modules not installed).

closes #1215
