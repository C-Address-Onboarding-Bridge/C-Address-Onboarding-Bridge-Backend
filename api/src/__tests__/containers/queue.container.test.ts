/**
 * Queue tests against real Redis (#1199): the app's own queues and Redis
 * connection factories, with a real BullMQ worker on the other side.
 * Runs under `npm run test:containers`; skipped when no Redis is available.
 *
 * Uses the app's real queue names, so point TEST_REDIS_URL only at a
 * throwaway Redis (the harness's container, or a spare db such as /15):
 * the queues are emptied before and after.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Job, Worker as WorkerType } from 'bullmq';

const REDIS_URL = process.env.TEST_REDIS_URL;

describe.skipIf(!REDIS_URL)('job queues (real Redis)', () => {
  let queue: typeof import('../../jobs/queue');
  let connection: typeof import('../../jobs/connection');
  let Worker: typeof import('bullmq').Worker;
  const workers: WorkerType[] = [];

  const drain = async () => {
    for (const q of queue.getAllQueues()) await q.obliterate({ force: true });
  };

  beforeAll(async () => {
    process.env.REDIS_URL = REDIS_URL;
    process.env.JOBS_ENABLED = 'true';
    process.env.JOB_WARMUP_ASSETS = '';
    queue = await import('../../jobs/queue');
    connection = await import('../../jobs/connection');
    ({ Worker } = await import('bullmq'));
    await drain();
  });

  afterAll(async () => {
    await Promise.all(workers.map((w) => w.close()));
    if (queue) {
      await drain();
      await queue.closeQueues();
    }
  });

  function startWorker<T>(name: string, onJob: (job: Job<T>) => Promise<void> | void): WorkerType {
    const w = new Worker<T>(name, async (job) => onJob(job), { connection: connection.createRedisConnection() });
    workers.push(w);
    return w;
  }

  it('an enqueued audit event reaches a worker intact, with the critical queue options', async () => {
    const received = new Promise<Job>((resolve) => startWorker('async-critical', (job) => resolve(job)));
    const data = { type: 'fund.submitted', payload: { amount: '10' }, actor: 'key_1', triggeredAt: 1_700_000_000_000 };
    await queue.enqueueAuditLog(data);
    const job = await received;
    expect(job.name).toBe('async-audit-log');
    expect(job.data).toEqual(data);
    expect(job.opts).toMatchObject({ attempts: 5, priority: 10 });
  });

  it('counts waiting jobs', async () => {
    const before = await queue.getQueueWaitingCount('async-pipeline');
    await queue.enqueueAnalytics({ batch: [{ event: 'fund', labels: {}, value: 1 }] });
    await queue.enqueuePipelineMetrics({ operation: 'funding', data: {} });
    expect(await queue.getQueueWaitingCount('async-pipeline')).toBe(before + 2);
  });

  it('webhook retries are delayed, not run immediately', async () => {
    await queue.enqueueWebhookRetry(
      {
        registrationId: 'r1', deliveryId: 'd1', url: 'https://example.test/hook', event: 'fund.completed',
        webhookId: 'w1', payload: '{}', data: {}, attemptNumber: 2,
      },
      60_000,
    );
    const retry = queue.getAllQueues().find((q) => q.name === 'webhook-retry')!;
    const delayed = await retry.getDelayed();
    expect(delayed).toHaveLength(1);
    expect(delayed[0]!.opts.delay).toBe(60_000);
    expect(await retry.getWaitingCount()).toBe(0);
  });

  it('a failing job is retried by the worker until it succeeds', async () => {
    let attempts = 0;
    const done = new Promise<number>((resolve) =>
      startWorker('cache-warmup', () => {
        attempts += 1;
        if (attempts < 2) throw new Error('transient');
        resolve(attempts);
      }),
    );
    const warmup = queue.getAllQueues().find((q) => q.name === 'cache-warmup')!;
    await warmup.add('cache-warmup', { assets: ['XLM'] }, { attempts: 3, backoff: { type: 'fixed', delay: 10 } });
    expect(await done).toBe(2);
  });

  it('scheduling recurring jobs twice does not duplicate them', async () => {
    await queue.scheduleRecurringJobs();
    await queue.scheduleRecurringJobs();
    const metrics = queue.getAllQueues().find((q) => q.name === 'metrics-compute')!;
    expect(await metrics.getJobSchedulersCount()).toBe(1);
  });
});
