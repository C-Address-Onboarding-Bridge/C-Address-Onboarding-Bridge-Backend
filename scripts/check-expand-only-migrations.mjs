#!/usr/bin/env node
// check-expand-only-migrations.mjs — migration linter for expand/contract rules
// (#1099, extended in #1195). See docs/expand-contract-migrations.md.
//
// Deploys run `npm run migrate` while the *old* blue/green color is still
// serving traffic, so every migration's `up()` must work with the previous
// release too, and must not lock a busy table for long.
//
// Rules (ids are what an escape hatch names):
//   drop-table         DROP TABLE
//   drop-column        DROP COLUMN
//   rename             RENAME COLUMN / RENAME TO
//   alter-type         ALTER COLUMN … TYPE
//   set-not-null       ALTER COLUMN … SET NOT NULL
//   truncate           TRUNCATE
//   not-null-no-default  ADD COLUMN … NOT NULL without a DEFAULT (fails on any
//                        existing row, and old code cannot insert without it)
//   index-not-concurrent CREATE INDEX without CONCURRENTLY on a table this
//                        migration did not create (blocks writes while it builds)
//
// Escape hatches:
//   - A whole file that is a deliberate contract migration:
//       // migration-phase: contract
//     waives the destructive rules (all but index-not-concurrent).
//   - One statement: a comment just before it, or inside it, naming the rules
//     and a reason:
//       // migration-lint: allow index-not-concurrent: table is empty at this point
//       -- migration-lint: allow drop-column, rename: contract step of #1234
//   - A whole file, for one rule (for migrations that shipped before a rule existed):
//       // migration-lint: allow-file index-not-concurrent: applied before #1195
//     An allow without a reason is itself reported.
//
// `down()` is not checked: rollbacks are expected to drop what `up()` added.
//
// Usage: node scripts/check-expand-only-migrations.mjs [migrations-dir]

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DESTRUCTIVE_RULES = {
  'drop-table': /\bDROP\s+TABLE\b/i,
  'drop-column': /\bDROP\s+COLUMN\b/i,
  rename: /\bRENAME\s+(?:COLUMN\s+|TO\s+|[\w"]+\s+TO\s+)/i,
  'alter-type': /\bALTER\s+COLUMN\s+[\w"]+\s+(?:SET\s+DATA\s+)?TYPE\b/i,
  'set-not-null': /\bSET\s+NOT\s+NULL\b/i,
  truncate: /\bTRUNCATE\b/i,
};

export const RULES = [...Object.keys(DESTRUCTIVE_RULES), 'not-null-no-default', 'index-not-concurrent'];

const ALLOW_RE = /migration-lint:\s*allow\s+([\w\s,-]+?)(?::\s*(.*))?$/i;
const CONTRACT_RE = /\/\/\s*migration-phase:\s*contract\b/;
const ALLOW_FILE_RE = /migration-lint:\s*allow-file\s+([\w\s,-]+?)(?::\s*(.*))?$/gim;

/** The text of `up()` (everything from `async up(` to `async down(`), or the whole file for .sql. */
export function upSection(source, file = 'x.ts') {
  if (file.endsWith('.sql')) return { text: source, offset: 0 };
  const start = source.search(/\basync\s+up\s*\(/);
  if (start === -1) return { text: '', offset: 0 };
  const rest = source.slice(start);
  const end = rest.search(/\basync\s+down\s*\(/);
  return { text: end === -1 ? rest : rest.slice(0, end), offset: start };
}

const isCommentLine = (line) => /^\s*(--|\/\/|\*|\/\*)/.test(line);

/** Split the column list of each ADD COLUMN clause, so `ADD COLUMN a …, ADD COLUMN b …` are judged one by one. */
function addColumnClauses(sql) {
  return sql.split(/\bADD\s+COLUMN\b/i).slice(1).map((c) => c.split(/,\s*(?=ADD\b|ALTER\b|DROP\b)/i)[0]);
}

/**
 * Lint one migration file. Returns a list of `{ file, line, rule, statement }`.
 * Pure: no file system access, so tests can feed it source text.
 */
export function lintMigration(file, source) {
  const contract = CONTRACT_RE.test(source);
  const { text, offset } = upSection(source, file);
  const violations = [];
  const fileAllowed = new Set();
  for (const m of source.matchAll(ALLOW_FILE_RE)) {
    if (!m[2] || !m[2].trim()) {
      violations.push({ file, line: lineOf(source, m.index), rule: 'allow-without-reason', statement: m[0].trim() });
      continue;
    }
    m[1].split(/[\s,]+/).filter(Boolean).forEach((r) => fileAllowed.add(r.toLowerCase()));
  }

  // Tables this migration creates itself: indexing them non-concurrently is fine.
  const created = new Set(
    [...text.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[\w.]+"?)/gi)].map((m) =>
      m[1].replace(/"/g, '').toLowerCase(),
    ),
  );

  // Walk statements: chunks between semicolons, keeping their position.
  let pos = 0;
  for (const chunk of text.split(';')) {
    const chunkStart = offset + pos;
    pos += chunk.length + 1;

    const lines = chunk.split('\n');
    const allowed = new Set();
    for (const line of lines) {
      const m = isCommentLine(line) && !/allow-file/i.test(line) ? line.match(ALLOW_RE) : null;
      if (!m) continue;
      const rules = m[1].split(/[\s,]+/).filter(Boolean);
      if (!m[2] || !m[2].trim()) {
        violations.push({ file, line: lineOf(source, chunkStart), rule: 'allow-without-reason', statement: line.trim() });
        continue;
      }
      rules.forEach((r) => allowed.add(r.toLowerCase()));
    }

    const sql = lines
      .filter((l) => !isCommentLine(l))
      .map((l) => l.replace(/--.*$/, ''))
      .join('\n');
    if (!sql.trim()) continue;
    // Report at the statement's first SQL keyword, skipping any TypeScript before it.
    const kw = /\b(CREATE|ALTER|DROP|TRUNCATE|INSERT|UPDATE|DELETE|SELECT|GRANT|COMMENT)\b/;
    const firstSqlLine = lines.findIndex((l) => !isCommentLine(l) && kw.test(l));
    const at = lineOf(source, chunkStart) + Math.max(0, firstSqlLine);
    const sqlStart = sql.search(kw);
    const statement = sql.slice(Math.max(0, sqlStart)).trim().replace(/\s+/g, ' ').slice(0, 160);
    const report = (rule) => {
      if (!allowed.has(rule) && !fileAllowed.has(rule)) violations.push({ file, line: at, rule, statement });
    };

    for (const [rule, re] of Object.entries(DESTRUCTIVE_RULES)) {
      if (!contract && re.test(sql)) report(rule);
    }
    if (!contract) {
      for (const clause of addColumnClauses(sql)) {
        if (/\bNOT\s+NULL\b/i.test(clause) && !/\bDEFAULT\b/i.test(clause)) report('not-null-no-default');
      }
    }
    const index = sql.match(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(\s+CONCURRENTLY\b)?[\s\S]*?\bON\s+(?:ONLY\s+)?("?[\w.]+"?)/i);
    if (index && !index[1] && !created.has(index[2].replace(/"/g, '').toLowerCase())) {
      report('index-not-concurrent');
    }
  }
  return violations;
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

/** Lint every numbered migration in `dir`. */
export function lintDirectory(dir) {
  const files = readdirSync(dir).filter((f) => /^\d+_.+\.(ts|js|sql)$/.test(f)).sort();
  const violations = files.flatMap((f) => lintMigration(f, readFileSync(path.join(dir, f), 'utf8')));
  return { files, violations };
}

function main() {
  const dir = process.argv[2] ?? 'api/src/migrations';
  const { files, violations } = lintDirectory(dir);
  if (violations.length > 0) {
    console.error('Migration lint failed. These statements break the color still serving traffic during a blue/green deploy, or lock a busy table:');
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.statement}`);
      if (process.env.GITHUB_ACTIONS) console.log(`::error file=${path.join(dir, v.file)},line=${v.line}::${v.rule}: ${v.statement}`);
    }
    console.error('Split destructive changes into a later "contract" migration (`// migration-phase: contract`),');
    console.error('or, if this one is safe, say why: `// migration-lint: allow <rule>: <reason>`. See docs/expand-contract-migrations.md.');
    process.exit(1);
  }
  console.log(`migration lint passed (${files.length} migrations).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
