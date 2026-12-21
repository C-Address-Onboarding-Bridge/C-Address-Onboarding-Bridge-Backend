import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { logger } from '../logger';

/**
 * Transactional outbox (#1187).
 *
 * Producer side: call enqueueOutboxEvent with the PoolClient of the
 * transaction that changes state. The event commits or rolls back with it, so
 * a crash can never leave a committed change without its event, or an event
 * for a change that never happened.
 *
 * Relay side: OutboxRelay claims pending rows with FOR UPDATE SKIP LOCKED and
 * a lease (locked_until), delivers them, and marks them delivered. Any number
 * of relays may run against the same database:
 *   - SKIP LOCKED means two relays never claim the same row at once;
 *   - the lease is held in the row, not in an open transaction, so delivery
 *     does not hold a connection or a lock;
 *   - if a relay dies after claiming, the lease expires and another relay
 *     re-claims the row. Delivery is therefore at-least-once: consumers dedupe
 *     on the event id, which is sent with every delivery;
 *   - marking delivered is guarded by locked_by, so a relay whose lease was
 *     taken over cannot overwrite the new owner's state.
 */

export interface OutboxEventInput {
  apiKeyId: string;
  eventType: string;
  payload: unknown;
  /** Same key → the second insert is a no-op (producer retries). */
  dedupeKey?: string;
  /** Deliver no earlier than this. */
  availableAt?: Date;
}

export interface OutboxEvent {
  id: string;
  apiKeyId: string;
  eventType: string;
  payload: unknown;
  attempts: number;
  createdAt: Date;
}

type Queryable = Pick<PoolClient, 'query'>;

/**
 * Write an event in the caller's transaction. Returns the event id, or null
 * when dedupeKey matched an existing event.
 */
export async function enqueueOutboxEvent(client: Queryable, event: OutboxEventInput): Promise<string | null> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO event_outbox (api_key_id, event_type, payload, dedupe_key, available_at)
     VALUES ($1, $2, $3::jsonb, $4, COALESCE($5, now()))
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
     RETURNING id`,
    [event.apiKeyId, event.eventType, JSON.stringify(event.payload ?? null), event.dedupeKey ?? null, event.availableAt ?? null],
  );
  return res.rows[0]?.id ?? null;
}

/** Run fn in a transaction; events it enqueues commit with its writes. */
export async function withOutboxTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export type OutboxHandler = (event: OutboxEvent) => Promise<void>;

export interface OutboxRelayOptions {
  workerId?: string;
  batchSize?: number;
  /** How long a claim is held before another relay may take it over. */
  leaseMs?: number;
  /** After this many failed attempts an event is marked failed. */
  maxAttempts?: number;
  /** Backoff before retrying a failed delivery: base * 2^(attempts-1), capped. */
  retryBaseMs?: number;
  retryMaxMs?: number;
  pollIntervalMs?: number;
}

export class OutboxRelay {
  readonly workerId: string;
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly pollIntervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = true;

  constructor(
    private readonly pool: Pool,
    private readonly handler: OutboxHandler,
    opts: OutboxRelayOptions = {},
  ) {
    this.workerId = opts.workerId ?? `relay-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.batchSize = opts.batchSize ?? 50;
    this.leaseMs = opts.leaseMs ?? 30_000;
    this.maxAttempts = opts.maxAttempts ?? 10;
    this.retryBaseMs = opts.retryBaseMs ?? 1_000;
    this.retryMaxMs = opts.retryMaxMs ?? 5 * 60_000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  }

  /** Lease up to batchSize pending events whose lease is free or expired. */
  async claim(): Promise<OutboxEvent[]> {
    const res = await this.pool.query<{
      id: string;
      api_key_id: string;
      event_type: string;
      payload: unknown;
      attempts: number;
      created_at: Date;
    }>(
      `UPDATE event_outbox o
          SET locked_by = $1,
              locked_until = now() + ($2::int * interval '1 millisecond'),
              attempts = o.attempts + 1
        WHERE o.id IN (
          SELECT id FROM event_outbox
           WHERE delivered_at IS NULL AND failed_at IS NULL
             AND available_at <= now()
             AND (locked_until IS NULL OR locked_until < now())
           ORDER BY id
           LIMIT $3
           FOR UPDATE SKIP LOCKED)
        RETURNING o.id, o.api_key_id, o.event_type, o.payload, o.attempts, o.created_at`,
      [this.workerId, this.leaseMs, this.batchSize],
    );
    return res.rows
      .map((r) => ({
        id: String(r.id),
        apiKeyId: r.api_key_id,
        eventType: r.event_type,
        payload: r.payload,
        attempts: r.attempts,
        createdAt: r.created_at,
      }))
      .sort((a, b) => Number(a.id) - Number(b.id));
  }

  /** Claim one batch and deliver it. Returns how many were delivered. */
  async runOnce(): Promise<number> {
    const events = await this.claim();
    let delivered = 0;
    for (const event of events) {
      try {
        await this.handler(event);
      } catch (err) {
        await this.recordFailure(event, err);
        continue;
      }
      if (await this.markDelivered(event)) delivered++;
    }
    return delivered;
  }

  private async markDelivered(event: OutboxEvent): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE event_outbox
          SET delivered_at = now(), locked_by = NULL, locked_until = NULL, last_error = NULL
        WHERE id = $1 AND locked_by = $2 AND delivered_at IS NULL`,
      [event.id, this.workerId],
    );
    if (res.rowCount === 0) {
      // Our lease expired and another relay took the event over; it will finish it.
      logger.warn({ outboxId: event.id, workerId: this.workerId }, 'outbox: lease lost before ack');
      return false;
    }
    return true;
  }

  private async recordFailure(event: OutboxEvent, err: unknown): Promise<void> {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const giveUp = event.attempts >= this.maxAttempts;
    const delay = Math.min(this.retryBaseMs * 2 ** Math.max(0, event.attempts - 1), this.retryMaxMs);
    await this.pool.query(
      `UPDATE event_outbox
          SET locked_by = NULL, locked_until = NULL, last_error = $3,
              failed_at = CASE WHEN $4 THEN now() ELSE NULL END,
              available_at = now() + ($5::int * interval '1 millisecond')
        WHERE id = $1 AND locked_by = $2`,
      [event.id, this.workerId, message, giveUp, delay],
    );
    logger.warn(
      { outboxId: event.id, eventType: event.eventType, attempts: event.attempts, giveUp, err: message },
      giveUp ? 'outbox: event failed permanently' : 'outbox: delivery failed, will retry',
    );
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const tick = async () => {
      if (this.stopped) return;
      let delivered = 0;
      this.running = this.runOnce()
        .then((n) => {
          delivered = n;
        })
        .catch((err) => logger.error({ err: err instanceof Error ? err.message : err }, 'outbox: relay tick failed'));
      await this.running;
      this.running = null;
      if (this.stopped) return;
      // A full batch means there is probably more: go again straight away.
      this.timer = setTimeout(() => void tick(), delivered >= this.batchSize ? 0 : this.pollIntervalMs);
      this.timer.unref?.();
    };
    void tick();
  }

  /** Stop polling and wait for an in-flight batch to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }
}

/** Delete delivered events older than retentionDays. Failed ones are kept for inspection. */
export async function pruneOutbox(pool: Pool, retentionDays = 7): Promise<number> {
  const res = await pool.query(
    `DELETE FROM event_outbox WHERE delivered_at < now() - ($1::int * interval '1 day')`,
    [retentionDays],
  );
  return res.rowCount ?? 0;
}
