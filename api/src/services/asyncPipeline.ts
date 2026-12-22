/**
 * AsyncPipeline service
 *
 * Moves non-critical operations off the HTTP response path using BullMQ queues.
 *
 * Features:
 *  - Fire-and-forget enqueue (never awaited on the call site)
 *  - 100ms in-process buffer for analytics counter batching
 *  - Backpressure detection: skips best-effort work when the queue is overloaded
 *  - Graceful degradation: optional sync fallback when Redis is unavailable
 *  - Prometheus instrumentation for all operations
 *
 * Two queues:
 *  - async-critical   priority 10, 5 attempts - tamper-evident audit logs
 *  - async-pipeline   priority 1,  3 attempts - analytics, metrics, admin records
 */

import { config } from '../config';
import { recordQueueDepth } from '../observability/otelMetrics';
import {
  enqueueAuditLog,
  enqueueAnalytics,
  enqueuePipelineMetrics,
  getQueueWaitingCount,
  type AuditLogJobData,
  type AnalyticsJobData,
  type PipelineMetricsJobData,
} from '../jobs/queue';
import {
  asyncPipelineQueueDepth,
  asyncPipelineEnqueueCounter,
  asyncPipelineDroppedCounter,
} from './metrics';
import type { AuditEventType } from './auditLog';
import type { FundingMetricInput } from './metrics';

// ---- Backpressure state ---------------------------------------------------

let _backpressured = false;
let _lastBackpressureCheck = 0;
/** Re-check the queue depth at most once per second to avoid hammering Redis. */
const BACKPRESSURE_CHECK_INTERVAL_MS = 1_000;

/**
 * #1052: bounded wait before taking the sync fallback. Even with
 * `enableOfflineQueue: false` on the producer connection, a misbehaving DNS
 * or TCP path can still delay `Queue.add()`. 2s is well under any request
 * timeout the API uses and short enough that a Redis outage surfaces in the
 * audit trail promptly.
 */
const ENQUEUE_TIMEOUT_MS = 2_000;

async function refreshBackpressure(): Promise<void> {
  const now = Date.now();
  if (now - _lastBackpressureCheck < BACKPRESSURE_CHECK_INTERVAL_MS) return;
  _lastBackpressureCheck = now;

  try {
    const depth = await getQueueWaitingCount('async-pipeline');
    _backpressured = depth > config.asyncPipeline.backpressureThreshold;
    asyncPipelineQueueDepth.set({ queue: 'async-pipeline' }, depth);
    recordQueueDepth('async-pipeline', depth);
  } catch {
    // Redis temporarily unavailable - keep the previous backpressure state.
  }
}

export function isBackpressured(): boolean {
  void refreshBackpressure();
  return _backpressured;
}

// ---- In-process analytics buffer ------------------------------------------

interface BufferEntry {
  event: string;
  labels: Record<string, string>;
  value: number;
}

/** key -> accumulated count; flushed every bufferFlushMs */
const analyticsBuffer = new Map<string, BufferEntry>();
let _flushTimer: ReturnType<typeof setTimeout> | null = null;

function bufferKey(event: string, labels: Record<string, string>): string {
  return `${event}:${JSON.stringify(labels)}`;
}

function scheduleFlush(): void {
  if (_flushTimer !== null) return;
  _flushTimer = setTimeout(() => {
    _flushTimer = null;
    flushAnalyticsBuffer().catch(() => {
      // Fire-and-forget; errors are swallowed to never block the caller.
    });
  }, config.asyncPipeline.bufferFlushMs);
  // Allow the process to exit even if the timer hasn't fired yet.
  _flushTimer.unref?.();
}

async function flushAnalyticsBuffer(): Promise<void> {
  if (analyticsBuffer.size === 0) return;

  const batch: AnalyticsJobData['batch'] = [];
  for (const entry of analyticsBuffer.values()) {
    batch.push({ event: entry.event, labels: entry.labels, value: entry.value });
  }
  analyticsBuffer.clear();

  try {
    await enqueueAnalytics({ batch });
    asyncPipelineEnqueueCounter.inc({ queue: 'async-pipeline', job: 'async-analytics' });
    {
      const depth = await getQueueWaitingCount('async-pipeline').catch(() => 0);
      asyncPipelineQueueDepth.set({ queue: 'async-pipeline' }, depth);
      recordQueueDepth('async-pipeline', depth);
    }
  } catch {
    // If Redis is down the batch is lost - acceptable for best-effort analytics.
  }
}

/** Flush remaining buffer immediately; intended for graceful shutdown. */
export async function drainAnalyticsBuffer(): Promise<void> {
  if (_flushTimer !== null) {
    clearTimeout(_flushTimer);
    _flushTimer = null;
  }
  await flushAnalyticsBuffer();
}

// ---- Public API -----------------------------------------------------------

/**
 * Returns true when enqueuing into the async pipeline is safe: the pipeline is
 * enabled, a Redis URL is configured, AND the background workers that drain
 * the queues are enabled.
 *
 * #1050: previously only `asyncPipeline.enabled` was checked, so with workers
 * off the API would keep enqueuing forever. Both flags must be on.
 * #1052: `config.asyncPipeline.enabled` is now itself gated on REDIS_URL, but
 * we keep the explicit redis.enabled check here for defence in depth.
 */
function canEnqueue(): boolean {
  return config.asyncPipeline.enabled && config.redis.enabled && config.jobs.enabled;
}

/**
 * Race a promise against ENQUEUE_TIMEOUT_MS.
 *
 * @returns `true` when the promise resolved before the timeout, `false` on
 *          rejection or timeout. Never throws.
 */
async function enqueueWithTimeout(promise: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`enqueue timed out after ${ENQUEUE_TIMEOUT_MS}ms`)),
          ENQUEUE_TIMEOUT_MS,
        );
        timer.unref?.();
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Enqueue an audit log entry on the high-priority async-critical queue.
 *
 * This is "fire and forget" from the caller's perspective - the Promise is
 * never awaited on the response path. If Redis is unavailable, the background
 * workers are disabled, the pipeline is disabled, or the enqueue takes longer
 * than ENQUEUE_TIMEOUT_MS, the synchronous fallback is called instead so the
 * audit entry is never silently lost.
 *
 * @param type     Audit event type
 * @param payload  Event payload
 * @param actor    Identifier for the actor (API key id, 'system', etc.)
 * @param syncFallback  Called synchronously when the pipeline is disabled or
 *                      Redis is unreachable; defaults to a no-op.
 */
export function enqueueAudit(
  type: AuditEventType,
  payload: Record<string, unknown>,
  actor: string,
  syncFallback?: () => void,
): void {
  const fallback = syncFallback ?? (() => {});

  if (!canEnqueue()) {
    fallback();
    return;
  }

  // Stamped here, on the request path: the worker may run this job seconds or
  // minutes later (5 attempts with exponential backoff), and the entry must
  // record when the event happened, not when it was processed.
  const data: AuditLogJobData = { type, payload, actor, triggeredAt: Date.now() };

  void (async () => {
    const ok = await enqueueWithTimeout(enqueueAuditLog(data));
    if (ok) {
      asyncPipelineEnqueueCounter.inc({ queue: 'async-critical', job: 'audit-log' });
      return;
    }

    asyncPipelineDroppedCounter.inc({ queue: 'async-critical', job: 'audit-log' });
    try {
      fallback();
    } catch {
      // Never let a fallback failure propagate to the caller.
    }
  })();
}

/**
 * Buffer an analytics counter increment for batched delivery to BullMQ.
 *
 * If the pipeline is disabled, workers are disabled, or the queue is
 * backpressured, the operation is either dropped (best-effort) or the optional
 * sync fallback is called.
 *
 * @param event       Metric event name
 * @param labels      Label key-value pairs
 * @param syncFallback  Optional sync fallback executed when dropped
 */
export function bufferAnalytics(
  event: string,
  labels: Record<string, string>,
  syncFallback?: () => void,
): void {
  if (!canEnqueue()) {
    syncFallback?.();
    return;
  }

  // Analytics are explicitly best-effort: once backpressure is observed,
  // discard the increment rather than allowing an unbounded in-process buffer.
  if (isBackpressured()) {
    asyncPipelineDroppedCounter.inc({ job: 'async-analytics' });
    return;
  }

  const key = bufferKey(event, labels);
  const existing = analyticsBuffer.get(key);
  if (existing) {
    existing.value += 1;
  } else {
    analyticsBuffer.set(key, { event, labels: { ...labels }, value: 1 });
  }
  scheduleFlush();
}

/**
 * Enqueue a funding metrics recording job on the best-effort async-pipeline queue.
 *
 * Falls back to the synchronous `recordFundingMetrics` call if the pipeline
 * is disabled, workers are disabled, the queue is backpressured, or the
 * enqueue times out.
 *
 * @param input         Standard funding metrics input
 * @param syncFallback  Called when the pipeline degrades to sync mode
 */
export function enqueueFundingMetrics(
  input: FundingMetricInput,
  syncFallback?: () => void,
): void {
  if (!canEnqueue() || isBackpressured()) {
    syncFallback?.();
    return;
  }

  void (async () => {
    const ok = await enqueueWithTimeout(
      enqueuePipelineMetrics({ operation: 'funding', data: input as unknown as Record<string, unknown> }),
    );
    if (ok) {
      asyncPipelineEnqueueCounter.inc({ queue: 'async-pipeline', job: 'pipeline-metrics' });
      return;
    }
    syncFallback?.();
  })();
}

/**
 * Enqueue a simple counter increment (e.g. onramp request count) on the
 * best-effort queue via the in-process buffer.
 *
 * Dropped silently if backpressured; use `syncFallback` for must-not-miss counters.
 */
export function enqueueCounterIncrement(
  event: string,
  labels: Record<string, string>,
  syncFallback?: () => void,
): void {
  bufferAnalytics(event, labels, syncFallback);
}

// ---- Exported test helpers ------------------------------------------------

/** Force-set the backpressure state. For tests only. */
export function _setBackpressuredForTest(value: boolean): void {
  _backpressured = value;
  _lastBackpressureCheck = Date.now();
}

/** Expose current buffer size. For tests only. */
export function _getBufferSizeForTest(): number {
  return analyticsBuffer.size;
}

/** Expose the bounded-enqueue timeout. For tests only. */
export const _ENQUEUE_TIMEOUT_MS_FOR_TEST = ENQUEUE_TIMEOUT_MS;
