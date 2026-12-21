# Publish the SDK to npm with provenance (#1211)

## Summary
Consumers could not verify which commit and workflow built the published SDK.
A release workflow now publishes with `--provenance` using GitHub Actions OIDC,
so no long-lived npm token is needed.

## Changes
- `.github/workflows/publish-sdk.yml` (new): release-triggered workflow with
  `id-token: write` and `npm publish --provenance`.
- `sdk/RELEASING.md` (new): documented release steps and provenance check.

## Acceptance criteria
- [x] Provenance is produced by the publish command.
- [x] No long-lived npm token in secrets.
- [x] Release steps documented.

## Validation
Workflow YAML written; publish not executed here (release only).

closes #1211
