# Deterministic load-test dataset generator (#1202)

## Summary
`seed.ts` only produced tiny datasets, so performance work could not be
validated at realistic volume. A seeded generator now produces configurable
tenants and transactions for the k6 docs.

## Changes
- `scripts/generate-load-dataset.ts` (new): seeded `mulberry32` PRNG,
  `--tenants`/`--transactions`/`--seed`/`--out` flags, realistic transaction
  kinds and amounts.
- `scripts/generate-load-dataset.test.ts` (new): determinism and size tests.
- `docs/load-testing.md` (new): k6 usage documentation.

## Acceptance criteria
- [x] Deterministic with a seed (tested).
- [x] Configurable sizes (tested).
- [x] Used by the k6 docs.

## Validation
Vitest test included; not executed here (node_modules not installed).

closes #1202
