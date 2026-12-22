/**
 * Transactional outbox under faults (#1187), on real Postgres.
 * Skipped unless TEST_DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, Pool } from 'pg';
import { OutboxRelay, enqueueOutboxEvent, pruneOutbox, withOutboxTransaction, type OutboxEvent } from '../../outbox/outbox';
import { migration015 } from '../../migrations/015_event_outbox';

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DB = `outbox_${process.pid}_${Date.now()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!ADMIN_URL)('transactional outbox (real Postgres, fault injection)', () => {
  let pool: Pool;
  let url: string;

  /** A state change plus its event, in one transaction: what producers do. */
  async function produce(client: Pick<Client, 'query'>, n: number) {
    await client.query('INSERT INTO orders (id, status) VALUES ($1, $2)', [n, 'submitted']);
    await enqueueOutboxEvent(client, { apiKeyId: 'tenant-a', eventType: 'funding.submitted', payload: { order: n } });
  }
  const count = async (sql: string) => Number((await pool.query(sql)).rows[0].n);

  beforeAll(async () => {
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB} ENCODING 'UTF8' TEMPLATE template0`);
    await admin.end();
    const u = new URL(ADMIN_URL!);
    u.pathname = `/${DB}`;
    url = u.toString();
    pool = new Pool({ connectionString: url, max: 20 });
    await pool.query('CREATE TABLE orders (id INT PRIMARY KEY, status TEXT NOT NULL)');
    const c = await pool.connect();
    try {
      await migration015.up(c);
    } finally {
      c.release();
    }
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE orders, event_outbox RESTART IDENTITY');
  });

  it('a producer killed mid-transaction leaves neither the change nor the event', async () => {
    const producer = new Client({ connectionString: url });
    await producer.connect();
    producer.on('error', () => undefined);
    const pid = (await producer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await producer.query('BEGIN');
    await produce(producer, 1);
    // The process dies before COMMIT: its backend goes away.
    await pool.query('SELECT pg_terminate_backend($1)', [pid]);
    await producer.end().catch(() => undefined);

    await withOutboxTransaction(pool, (c) => produce(c, 2));
    expect(await count('SELECT count(*) n FROM orders')).toBe(1);
    expect((await pool.query('SELECT payload FROM event_outbox')).rows).toEqual([{ payload: { order: 2 } }]);
  });

  it('a failed producer transaction rolls its event back too', async () => {
    await expect(
      withOutboxTransaction(pool, async (c) => {
        await produce(c, 1);
        throw new Error('boom after write');
      }),
    ).rejects.toThrow('boom');
    expect(await count('SELECT count(*) n FROM event_outbox')).toBe(0);
  });

  it('a relay that dies mid-batch loses nothing: its unacked events are re-claimed after the lease', async () => {
    for (let i = 1; i <= 10; i++) await withOutboxTransaction(pool, (c) => produce(c, i));

    const delivered: number[] = [];
    // Relay A delivers and acks 1-3, then freezes on 4 forever (like SIGKILL / a hung process).
    const relayA = new OutboxRelay(
      pool,
      async (e) => {
        const n = (e.payload as { order: number }).order;
        if (n === 4) await new Promise(() => undefined);
        delivered.push(n);
      },
      { workerId: 'A', batchSize: 10, leaseMs: 300 },
    );
    void relayA.runOnce();
    await sleep(100);
    expect(delivered).toEqual([1, 2, 3]);
    expect(await count(`SELECT count(*) n FROM event_outbox WHERE locked_by = 'A'`)).toBe(7);

    // Relay B cannot take the leased events yet ...
    const relayB = new OutboxRelay(pool, async (e) => void delivered.push((e.payload as { order: number }).order), {
      workerId: 'B',
      batchSize: 10,
      leaseMs: 5_000,
    });
    expect(await relayB.runOnce()).toBe(0);
    // ... but it takes them once A's lease expires.
    await sleep(350);
    expect(await relayB.runOnce()).toBe(7);

    expect(delivered.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await count('SELECT count(*) n FROM event_outbox WHERE delivered_at IS NULL')).toBe(0);
    // Event 4 was claimed twice (A then B): at-least-once, visible in attempts.
    expect((await pool.query(`SELECT attempts FROM event_outbox WHERE payload->>'order' = '4'`)).rows[0].attempts).toBe(2);
  });

  it('a relay whose lease was taken over cannot ack over the new owner', async () => {
    await withOutboxTransaction(pool, (c) => produce(c, 1));
    let release!: () => void;
    const slow = new OutboxRelay(pool, () => new Promise<void>((r) => (release = r)), { workerId: 'slow', leaseMs: 100 });
    const slowRun = slow.runOnce();
    await sleep(150);
    let fastSaw: OutboxEvent | undefined;
    const fast = new OutboxRelay(pool, async (e) => void (fastSaw = e), { workerId: 'fast', leaseMs: 5_000 });
    const claimed = await fast.claim();
    expect(claimed).toHaveLength(1);
    release();
    expect(await slowRun).toBe(0); // its ack is refused
    expect((await pool.query('SELECT locked_by, delivered_at FROM event_outbox')).rows[0]).toEqual({ locked_by: 'fast', delivered_at: null });
    expect(fastSaw).toBeUndefined();
  });

  it('is horizontally safe: concurrent relays deliver every event exactly once when nothing crashes', async () => {
    const values = Array.from({ length: 300 }, (_, i) => `('tenant-a', 'funding.submitted', '{"order": ${i + 1}}'::jsonb)`);
    await pool.query(`INSERT INTO event_outbox (api_key_id, event_type, payload) VALUES ${values.join(',')}`);
    const seen = new Map<number, string[]>();
    const relays = ['r1', 'r2', 'r3', 'r4'].map(
      (id) =>
        new OutboxRelay(
          pool,
          async (e) => {
            const n = (e.payload as { order: number }).order;
            seen.set(n, [...(seen.get(n) ?? []), id]);
            await sleep(Math.random() * 2);
          },
          { workerId: id, batchSize: 7 },
        ),
    );
    const drain = async (r: OutboxRelay) => {
      while ((await r.runOnce()) > 0);
    };
    await Promise.all(relays.map(drain));
    expect(seen.size).toBe(300);
    expect([...seen.values()].every((ids) => ids.length === 1)).toBe(true);
    expect(new Set([...seen.values()].flat()).size).toBeGreaterThan(1); // work really was shared
    expect(await count('SELECT count(*) n FROM event_outbox WHERE delivered_at IS NULL')).toBe(0);
  });

  it('retries failed deliveries with backoff, then marks them failed', async () => {
    await withOutboxTransaction(pool, (c) => produce(c, 1));
    const relay = new OutboxRelay(
      pool,
      async () => {
        throw new Error('receiver down');
      },
      { maxAttempts: 3, retryBaseMs: 1, retryMaxMs: 5 },
    );
    for (let i = 0; i < 3; i++) {
      await relay.runOnce();
      await sleep(20);
    }
    const row = (await pool.query('SELECT attempts, failed_at IS NOT NULL AS failed, last_error FROM event_outbox')).rows[0];
    expect(row).toEqual({ attempts: 3, failed: true, last_error: 'receiver down' });
    expect(await relay.runOnce()).toBe(0);
  });

  it('dedupes on dedupe_key and prunes only delivered events', async () => {
    await withOutboxTransaction(pool, async (c) => {
      expect(await enqueueOutboxEvent(c, { apiKeyId: 't', eventType: 'x', payload: {}, dedupeKey: 'tx-1:submitted' })).not.toBeNull();
      expect(await enqueueOutboxEvent(c, { apiKeyId: 't', eventType: 'x', payload: {}, dedupeKey: 'tx-1:submitted' })).toBeNull();
      await enqueueOutboxEvent(c, { apiKeyId: 't', eventType: 'y', payload: {} });
    });
    await pool.query(`UPDATE event_outbox SET delivered_at = now() - interval '8 days' WHERE event_type = 'x'`);
    expect(await pruneOutbox(pool, 7)).toBe(1);
    expect(await count('SELECT count(*) n FROM event_outbox')).toBe(1);
  });
});
