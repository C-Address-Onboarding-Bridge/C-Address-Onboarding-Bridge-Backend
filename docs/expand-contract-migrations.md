# Expand/contract database migrations

Deploys run `npm run migrate -w api` **before** traffic moves to the new
blue/green color. While the new color warms up, the old color is still serving
requests against the migrated schema. So every migration has to work with
**both** the previous and the new release.

## Rules

1. **Expand** (any release): `CREATE TABLE`, `ADD COLUMN` (nullable or with a
   default), new indexes, backfills. The previous release ignores what it does
   not know about.
2. **Contract** (a *later* release, after nothing running still uses the old
   shape): `DROP TABLE`, `DROP COLUMN`, `RENAME`, column type changes,
   `SET NOT NULL`, `TRUNCATE`.

To rename `a` to `b`: add `b` and dual-write in release N, backfill and switch
reads to `b` in release N+1, then drop `a` in a contract migration in release N+2.

## Enforcement

`scripts/check-expand-only-migrations.mjs` is a migration linter. It runs on
every pull request (the *Migration lint* job in CI), in the *Deploy scripts*
workflow, and before `migrate` in every deploy job. It reads each migration's
`up()` statement by statement and fails on:

| Rule | Catches | Why it breaks a blue/green deploy |
| ---- | ------- | --------------------------------- |
| `drop-table` | `DROP TABLE` | The old color still reads the table. |
| `drop-column` | `DROP COLUMN` | The old color still selects or inserts the column. |
| `rename` | `RENAME COLUMN`, `RENAME TO` | The old color uses the old name. |
| `alter-type` | `ALTER COLUMN … TYPE` | Rewrites the table under an exclusive lock; old code may send the old type. |
| `set-not-null` | `ALTER COLUMN … SET NOT NULL` | Old code may still insert `NULL`; the check scans the whole table under lock. |
| `truncate` | `TRUNCATE` | Data loss. |
| `not-null-no-default` | `ADD COLUMN … NOT NULL` without `DEFAULT` | Fails on any existing row, and old code cannot insert. |
| `index-not-concurrent` | `CREATE INDEX` without `CONCURRENTLY` on a table the migration did not create | Blocks every write to the table while the index builds. |

`down()` is not checked, because rollbacks are expected to drop what `up()` added.
An index on a table created in the same migration is fine: nothing writes to it yet.

### Escape hatches

When a statement is safe anyway, say so next to it. The comment goes just
before the statement (or inside it), names the rules it waives, and gives a
reason. An allow without a reason is itself an error.

```ts
// migration-lint: allow index-not-concurrent: lookup table, under 1,000 rows
CREATE INDEX IF NOT EXISTS idx_fee_tiers_name ON fee_tiers (name);
```

```sql
-- migration-lint: allow drop-column, rename: contract step of #1234; nothing reads `memo` since v1.8
```

A deliberate contract migration opts out of the destructive rules for the
whole file. It still has to build indexes concurrently:

```ts
// migration-phase: contract
```

A migration that shipped before a rule existed can waive that one rule for the
whole file, with a reason (005, 007 and 009 do this for `index-not-concurrent`):

```ts
// migration-lint: allow-file index-not-concurrent: shipped before the linter
```

### Indexes on large tables

The runner applies migrations inside one transaction, and Postgres cannot run
`CREATE INDEX CONCURRENTLY` inside a transaction. For a big table, build the
index out of band first (`CREATE INDEX CONCURRENTLY IF NOT EXISTS …` from a
`psql` session), then ship a migration with the same `CREATE INDEX IF NOT EXISTS`
and an allow comment saying so. On databases that already have the index it is a no-op,
and a fresh database builds it instantly.

### Running it locally

```bash
node scripts/check-expand-only-migrations.mjs            # lint api/src/migrations
node --test scripts/check-expand-only-migrations.test.mjs # its tests
```

`scripts/__fixtures__/bad-migrations/010_deliberately_bad.ts` breaks every
rule on purpose, and the tests check that the linter rejects it.

## Rollback

`scripts/deploy-api.sh --rollback` restores the previous image by registry
digest. It does **not** roll the schema back. Expand-only migrations are what
make that safe: the previous image still works against the expanded schema.
