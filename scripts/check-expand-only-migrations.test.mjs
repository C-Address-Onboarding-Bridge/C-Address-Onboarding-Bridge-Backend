// Tests for the migration linter (#1195). Run: node --test scripts/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintMigration, lintDirectory } from './check-expand-only-migrations.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, 'check-expand-only-migrations.mjs');
const wrap = (sql, extra = '') => `${extra}\nexport const m = {\n  async up(client) {\n    await run(\`\n${sql}\n\`, client);\n  },\n  async down(client) {\n    await run('DROP TABLE x; DROP COLUMN y', client);\n  },\n};\n`;
const rules = (sql, extra) => lintMigration('010_t.ts', wrap(sql, extra)).map((v) => v.rule);

test('the deliberately bad fixture fails the CLI with every rule it breaks', () => {
  const res = spawnSync(process.execPath, [cli, path.join(here, '__fixtures__', 'bad-migrations')], { encoding: 'utf8' });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  for (const rule of ['drop-column', 'rename', 'set-not-null', 'not-null-no-default', 'index-not-concurrent']) {
    assert.match(res.stderr, new RegExp(`010_deliberately_bad\\.ts:\\d+ \\[${rule}\\]`), rule);
  }
});

test('the real migrations pass', () => {
  const { files, violations } = lintDirectory(path.join(here, '..', 'api', 'src', 'migrations'));
  assert.ok(files.length > 0);
  assert.deepEqual(violations, []);
});

test('expand statements pass', () => {
  assert.deepEqual(
    rules(`CREATE TABLE IF NOT EXISTS t (id TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS idx_t ON t (id);
      CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_x ON transactions (status);
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS memo TEXT;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'basic';`),
    [],
  );
});

test('each destructive statement is reported with its rule and line', () => {
  const v = lintMigration('010_t.ts', wrap('DROP TABLE webhook_dlq;\nTRUNCATE audit_log_entries;'));
  assert.deepEqual(v.map((x) => x.rule), ['drop-table', 'truncate']);
  assert.equal(v[0].line, 5);
  assert.equal(v[1].line, 6);
  assert.deepEqual(rules('ALTER TABLE t ALTER COLUMN a TYPE BIGINT;'), ['alter-type']);
  assert.deepEqual(rules('ALTER TABLE t RENAME TO t2;'), ['rename']);
});

test('ADD COLUMN NOT NULL needs a default, judged per column', () => {
  assert.deepEqual(rules('ALTER TABLE t ADD COLUMN a TEXT NOT NULL;'), ['not-null-no-default']);
  assert.deepEqual(rules("ALTER TABLE t ADD COLUMN a TEXT NOT NULL DEFAULT '', ADD COLUMN b TEXT NOT NULL;"), ['not-null-no-default']);
  assert.deepEqual(rules("ALTER TABLE t ADD COLUMN a TEXT NOT NULL DEFAULT '', ADD COLUMN b TEXT;"), []);
});

test('a non-concurrent index on an existing table is reported, multi-line too', () => {
  assert.deepEqual(rules('CREATE UNIQUE INDEX idx_a\n  ON transactions (tx_hash);'), ['index-not-concurrent']);
});

test('the escape hatch waives only the named rule, and needs a reason', () => {
  assert.deepEqual(rules('-- migration-lint: allow drop-column: contract step of #42\nALTER TABLE t DROP COLUMN a;'), []);
  assert.deepEqual(
    rules('// migration-lint: allow drop-column: contract step\nALTER TABLE t DROP COLUMN a, ALTER COLUMN b TYPE INT;'),
    ['alter-type'],
  );
  assert.deepEqual(rules('-- migration-lint: allow drop-column\nALTER TABLE t DROP COLUMN a;'), ['allow-without-reason', 'drop-column']);
  // The allow applies to the statement it precedes, not the next one.
  assert.deepEqual(
    rules('-- migration-lint: allow drop-table: retired\nDROP TABLE a;\nDROP TABLE b;'),
    ['drop-table'],
  );
});

test('file-level escape hatches', () => {
  assert.deepEqual(rules('DROP TABLE a; CREATE INDEX i ON t (a);', '// migration-phase: contract'), ['index-not-concurrent']);
  assert.deepEqual(rules('CREATE INDEX i ON t (a);', '// migration-lint: allow-file index-not-concurrent: shipped earlier'), []);
});

test('down() is not checked', () => {
  assert.deepEqual(rules('SELECT 1;'), []);
});
