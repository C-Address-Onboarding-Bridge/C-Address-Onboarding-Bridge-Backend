# Transactional outbox (#1187)

Events that describe a state change (for example `funding.submitted`) are
written to the `event_outbox` table **in the same database transaction as the
change**, then delivered by a relay. This closes the gap where a process could
commit a change and crash before telling anyone, or announce a change that then
rolled back.

## Producing an event

```ts
import { enqueueOutboxEvent, withOutboxTransaction } from '../outbox/outbox';

await withOutboxTransaction(pool, async (client) => {
  await client.query('UPDATE transactions SET status = $2 WHERE id = $1', [id, 'success']);
  await enqueueOutboxEvent(client, {
    apiKeyId,
    eventType: 'funding.confirmed',
    payload: { transactionId: id, txHash },
    dedupeKey: `${id}:confirmed`, // optional: a retried producer adds no second event
  });
});
```

Use the transaction's client, never the pool: that is what ties the event to
the change.

## Delivery

`OutboxRelay` runs in every API process (`OUTBOX_RELAY_ENABLED=false` turns it
off) and hands each event to the webhook pipeline (`deliverToAll`), which owns
per-endpoint retries and the DLQ.

- **Horizontally safe.** Relays claim batches with `FOR UPDATE SKIP LOCKED`, so
  two never take the same event at once. The claim is a lease
  (`locked_until`) stored in the row, so no lock or connection is held while
  delivering.
- **Crash-safe.** If a relay dies after claiming, its lease expires
  (`OUTBOX_LEASE_MS`, default 30 s) and another relay re-claims the events. An
  ack is guarded by `locked_by`, so a relay whose lease was taken over can't
  overwrite the new owner.
- **At-least-once.** A crash between delivering and acking means the event is
  delivered again. Every webhook payload includes `outboxEventId`; receivers
  should drop ids they have seen.
- **Retries.** A failed hand-off is retried with exponential backoff (1 s base,
  5 min cap) up to `OUTBOX_MAX_ATTEMPTS` (10), then marked `failed_at` and kept
  for inspection.
- **Ordering.** Batches are claimed in id order, but with several relays and
  retries, delivery order is not guaranteed.

| Variable | Default |
|---|---|
| `OUTBOX_RELAY_ENABLED` | `true` |
| `OUTBOX_BATCH_SIZE` | `50` |
| `OUTBOX_LEASE_MS` | `30000` (keep it above the slowest delivery) |
| `OUTBOX_MAX_ATTEMPTS` | `10` |
| `OUTBOX_POLL_INTERVAL_MS` | `1000` |

`pruneOutbox(pool, days)` deletes delivered events older than `days` (default 7).

## Operating it

```sql
-- Backlog and oldest pending event
SELECT count(*), min(created_at) FROM event_outbox WHERE delivered_at IS NULL AND failed_at IS NULL;
-- Failed events
SELECT id, event_type, attempts, last_error FROM event_outbox WHERE failed_at IS NOT NULL ORDER BY id DESC LIMIT 50;
-- Retry a failed event
UPDATE event_outbox SET failed_at = NULL, attempts = 0, available_at = now() WHERE id = $1;
```

The fault-injection suite (`src/__tests__/db/outbox.db.test.ts`, real Postgres) kills a
producer's backend mid-transaction, freezes a relay mid-batch, takes over a
lease, and runs four relays concurrently over 300 events.
