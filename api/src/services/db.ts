import { Pool, PoolClient } from 'pg';
import { Counter, Gauge } from 'prom-client';
import { ReadRouter, type ReadRoute } from './readRouting';
import { config } from '../config';
import { logger } from '../logger';
import { register } from './metrics';

let pool: Pool | null = null;
let replicaPool: Pool | null = null;
let readRouter: ReadRouter | null = null;

/**
 * Return the shared Postgres connection pool, or null when the database is not
 * configured (DATABASE_URL is empty / missing). The pool is created on first
 * call and reused thereafter.
 */
export function getPool(): Pool | null {
  if (!config.database.url) return null;
  if (pool) return pool;

  pool = new Pool({
    connectionString: config.database.url,
    min: config.database.poolMin,
    max: config.database.poolMax,
    idleTimeoutMillis: config.database.idleTimeoutMs,
    connectionTimeoutMillis: config.database.connectionTimeoutMs,
    statement_timeout: config.database.statementTimeoutMs,
    ssl: config.database.ssl,
  });

  return pool;
}

/**
 * The read-replica pool (#1197), or null when DATABASE_REPLICA_URL is unset
 * or the primary is not configured.
 */
export function getReplicaPool(): Pool | null {
  if (!config.database.url || !config.database.replicaUrl) return null;
  if (replicaPool) return replicaPool;
  replicaPool = new Pool({
    connectionString: config.database.replicaUrl,
    min: 0,
    max: config.database.replicaPoolMax,
    idleTimeoutMillis: config.database.idleTimeoutMs,
    connectionTimeoutMillis: config.database.connectionTimeoutMs,
    statement_timeout: config.database.statementTimeoutMs,
    ssl: config.database.ssl,
  });
  // An idle replica connection dropping must not crash the process.
  replicaPool.on('error', (err) => logger.warn({ err: err.message }, 'read replica pool error'));
  return replicaPool;
}

function getReadRouter(): ReadRouter | null {
  const primary = getPool();
  if (!primary) return null;
  if (readRouter) return readRouter;
  readRouter = new ReadRouter({
    primary,
    replica: getReplicaPool(),
    maxLagMs: config.database.replicaMaxLagMs,
    readYourWritesWindowMs: config.database.replicaReadYourWritesMs,
    lagCheckIntervalMs: config.database.replicaLagCheckIntervalMs,
    onRoute: (target, reason) => dbReadRoutes.inc({ target, reason }),
    onLag: (lagMs) => {
      if (lagMs === null) dbReplicaLag.set(-1);
      else dbReplicaLag.set(lagMs / 1000);
    },
  });
  return readRouter;
}

/**
 * The pool a read-only query should use (#1197): the replica when one is
 * configured and caught up, the primary otherwise. Pass the key a write was
 * recorded under (normally the tenant's api key id) so a caller reads its own
 * just-created rows. Null when the database is not configured.
 *
 * Only for queries that tolerate replica lag of up to DB_REPLICA_MAX_LAG_MS
 * and never write; anything inside a transaction with writes uses getPool().
 */
export function getReadPool(key?: string | null): ReadRoute | null {
  return getReadRouter()?.route(key) ?? null;
}

/** Record a write by `key`, so its reads stay on the primary for a while. */
export function markWrite(key: string | undefined | null): void {
  getReadRouter()?.markWrite(key);
}

export function getReplicaStatus(): { replicaConfigured: boolean; lagMs: number | null; healthy: boolean } {
  return getReadRouter()?.status() ?? { replicaConfigured: false, lagMs: null, healthy: false };
}

export interface PoolMetrics {
  /** Total connections in the pool (idle + active). */
  total: number;
  /** Idle connections available for checkout. */
  idle: number;
  /** Connections currently checked out and in use. */
  active: number;
  /** Queued requests waiting for a free connection. */
  waiting: number;
}

/**
 * Live snapshot of a PostgreSQL pool, or null when it is not configured.
 * `target` defaults to the primary, as before #1197.
 */
export function getPoolMetrics(target: 'primary' | 'replica' = 'primary'): PoolMetrics | null {
  const p = target === 'primary' ? getPool() : getReplicaPool();
  if (!p) return null;

  const idle = p.idleCount;
  const active = p.totalCount - p.idleCount;
  return {
    total: p.totalCount,
    idle,
    active,
    waiting: p.waitingCount,
  };
}

// ─── Pool metrics ──────────────────────────────────────────────────────────────
// Sampled on every scrape via collect() so values are always current without a
// background timer. No-op while the database is unconfigured.

// Every pool gauge carries a `target` label ('primary' or 'replica'), so the
// two pools can be watched separately (#1197). Queries that sum without the
// label keep their old meaning when no replica is configured.
const POOL_TARGETS = ['primary', 'replica'] as const;

const dbPoolActive = new Gauge({
  name: 'db_pool_connections_active',
  help: 'Active (checked-out) PostgreSQL pool connections',
  labelNames: ['target'],
  registers: [register],
});

const dbPoolIdle = new Gauge({
  name: 'db_pool_connections_idle',
  help: 'Idle PostgreSQL pool connections',
  labelNames: ['target'],
  registers: [register],
});

const dbPoolWaiting = new Gauge({
  name: 'db_pool_waiting_requests',
  help: 'Requests waiting for a free PostgreSQL connection',
  labelNames: ['target'],
  registers: [register],
});

new Gauge({
  name: 'db_pool_connections_total',
  help: 'Total PostgreSQL pool connections (idle + active)',
  labelNames: ['target'],
  registers: [register],
  collect() {
    for (const target of POOL_TARGETS) {
      const m = getPoolMetrics(target);
      if (!m) continue;
      this.set({ target }, m.total);
      dbPoolActive.set({ target }, m.active);
      dbPoolIdle.set({ target }, m.idle);
      dbPoolWaiting.set({ target }, m.waiting);
    }
  },
});

const dbReadRoutes = new Counter({
  name: 'db_read_routes_total',
  help: 'Read queries by the pool they were sent to and why',
  labelNames: ['target', 'reason'],
  registers: [register],
});

const dbReplicaLag = new Gauge({
  name: 'db_replica_lag_seconds',
  help: 'Last measured read-replica lag in seconds (-1 when it could not be measured)',
  registers: [register],
});

export async function dbHealthCheck(): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  const p = getPool();
  if (!p) return { ok: true };

  const start = Date.now();
  let client: PoolClient | undefined;
  try {
    client = await p.connect();
    await client.query('SELECT 1');
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return { ok: false, error: String(err), latencyMs: Date.now() - start };
  } finally {
    client?.release();
  }
}

/** Close the connection pool — called during graceful shutdown. */
export async function closePool(): Promise<void> {
  readRouter = null;
  if (replicaPool) {
    await replicaPool.end();
    replicaPool = null;
  }
  if (pool) {
    await pool.end();
    pool = null;
  }
}
