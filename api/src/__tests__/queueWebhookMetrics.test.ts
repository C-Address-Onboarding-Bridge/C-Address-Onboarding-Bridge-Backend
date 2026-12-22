import { describe, it, expect } from 'vitest';

process.env.NODE_ENV = 'test';

import {
  register,
  setQueueStatsSource,
  setWebhookDlqSizeSource,
  webhookDeliveriesTotal,
  webhookDeliveryAttemptNumber,
} from '../services/metrics';

describe('webhook and queue metrics (#1254, #1257)', () => {
  it('reports the DLQ size from its source on scrape', async () => {
    setWebhookDlqSizeSource(async () => 7);
    const out = await register.metrics();
    expect(out).toMatch(/^webhook_dlq_entries 7$/m);
  });

  it('reports queue job counts and oldest waiting age', async () => {
    const now = Date.now();
    setQueueStatsSource(async () => [
      { queue: 'webhook-retry', waiting: 3, active: 1, failed: 2, delayed: 4, oldestWaitingTimestamp: now - 90_000 },
      { queue: 'async-pipeline', waiting: 0, active: 0, failed: 0, delayed: 0 },
    ]);
    const out = await register.metrics();
    expect(out).toContain('bullmq_queue_jobs{queue="webhook-retry",state="waiting"} 3');
    expect(out).toContain('bullmq_queue_jobs{queue="webhook-retry",state="failed"} 2');
    const age = Number(/bullmq_queue_oldest_waiting_job_age_seconds\{queue="webhook-retry"\} ([\d.]+)/.exec(out)?.[1]);
    expect(age).toBeGreaterThanOrEqual(90);
    expect(age).toBeLessThan(120);
    expect(out).toContain('bullmq_queue_oldest_waiting_job_age_seconds{queue="async-pipeline"} 0');
  });

  it('a failing source does not break the scrape', async () => {
    setQueueStatsSource(async () => {
      throw new Error('redis down');
    });
    setWebhookDlqSizeSource(async () => {
      throw new Error('db down');
    });
    await expect(register.metrics()).resolves.toContain('webhook_dlq_entries');
  });

  it('exports delivery outcome and retry depth series', async () => {
    webhookDeliveriesTotal.inc({ event: 'transaction.confirmed', outcome: 'dead_lettered' });
    webhookDeliveryAttemptNumber.observe({ outcome: 'dead_lettered' }, 4);
    const out = await register.metrics();
    expect(out).toContain('webhook_deliveries_total{event="transaction.confirmed",outcome="dead_lettered"} 1');
    expect(out).toContain('webhook_delivery_attempt_number_bucket{le="4",outcome="dead_lettered"} 1');
  });
});
