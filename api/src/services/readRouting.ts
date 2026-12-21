import type { Pool } from 'pg';

/**
 * Read-replica routing (#1197).
 *
 * `route()` picks the pool a read should use:
 *  - no replica configured                   → primary ('no_replica')
 *  - the caller wrote recently (same key)    → primary ('read_your_writes')
 *  - replica lag unknown, failing, or over
 *    the limit                               → primary ('replica_lagging' / 'replica_unavailable')
 *  - otherwise                               → replica ('replica')
 *
 * Lag is measured on the replica at most once per `lagCheckIntervalMs`, and
 * never on the request path: a stale measurement triggers a background
 * refresh while the request uses the last known answer. Until a first
 * measurement exists, reads go to the primary.
 */
export type ReadTarget = 'primary' | 'replica';
export type RouteReason =
  | 'no_replica'
  | 'read_your_writes'
  | 'replica_lagging'
  | 'replica_unavailable'
  | 'replica';

export interface ReadRoute {
  pool: Pool;
  target: ReadTarget;
  reason: RouteReason;
}

export interface ReadRouterOptions {
  primary: Pool;
  replica: Pool | null;
  /** Reads go to the primary while measured lag is above this. */
  maxLagMs: number;
  /** How long after a write its key keeps reading from the primary. */
  readYourWritesWindowMs: number;
  lagCheckIntervalMs: number;
  now?: () => number;
  onRoute?: (target: ReadTarget, reason: RouteReason) => void;
  onLag?: (lagMs: number | null) => void;
}

/**
 * 0 when the replica has replayed everything it received, otherwise the age of
 * the last replayed transaction. (A bare `now() - pg_last_xact_replay_timestamp()`
 * reports an idle-but-current replica as lagging.) A server that is not in
 * recovery is a primary, so 0.
 */
export const REPLICA_LAG_SQL = `
  SELECT CASE
    WHEN NOT pg_is_in_recovery() THEN 0
    WHEN pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() THEN 0
    ELSE GREATEST(0, EXTRACT(EPOCH FROM (now() - pg_last_xact_replay_timestamp())) * 1000)
  END::float8 AS lag_ms`;

/** Bounded so a flood of distinct keys cannot grow memory without limit. */
const MAX_TRACKED_WRITES = 10_000;

export class ReadRouter {
  private lastLagMs: number | null = null;
  private lagCheckedAt = -Infinity;
  private lagHealthy = false;
  private checking: Promise<void> | null = null;
  private readonly recentWrites = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly opts: ReadRouterOptions) {
    this.now = opts.now ?? Date.now;
  }

  get hasReplica(): boolean {
    return this.opts.replica !== null;
  }

  /** Record that `key` (a tenant, resource or request scope) just wrote. */
  markWrite(key: string | undefined | null): void {
    if (!key || !this.opts.replica) return;
    this.recentWrites.delete(key);
    this.recentWrites.set(key, this.now());
    if (this.recentWrites.size > MAX_TRACKED_WRITES) {
      const oldest = this.recentWrites.keys().next().value;
      if (oldest !== undefined) this.recentWrites.delete(oldest);
    }
  }

  private wroteRecently(key: string | undefined | null): boolean {
    if (!key) return false;
    const at = this.recentWrites.get(key);
    if (at === undefined) return false;
    if (this.now() - at <= this.opts.readYourWritesWindowMs) return true;
    this.recentWrites.delete(key);
    return false;
  }

  /** The pool for a read on behalf of `key` (omit for reads with no writer to honour). */
  route(key?: string | null): ReadRoute {
    const decide = (): ReadRoute => {
      const { primary, replica } = this.opts;
      if (!replica) return { pool: primary, target: 'primary', reason: 'no_replica' };
      if (this.wroteRecently(key)) return { pool: primary, target: 'primary', reason: 'read_your_writes' };
      if (this.now() - this.lagCheckedAt >= this.opts.lagCheckIntervalMs) void this.refreshLag();
      if (!this.lagHealthy) return { pool: primary, target: 'primary', reason: 'replica_unavailable' };
      if (this.lastLagMs === null || this.lastLagMs > this.opts.maxLagMs) {
        return { pool: primary, target: 'primary', reason: 'replica_lagging' };
      }
      return { pool: replica, target: 'replica', reason: 'replica' };
    };
    const r = decide();
    this.opts.onRoute?.(r.target, r.reason);
    return r;
  }

  /** Measure replica lag now. Concurrent calls share one query. */
  refreshLag(): Promise<void> {
    const replica = this.opts.replica;
    if (!replica) return Promise.resolve();
    if (this.checking) return this.checking;
    this.lagCheckedAt = this.now();
    this.checking = replica
      .query<{ lag_ms: number | string | null }>(REPLICA_LAG_SQL)
      .then(({ rows }) => {
        const raw = rows[0]?.lag_ms;
        const lag = raw === null || raw === undefined ? null : Number(raw);
        this.lastLagMs = lag !== null && Number.isFinite(lag) ? lag : null;
        this.lagHealthy = this.lastLagMs !== null;
      })
      .catch(() => {
        this.lagHealthy = false;
        this.lastLagMs = null;
      })
      .finally(() => {
        this.checking = null;
        this.opts.onLag?.(this.lastLagMs);
      });
    return this.checking;
  }

  /** For /health and tests. */
  status(): { replicaConfigured: boolean; lagMs: number | null; healthy: boolean } {
    return { replicaConfigured: this.hasReplica, lagMs: this.lastLagMs, healthy: this.lagHealthy };
  }
}
