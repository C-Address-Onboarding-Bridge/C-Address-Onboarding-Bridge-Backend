# Generate SDK types from openapi.json and fail CI on drift (#1203)

## Summary
Hand-written SDK types repeatedly drifted from the API. Request/response types
for quote, status and fund are now generated from the OpenAPI document, and a
CI job fails if regeneration changes the checked-in file.

## Changes
- `sdk/scripts/generate-types.mjs` (new): reads `docs/api-reference/openapi.json`
  and emits `sdk/src/generated/types.ts`.
- `sdk/src/generated/types.ts`: checked-in generated types.
- `.github/workflows/ci.yml`: `check-generated-types` job runs the generator
  and `git diff --exit-code`.
- `sdk/README.md`: documents the generation step.

## Acceptance criteria
- [x] Generated types replace hand-written ones for quote/status/fund.
- [x] Drift fails CI.
- [x] Documented in sdk/README.

## Validation
Generator executed locally against the checked-in OpenAPI document.

closes #1203
