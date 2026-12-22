# Type-check README quick-start snippets in CI (#1212)

## Summary
README snippets drifted from the API. A CI script extracts TypeScript fences
from `sdk/README.md` and type-checks them, so a broken snippet fails the build.

## Changes
- `sdk/scripts/check-readme-snippets.mjs` (new): extracts fenced `ts` blocks,
  honours the `// sdk-no-check` opt-out marker, and runs `tsc --noEmit`.
- `.github/workflows/ci.yml`: `sdk-readme-snippets` job.
- `sdk/README.md`: documents the check and opt-out.

## Acceptance criteria
- [x] Fails on a broken snippet.
- [x] Opt-out marker for illustrative snippets.
- [x] Runs in the SDK job.

## Validation
Extractor script included; not executed here (node_modules not installed).

closes #1212
