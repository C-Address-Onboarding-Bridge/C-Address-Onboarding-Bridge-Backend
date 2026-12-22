import { Client, Pool, type PoolConfig } from 'pg';
import type { Migration } from '../../migrations/runner';

/**
 * Real-Postgres test support. Tests that need it are named `*.db.test.ts` and
 * skip unless TEST_DATABASE_URL points at a server where the user may create
 * databases and roles (CI provides one; see the "Database integration" job).
 * Each test file gets its own throwaway database.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? '';
export const hasTestDatabase = TEST_DATABASE_URL !== '';

export function urlFor(database: string, user?: { name: string; password: string }): string {
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${database}`;
  if (user) {
    url.username = user.name;
    url.password = user.password;
  }
  return url.toString();
}

export async function createDatabase(prefix: string): Promise<{ name: string; url: string; drop: () => Promise<void> }> {
  const name = `${prefix}_${process.pid}_${Date.now()}`.toLowerCase();
  const admin = new Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name} ENCODING 'UTF8' TEMPLATE template0`);
  } finally {
    await admin.end();
  }
  return {
    name,
    url: urlFor(name),
    drop: async () => {
      const c = new Client({ connectionString: TEST_DATABASE_URL });
      await c.connect();
      try {
        await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await c.end();
      }
    },
  };
}

/** Apply migrations with their own `up()`, one transaction each, as the runner would. */
export async function applyMigrations(url: string, list?: readonly Migration[]): Promise<void> {
  // Imported lazily: the registry pulls in config, which reads DATABASE_URL at
  // import time, and the upgrade test must set that first.
  const migrations = list ?? (await import('../../migrations/registry')).MIGRATIONS;
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    for (const m of migrations) {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.rls_bypass', 'on', true)`);
      await m.up(client as never);
      await client.query('COMMIT');
    }
  } finally {
    await client.end();
  }
}

export function pool(url: string, extra: PoolConfig = {}): Pool {
  return new Pool({ connectionString: url, max: 2, ...extra });
}
