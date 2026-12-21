import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PoolClient } from 'pg';
import type { Migration } from '../runner';

// ---------------------------------------------------------------------------
// Mock ../services/db so MigrationRunner never touches a real database.
// We expose a `mockClient` object whose methods can be swapped per test.
// ---------------------------------------------------------------------------

/** Fluent builder for a mocked PoolClient. */
function makeMockClient(overrides: Partial<Record<string, ReturnType<typeof vi.fn>>> = {}) {
  const query = vi.fn();
  const release = vi.fn();
  return { query, release, ...overrides } as unknown as PoolClient & {
    query: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  };
}

// We need the mock to be set up before importing the module under test.
let mockClient = makeMockClient();

vi.mock('../../services/db', () => ({
  getPool: vi.fn(() => ({
    connect: vi.fn(() => Promise.resolve(mockClient)),
  })),
}));

// Import AFTER the mock is registered.
import { LEGACY_VERSION_RENAMES, MigrationRunner } from '../runner';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Creates a migration whose up/down functions track whether they were called. */
function makeMigration(
  version: string,
  name: string,
): Migration & { upCalled: boolean; downCalled: boolean } {
  const m: Migration & { upCalled: boolean; downCalled: boolean } = {
    version,
    name,
    upCalled: false,
    downCalled: false,
    async up(_client: PoolClient) {
      m.upCalled = true;
    },
    async down(_client: PoolClient) {
      m.downCalled = true;
    },
  };
  return m;
}

/**
 * Wire up a client whose query() responses follow a standard migrate() flow:
 *
 *  1. BEGIN
 *  2. SELECT pg_try_advisory_xact_lock  →  returns `locked`
 *  3. CREATE TABLE IF NOT EXISTS        →  no-op
 *  4. SELECT version FROM schema_migrations  →  returns `appliedVersions`
 *  ... (INSERT for each applied migration)
 *  N. COMMIT / ROLLBACK
 */
function setupMigrateClient(
  client: ReturnType<typeof makeMockClient>,
  {
    locked = true,
    appliedVersions = [] as string[],
    appliedNames = {} as Record<string, string>,
  } = {},
) {
  let callCount = 0;
  client.query.mockImplementation((sql: string) => {
    callCount++;

    if (typeof sql === 'string' && sql.trim().toUpperCase() === 'BEGIN') {
      return Promise.resolve({ rows: [] });
    }
    if (typeof sql === 'string' && sql.includes('pg_try_advisory_xact_lock')) {
      return Promise.resolve({ rows: [{ pg_try_advisory_xact_lock: locked }] });
    }
    if (typeof sql === 'string' && sql.includes('CREATE TABLE IF NOT EXISTS')) {
      return Promise.resolve({ rows: [] });
    }
    if (typeof sql === 'string' && /SELECT version(, name)? FROM schema_migrations/.test(sql)) {
      return Promise.resolve({ rows: appliedVersions.map((v) => ({ version: v, name: appliedNames[v] })) });
    }
    if (
      typeof sql === 'string' &&
      (sql.trim().toUpperCase() === 'COMMIT' || sql.trim().toUpperCase() === 'ROLLBACK')
    ) {
      return Promise.resolve({ rows: [] });
    }
    // INSERT INTO schema_migrations … or anything else
    return Promise.resolve({ rows: [] });
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MigrationRunner', () => {
  beforeEach(() => {
    // Fresh mock client for each test so call history does not bleed across.
    mockClient = makeMockClient();
  });

  // -------------------------------------------------------------------------
  describe('migrate() — no-op when all versions are already applied', () => {
    it('skips every migration and returns empty applied array', async () => {
      const runner = new MigrationRunner();
      const m001 = makeMigration('001', 'create_users');
      const m002 = makeMigration('002', 'add_index');
      runner.register(m001).register(m002);

      // Simulate DB already having both versions applied.
      setupMigrateClient(mockClient, { locked: true, appliedVersions: ['001', '002'] });

      const { applied, skipped } = await runner.migrate();

      expect(applied).toHaveLength(0);
      expect(skipped).toEqual(['001', '002']);
      expect(m001.upCalled).toBe(false);
      expect(m002.upCalled).toBe(false);
    });

    it('commits the transaction even when all migrations are skipped', async () => {
      const runner = new MigrationRunner();
      runner.register(makeMigration('001', 'setup'));

      setupMigrateClient(mockClient, { locked: true, appliedVersions: ['001'] });

      await runner.migrate();

      // COMMIT must appear in the query calls.
      const calls: string[] = mockClient.query.mock.calls.map((c: unknown[]) =>
        String(c[0]).trim().toUpperCase(),
      );
      expect(calls).toContain('COMMIT');
    });
  });

  // -------------------------------------------------------------------------
  describe('migrate() — advisory lock behaviour', () => {
    it('acquires advisory lock and applies pending migration when lock succeeds', async () => {
      const runner = new MigrationRunner();
      const m001 = makeMigration('001', 'create_users');
      runner.register(m001);

      setupMigrateClient(mockClient, { locked: true, appliedVersions: [] });

      const { applied } = await runner.migrate();

      expect(applied).toContain('001');
      expect(m001.upCalled).toBe(true);

      // Verify pg_try_advisory_xact_lock was called with the expected key.
      const advisoryCall = mockClient.query.mock.calls.find((c: unknown[]) =>
        String(c[0]).includes('pg_try_advisory_xact_lock'),
      );
      expect(advisoryCall).toBeDefined();
      expect(advisoryCall![1]).toEqual([7483920]);
    });

    it('throws when advisory lock cannot be acquired', async () => {
      const runner = new MigrationRunner();
      runner.register(makeMigration('001', 'create_users'));

      // pg_try_advisory_xact_lock returns false → another migration is running.
      setupMigrateClient(mockClient, { locked: false, appliedVersions: [] });

      await expect(runner.migrate()).rejects.toThrow(
        'another migration is in progress — please try again later',
      );
    });

    it('rolls back the transaction when lock cannot be acquired', async () => {
      const runner = new MigrationRunner();
      runner.register(makeMigration('001', 'create_users'));

      setupMigrateClient(mockClient, { locked: false });

      await expect(runner.migrate()).rejects.toThrow();

      const calls: string[] = mockClient.query.mock.calls.map((c: unknown[]) =>
        String(c[0]).trim().toUpperCase(),
      );
      expect(calls).toContain('ROLLBACK');
    });

    it('releases the client connection whether the lock succeeds or fails', async () => {
      const runner = new MigrationRunner();
      runner.register(makeMigration('001', 'create_users'));

      setupMigrateClient(mockClient, { locked: false });

      await expect(runner.migrate()).rejects.toThrow();

      expect(mockClient.release).toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  describe('migrate() — error handling', () => {
    it('rolls back and rethrows when migration.up() throws', async () => {
      const runner = new MigrationRunner();
      const failingMigration: Migration = {
        version: '001',
        name: 'will_fail',
        async up(_client: PoolClient) {
          throw new Error('migration failed');
        },
        async down(_client: PoolClient) {},
      };
      runner.register(failingMigration);

      setupMigrateClient(mockClient, { locked: true, appliedVersions: [] });

      await expect(runner.migrate()).rejects.toThrow('migration failed');

      const calls: string[] = mockClient.query.mock.calls.map((c: unknown[]) =>
        String(c[0]).trim().toUpperCase(),
      );
      expect(calls).toContain('ROLLBACK');
    });

    it('throws when DATABASE_URL is not configured (pool returns null)', async () => {
      // Temporarily override getPool to return null.
      const { getPool } = await import('../../services/db');
      (getPool as ReturnType<typeof vi.fn>).mockReturnValueOnce(null);

      const runner = new MigrationRunner();
      runner.register(makeMigration('001', 'create_users'));

      await expect(runner.migrate()).rejects.toThrow('DATABASE_URL is not configured');
    });
  });

  // -------------------------------------------------------------------------
  describe('register()', () => {
    it('sorts migrations by version when registered out of order', () => {
      const runner = new MigrationRunner();
      runner.register(makeMigration('003', 'c')).register(makeMigration('001', 'a')).register(makeMigration('002', 'b'));

      // Access private field via cast for white-box verification.
      const migrations = (runner as unknown as { migrations: Migration[] }).migrations;
      expect(migrations.map((m) => m.version)).toEqual(['001', '002', '003']);
    });
  });
});

// ---------------------------------------------------------------------------
// #1194: unique migration versions
// ---------------------------------------------------------------------------

describe('migration versions are unique (#1194)', () => {
  const dir = path.join(__dirname, '..');
  const files = readdirSync(dir).filter((f) => /^\d+_.+\.ts$/.test(f));
  const prefix = (f: string) => f.split('_')[0]!;

  it('no two migration files share a numeric prefix', () => {
    const seen = new Map<string, string>();
    const dupes: string[] = [];
    for (const f of files) {
      const p = prefix(f);
      if (seen.has(p)) dupes.push(`${p}: ${seen.get(p)} and ${f}`);
      seen.set(p, f);
    }
    expect(dupes).toEqual([]);
  });

  it("each file's declared version matches its file prefix", () => {
    for (const f of files) {
      const src = readFileSync(path.join(dir, f), 'utf8');
      expect(src.match(/version:\s*'(\d+)'/)?.[1], f).toBe(prefix(f));
    }
  });

  it('scripts/migrate.ts registers every migration file', () => {
    const script = readFileSync(path.join(dir, '..', '..', 'scripts', 'migrate.ts'), 'utf8');
    for (const f of files) {
      expect(script, `${f} is not registered`).toContain(`/migrations/${f.replace(/\.ts$/, '')}'`);
    }
  });

  it('register() refuses a second migration with the same version', () => {
    const runner = new MigrationRunner();
    runner.register(makeMigration('005', 'query_optimization_indexes'));
    expect(() => runner.register(makeMigration('005', 'audit_event_types'))).toThrow(/005 is already registered/);
  });

  it('moves legacy rows to their new versions before deciding what to run', async () => {
    mockClient = makeMockClient();
    const runner = new MigrationRunner();
    runner.register(makeMigration('005', 'query_optimization_indexes'));
    setupMigrateClient(mockClient, { appliedVersions: [] });
    await runner.migrate();
    const updates = mockClient.query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE schema_migrations SET version'));
    expect(updates.map(([, params]) => params)).toEqual(LEGACY_VERSION_RENAMES.map((r) => [r.from, r.name, r.to]));
    const selectIdx = mockClient.query.mock.calls.findIndex(([sql]) => /SELECT version, name FROM schema_migrations/.test(String(sql)));
    const lastUpdateIdx = mockClient.query.mock.calls.reduce(
      (last: number, [sql]: unknown[], i: number) => (String(sql).includes('UPDATE schema_migrations SET version') ? i : last),
      -1,
    );
    expect(lastUpdateIdx).toBeLessThan(selectIdx);
  });

  it('refuses to migrate when a version was applied under another name', async () => {
    mockClient = makeMockClient();
    const runner = new MigrationRunner();
    const m = makeMigration('005', 'query_optimization_indexes');
    runner.register(m);
    setupMigrateClient(mockClient, { appliedVersions: ['005'], appliedNames: { '005': 'something_else' } });
    await expect(runner.migrate()).rejects.toThrow(/version 005 applied as "something_else"/);
    expect(m.upCalled).toBe(false);
    expect(mockClient.query.mock.calls.some(([sql]) => String(sql).trim() === 'ROLLBACK')).toBe(true);
  });
});
