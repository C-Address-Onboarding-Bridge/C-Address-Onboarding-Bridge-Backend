// Read-replica routing (#1197): lag-aware fallback, read-your-writes.
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { ReadRouter, REPLICA_LAG_SQL } from '../services/readRouting';

function fakePool(name: string, lag: () => number | null | Error = () => 0) {
  return {
    name,
    query: vi.fn(async () => {
      const v = lag();
      if (v instanceof Error) throw v;
      return { rows: [{ lag_ms: v === null ? null : String(v) }] };
    }),
  } as unknown as Pool & { name: string; query: ReturnType<typeof vi.fn> };
}

function setup(opts: { replica?: boolean; lag?: () => number | null | Error } = {}) {
  let t = 1_000_000;
  const primary = fakePool('primary');
  const replica = opts.replica === false ? null : fakePool('replica', opts.lag);
  const routes: string[] = [];
  const router = new ReadRouter({
    primary,
    replica,
    maxLagMs: 5000,
    readYourWritesWindowMs: 10_000,
    lagCheckIntervalMs: 2000,
    now: () => t,
    onRoute: (target, reason) => routes.push(`${target}:${reason}`),
  });
  return { router, primary, replica, routes, advance: (ms: number) => (t += ms) };
}

const name = (r: { pool: Pool }) => (r.pool as unknown as { name: string }).name;

describe('ReadRouter', () => {
  it('uses the primary when no replica is configured', () => {
    const { router } = setup({ replica: false });
    expect(router.route('k1')).toMatchObject({ target: 'primary', reason: 'no_replica' });
    router.markWrite('k1'); // no-op without a replica
    expect(router.hasReplica).toBe(false);
  });

  it('uses the primary until the first lag measurement, then the replica', async () => {
    const { router, replica } = setup();
    expect(router.route()).toMatchObject({ target: 'primary', reason: 'replica_unavailable' });
    await router.refreshLag();
    const r = router.route();
    expect(r).toMatchObject({ target: 'replica', reason: 'replica' });
    expect(name(r)).toBe('replica');
    expect(replica!.query).toHaveBeenCalledWith(REPLICA_LAG_SQL);
  });

  it('falls back to the primary while the replica lags, and returns when it catches up', async () => {
    let lag = 12_000;
    const { router, advance } = setup({ lag: () => lag });
    await router.refreshLag();
    expect(router.route()).toMatchObject({ target: 'primary', reason: 'replica_lagging' });
    lag = 300;
    advance(2000);
    await router.refreshLag();
    expect(router.route()).toMatchObject({ target: 'replica' });
  });

  it('falls back to the primary when the replica is down', async () => {
    let fail = false;
    const { router } = setup({ lag: () => (fail ? new Error('ECONNREFUSED') : 0) });
    await router.refreshLag();
    expect(router.route().target).toBe('replica');
    fail = true;
    await router.refreshLag();
    expect(router.route()).toMatchObject({ target: 'primary', reason: 'replica_unavailable' });
    expect(router.status()).toEqual({ replicaConfigured: true, lagMs: null, healthy: false });
  });

  it('treats an unmeasurable lag as unavailable', async () => {
    const { router } = setup({ lag: () => null });
    await router.refreshLag();
    expect(router.route().target).toBe('primary');
  });

  it('read-your-writes: the writer reads from the primary for the window, others do not', async () => {
    const { router, advance } = setup();
    await router.refreshLag();
    router.markWrite('tenant-a');
    expect(router.route('tenant-a')).toMatchObject({ target: 'primary', reason: 'read_your_writes' });
    expect(router.route('tenant-b').target).toBe('replica');
    expect(router.route().target).toBe('replica');
    advance(10_001);
    await router.refreshLag();
    expect(router.route('tenant-a').target).toBe('replica');
  });

  it('re-checks lag in the background once the interval passes, sharing one query', async () => {
    const { router, replica, advance } = setup();
    await router.refreshLag();
    expect(replica!.query).toHaveBeenCalledTimes(1);
    router.route();
    expect(replica!.query).toHaveBeenCalledTimes(1);
    advance(2000);
    router.route();
    router.route();
    expect(replica!.query).toHaveBeenCalledTimes(2);
  });

  it('reports every routing decision', async () => {
    const { router, routes } = setup();
    router.route();
    await router.refreshLag();
    router.markWrite('a');
    router.route('a');
    router.route('b');
    expect(routes).toEqual(['primary:replica_unavailable', 'primary:read_your_writes', 'replica:replica']);
  });
});
