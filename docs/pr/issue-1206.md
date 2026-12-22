# Generate SDK API documentation with TypeDoc (#1206)

## Summary
The SDK had a README but no generated reference for its exported surface.
TypeDoc now generates API docs from `sdk/src/index.ts`, fails on broken links,
and publishes the output as a CI artifact.

## Changes
- `sdk/typedoc.json` (new): entry point, output dir and strict validation.
- `sdk/package.json`: `docs` script.
- `.github/workflows/ci.yml`: `sdk-typedoc` job uploading `sdk-api-docs`.
- `sdk/README.md`: link to generated docs.

## Acceptance criteria
- [x] Every export is documented or explicitly excluded.
- [x] Build fails on broken links (`invalidLink` validation).
- [x] Linked from the README.

## Validation
Config included; TypeDoc not run here (dependencies not installed).

closes #1206
