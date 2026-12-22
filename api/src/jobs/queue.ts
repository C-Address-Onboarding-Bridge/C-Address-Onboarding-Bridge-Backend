import { Queue, QueueOptions } from 'bullmq';
import { config } from '../config';
import { createProducerRedisConnection } from './connection';
import { setQueueStatsSource, type QueueStatsSample } from '../services/metrics';

export type JobName =
  | 'cache-warmup'
  | 'metrics-compute'
  | 'cex-reconcile'
  | 'async-audit-log'
  | 'async-analytics'
  | 'async-metrics'
  | 'webhook-retry'
  | 'partition-maintenance';

export interface CacheWarmupData {
  assets: string[];
}

export interface MetricsData {
  period: 'hourly' | 'daily';
}

// --- Async pipeline job payloads -------------------------------------------

export interface AuditLogJobData {
  /** Maps to AuditEventType in auditLog.ts */
  type: string;
  payload: Record<string, unknown>;
  actor: string;
  /** When the event was triggered on the request path, in epoch ms. Becomes the entry's timestamp. */
  triggeredAt: number;
}

export interface AnalyticsJobData {
  /**
   * Batched counter increments flushed from the in-process 100ms buffer.
   * Key is `${event}:${JSON.stringify(labels)}`, value is the accumulated count.
   */
  batch: Array<{
    event: string;
    labels: Record<string, string>;
    value: number;
  }>;
}

export interface PipelineMetricsJobData {
  operation: 'funding' | 'onramp' | 'admin';
  data: Record<string, unknown>;
}

/**
 * Delay before each webhook retry, indexed by the attempt that just failed.
 * Once every delay has been used the delivery is written to the DLQ.
 */
export const WEBHOOK_RETRY_DELAYS_MS = [10_000, 60_000, 300_000];

/**
 * Everything the worker needs to redeliver a webhook.
 *
 * Issue #1061: the retry job carries only what the worker needs to re-sign
 * the payload with a FRESH timestamp on every attempt. Neither the original
 * signature nor the original timestamp is stored, because the final retry
 * fires ~370 s after signing and would breach a 300 s replay window if we
 * reused them. The worker re-fetches the registration secret from the DB at
 * send time and recomputes HMAC-SHA256(secret, `${now}.${payload}`).
 *
 * `webhookId` is one UUID per logical delivery. It is stamped on every
 * attempt (first delivery and every retry) as X-Webhook-Id so receivers can
 * dedupe across attempts without trusting the timestamp.
 */
export interface WebhookRetryData {
  registrationId: string;
  /** Same for every attempt of one delivery; sent as X-Webhook-Id so receivers can dedupe. */
  deliveryId: string;
  url: string;
  event: string;
  /** Stable identifier for this delivery; sent as X-Webhook-Id on every attempt. */
  webhookId: string;
  /** Raw JSON body from the first attempt; re-signed on every retry. */
  payload: string;
  data: unknown;
  attemptNumber: number;
}

export interface CexReconcileData {
  /** Epoch ms of the scheduling tick; used for observability only. */
  triggeredAt: number;
}

export type JobData =
  | CacheWarmupData
  | MetricsData
  | CexReconcileData
  | AuditLogJobData
  | AnalyticsJobData
  | PipelineMetricsJobData
  | WebhookRetryData;

// #1051: connections are built by the shared factory in ./connection, which
// passes the raw URL to ioredis (rediss://, ACL username, /db all work).
// #1052: producer connections are created with enableOfflineQueue: false so
// Queue.add() rejects immediately when Redis is unreachable, instead of
// parking in ioredis' offline queue and starving the sync fallback.
function makeBaseOptions(): QueueOptions {
  return {
    connection: createProducerRedisConnection(),
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 50 },
    },
  };
}

function makeCriticalOptions(): QueueOptions {
  return {
    connection: createProducerRedisConnection(),
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { count: 200 },
      removeOnFail: { count: 100 },
      priority: 10,
    },
  };
}

let _queues: {
  cacheWarmup: Queue<CacheWarmupData>;
  metrics: Queue<MetricsData>;
  cexReconcile: Queue<CexReconcileData>;
  asyncCritical: Queue<AuditLogJobData>;
  asyncPipeline: Queue<AnalyticsJobData | PipelineMetricsJobData>;
  webhookRetry: Queue<WebhookRetryData>;
  partitionMaintenance: Queue<Record<string, never>>;
  all: Queue[];
} | null = null;

function getQueues() {
  if (!_queues) {
    const opts = makeBaseOptions();
    const criticalOpts = makeCriticalOptions();
    const cacheWarmup = new Queue<CacheWarmupData>('cache-warmup', opts);
    const metrics = new Queue<MetricsData>('metrics-compute', opts);
    const cexReconcile = new Queue<CexReconcileData>('cex-reconcile', opts);
    const asyncCritical = new Queue<AuditLogJobData>('async-critical', criticalOpts);
    const asyncPipeline = new Queue<AnalyticsJobData | PipelineMetricsJobData>('async-pipeline', opts);
    const webhookRetry = new Queue<WebhookRetryData>('webhook-retry', {
      connection: createProducerRedisConnection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'fixed', delay: 10_000 },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
      },
    });
    const partitionMaintenance = new Queue<Record<string, never>>('partition-maintenance', opts);
    _queues = {
      partitionMaintenance,
      cacheWarmup,
      metrics,
      cexReconcile,
      asyncCritical,
      asyncPipeline,
      webhookRetry,
      all: [cacheWarmup, metrics, cexReconcile, asyncCritical, asyncPipeline, webhookRetry],
    };
  }
  return _queues;
}

export function getAllQueues(): Queue[] {
  return getQueues().all;
}

export async function closeQueues(): Promise<void> {
  const queues = getQueues();
  await Promise.all(queues.all.map(q => q.close()));
  _queues = null;
}

/**
 * Registers the recurring (repeatable) jobs.
 *
 * #1050: this must be called once from the worker entry point, guarded by
 * `config.jobs.enabled`. Each call is idempotent across restarts because the
 * repeat key is stable - BullMQ will not create a duplicate schedule.
 */
export async function scheduleRecurringJobs(): Promise<void> {
  if (!config.jobs.enabled) return;

  const queues = getQueues();

  // Only schedule cache warmup when assets are configured; an empty list does
  // nothing useful and would fire every 30 s for no reason.
  if (config.jobs.warmupAssets.length > 0) {
    await queues.cacheWarmup.add(
      'cache-warmup',
      { assets: config.jobs.warmupAssets },
      { repeat: { every: 30_000 } },
    );
  }

  // Use the configured interval so JOB_METRICS_INTERVAL_MS is honoured.
  await queues.metrics.add(
    'metrics-compute',
    { period: 'hourly' },
    { repeat: { every: config.jobs.metricsIntervalMs } },
  );

  // #1234: reconcile ambiguous CEX withdrawals on a fixed cadence. BullMQ's
  // stable repeat key makes this scheduling idempotent across restarts.
  await queues.cexReconcile.add(
    'cex-reconcile',
    { triggeredAt: Date.now() },
    { repeat: { every: config.jobs.cexReconciliationIntervalMs } },
  );
}

/** Enqueues a single out-of-band reconciliation pass (#1234). */
export async function enqueueCexReconciliation(): Promise<void> {
  const queues = getQueues();
  await queues.cexReconcile.add('cex-reconcile', { triggeredAt: Date.now() });
}

export async function enqueueAuditLog(data: AuditLogJobData): Promise<void> {
  const queues = getQueues();
  await queues.asyncCritical.add('async-audit-log', data);
}

export async function enqueueAnalytics(data: AnalyticsJobData): Promise<void> {
  const queues = getQueues();
  await queues.asyncPipeline.add('async-analytics', data);
}

export async function enqueuePipelineMetrics(data: PipelineMetricsJobData): Promise<void> {
  const queues = getQueues();
  await queues.asyncPipeline.add('pipeline-metrics', data);
}

export async function enqueueWebhookRetry(data: WebhookRetryData, delayMs: number): Promise<void> {
  // #1050: if background workers are disabled there is nothing to drain this
  // queue, so reject instead of piling jobs up forever. Callers
  // (webhookDelivery.ts) already catch this and move the delivery to the DLQ.
  if (!config.jobs.enabled) {
    throw new Error('jobs disabled: webhook-retry queue is not being drained');
  }
  const queues = getQueues();
  await queues.webhookRetry.add('webhook-retry', data, { delay: delayMs });
}

/** Returns the number of waiting (not yet picked up) jobs in a queue. */
export async function getQueueWaitingCount(queueName: 'async-critical' | 'async-pipeline'): Promise<number> {
  const queues = getQueues();
  const queue = queueName === 'async-critical' ? queues.asyncCritical : queues.asyncPipeline;
  return queue.count();
}

/**
 * Per-queue job counts and the age of the oldest waiting job, read on each
 * Prometheus scrape (#1254, #1257). Only queues already created in this
 * process are read, so scraping never opens new Redis connections.
 */
export async function collectQueueStats(): Promise<QueueStatsSample[]> {
  if (!_queues) return [];
  return Promise.all(
    _queues.all.map(async (queue) => {
      const counts = await queue.getJobCounts('waiting', 'active', 'failed', 'delayed');
      const [oldest] = await queue.getWaiting(0, 0);
      return {
        queue: queue.name,
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
        oldestWaitingTimestamp: oldest?.timestamp,
      };
    }),
  );
}

setQueueStatsSource(collectQueueStats);
