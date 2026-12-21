import type { Pool } from 'pg';
import { webhookDeliveryService } from '../services/webhookDelivery';
import { OutboxRelay, type OutboxEvent } from './outbox';

/**
 * Relay outbox events to the tenant's registered webhooks (#1187).
 *
 * deliverToAll hands each event to the webhook pipeline, which owns per-URL
 * retries and the DLQ. The outbox only needs that hand-off to happen at least
 * once after the producing transaction commits.
 *
 * outboxEventId is included in the payload so receivers can drop the
 * duplicate a relay crash can cause.
 */
export async function deliverOutboxEventToWebhooks(event: OutboxEvent): Promise<void> {
  const data =
    event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
      ? { ...(event.payload as Record<string, unknown>), outboxEventId: event.id }
      : { value: event.payload, outboxEventId: event.id };
  await webhookDeliveryService.deliverToAll(event.apiKeyId, event.eventType, data);
}

/** The relay index.ts starts; off with OUTBOX_RELAY_ENABLED=false. */
export function createWebhookOutboxRelay(pool: Pool, env: NodeJS.ProcessEnv = process.env): OutboxRelay | null {
  if (env.OUTBOX_RELAY_ENABLED === 'false') return null;
  const int = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);
  return new OutboxRelay(pool, deliverOutboxEventToWebhooks, {
    batchSize: int(env.OUTBOX_BATCH_SIZE, 50),
    leaseMs: int(env.OUTBOX_LEASE_MS, 30_000),
    maxAttempts: int(env.OUTBOX_MAX_ATTEMPTS, 10),
    pollIntervalMs: int(env.OUTBOX_POLL_INTERVAL_MS, 1_000),
  });
}
