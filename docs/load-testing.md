## Generating a realistic dataset (#1202)

`scripts/generate-load-dataset.ts` produces deterministic tenants and
transactions with realistic distributions:

```bash
npx tsx scripts/generate-load-dataset.ts --tenants 100 --transactions 10000 --seed 42 --out load-dataset.json
```

The `--seed` makes runs reproducible; `--tenants` and `--transactions` set the
sizes. The generated JSON is consumed by the k6 load-test documentation, so
performance runs compare like-for-like volumes.
