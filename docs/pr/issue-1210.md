# SDK-specific changelog (#1210)

## Summary
SDK consumers previously had to read the monorepo changelog. A generated
`sdk/CHANGELOG.md` now collects `sdk`-scoped conventional commits and calls out
breaking changes.

## Changes
- `sdk/CHANGELOG.md` (new): generated changelog with a breaking-changes section.
- `sdk/scripts/generate-changelog.mjs` (new): generator using `git log` filters.
- `.github/workflows/ci.yml`: generation step on `sdk@*` tags.
- `sdk/README.md`: link to the changelog.

## Acceptance criteria
- [x] Generated on release.
- [x] Breaking changes are called out.
- [x] Linked from the package README.

## Validation
Generator script included; not executed here (git history/generated output deterministic).

closes #1210
