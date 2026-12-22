import { Registry, collectDefaultMetrics, Counter, Histogram, Gauge, OpenMetricsContentType } from 'prom-client';
import { trace, TraceFlags } from '@opentelemetry/api';

// OpenMetrics output is required for exemplars: the Prometheus text format has
// no syntax for them (#1255). Prometheus negotiates the format on its own.
export const register = new Registry<OpenMetricsContentType>();
register.setContentType(Registry.OPENMETRICS_CONTENT_TYPE);

collectDefaultMetrics({ register });

export const httpRequestCounter = new Counter({
  name: 'http_requests_total',
  help: 'Total HTTP requests',
  labelNames: ['method', 'path', 'status'],
  registers: [register],
});

export const httpRequestDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'path', 'status'],
  buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
  registers: [register],
  // Each bucket keeps the trace id of a recent request as an exemplar, so a
  // latency spike in Grafana links straight to that trace in Jaeger (#1255).
  enableExemplars: true,
});

type HttpLabels = { method: string; path: string; status: string };

/**
 * The trace id of the active span, when that span is sampled. Unsampled
 * traces never reach Jaeger, so an exemplar pointing at one would be a dead
 * link. Capture it while the request's context is active (at request start):
 * by the time `res.on('finish')` fires the context may be gone.
 */
export function currentSampledTraceId(): string | undefined {
  const ctx = trace.getActiveSpan()?.spanContext();
  if (!ctx || !(ctx.traceFlags & TraceFlags.SAMPLED)) return undefined;
  return ctx.traceId;
}

/** Record one request's latency, attaching `traceId` as an exemplar when present. */
export function observeHttpRequestDuration(labels: HttpLabels, seconds: number, traceId?: string): void {
  httpRequestDuration.observe({
    labels,
    value: seconds,
    exemplarLabels: traceId ? { trace_id: traceId } : {},
  });
}

export const httpResponseSize = new Histogram({
  name: 'http_response_size_bytes',
  help: 'HTTP response size in bytes',
  labelNames: ['method', 'path'],
  buckets: [100, 500, 1000, 5000, 10000, 50000, 100000],
  registers: [register],
});

export const activeRequestsGauge = new Gauge({
  name: 'http_active_requests',
  help: 'Number of active HTTP requests',
  registers: [register],
});

export const requestTimeouts = new Counter({
  name: 'http_request_timeouts_total',
  help: 'Inbound requests terminated after exceeding their timeout',
  labelNames: ['route'],
  registers: [register],
});

export const externalCallDuration = new Histogram({
  name: 'external_api_call_duration_seconds',
  help: 'External API call duration in seconds',
  labelNames: ['service'],
  buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
  registers: [register],
});

export const telemetryEventCounter = new Counter({
  name: 'sdk_telemetry_events_total',
  help: 'Total SDK telemetry events received',
  labelNames: ['method', 'sdkVersion', 'errorType'],
  registers: [register],
});

export const cacheHitCounter = new Counter({
  name: 'cache_hits_total',
  help: 'Cache hit count',
  registers: [register],
});

export const cacheMissCounter = new Counter({
  name: 'cache_misses_total',
  help: 'Cache miss count',
  registers: [register],
});

/** Rolling hit-ratio gauge updated on every cache access. */
export const cacheHitRatioGauge = new Gauge({
  name: 'cache_hit_ratio',
  help: 'Cache hit ratio (0.0 – 1.0)',
  registers: [register],
});

/** Number of keys currently in Redis (sampled periodically via DBSIZE). */
export const cacheEntryCountGauge = new Gauge({
  name: 'cache_entry_count',
  help: 'Number of keys currently stored in Redis (DBSIZE)',
  registers: [register],
});

/** Memory used by Redis in bytes (sampled periodically via INFO memory). */
export const cacheMemoryBytesGauge = new Gauge({
  name: 'cache_memory_bytes',
  help: 'Bytes of memory used by Redis (used_memory from INFO)',
  registers: [register],
});

export const circuitBreakerState = new Gauge({
  name: 'circuit_breaker_state',
  help: 'Circuit breaker state (0=closed, 1=open, 2=half-open)',
  labelNames: ['service'],
  registers: [register],
});

// --- Rate limiting metrics ---

/** Total number of requests rejected by the HTTP rate limiter. */
export const httpRateLimitHits = new Counter({
  name: 'http_rate_limit_hits_total',
  help: 'Total number of HTTP requests rejected by the rate limiter',
  labelNames: ['route'],
  registers: [register],
});

// --- Soroban RPC metrics ---

/** Total number of Soroban RPC calls, by method and outcome. */
export const sorobanRpcCalls = new Counter({
  name: 'soroban_rpc_calls_total',
  help: 'Total number of Soroban RPC calls',
  labelNames: ['method', 'status'],
  registers: [register],
});

/** Total number of Soroban RPC errors, by method. */
export const sorobanRpcErrors = new Counter({
  name: 'soroban_rpc_errors_total',
  help: 'Total number of Soroban RPC errors',
  labelNames: ['method'],
  registers: [register],
});

/** Duration of Soroban RPC calls in seconds. */
export const sorobanRpcDuration = new Histogram({
  name: 'soroban_rpc_duration_seconds',
  help: 'Soroban RPC call duration in seconds',
  labelNames: ['method'],
  buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
  registers: [register],
});

/**
 * Record a single Soroban RPC call.
 *
 * @param method RPC method name (e.g. `getLedgerEntries`).
 * @param durationSeconds Wall-clock duration of the call in seconds.
 * @param success Whether the call completed without error.
 */
export function recordSorobanRpcCall(method: string, durationSeconds: number, success: boolean): void {
  const status = success ? 'success' : 'error';
  sorobanRpcCalls.inc({ method, status });
  if (!success) {
    sorobanRpcErrors.inc({ method });
  }
  if (Number.isFinite(durationSeconds) && durationSeconds >= 0) {
    sorobanRpcDuration.observe({ method }, durationSeconds);
  }
}

// --- Business KPI metrics ---

export const fundingCount = new Counter({
  name: 'funding_operations_total',
  help: 'Total funding operations',
  labelNames: ['source', 'status'],
  registers: [register],
});

export const fundingVolume = new Counter({
  name: 'funding_volume_xlm_total',
  help: 'Total XLM funded in stroops',
  labelNames: ['source', 'currency'],
  registers: [register],
});

export const feeCollected = new Counter({
  name: 'fee_collected_total',
  help: 'Total fees collected in stroops',
  labelNames: ['source', 'currency'],
  registers: [register],
});

export const uniqueFundersGauge = new Gauge({
  name: 'unique_funders_24h',
  help: 'Unique funders (API keys) in the last 24 hours',
  registers: [register],
});

export const fundingAmountHistogram = new Histogram({
  name: 'funding_amount_stroops',
  help: 'Distribution of funding amounts in stroops',
  labelNames: ['source'],
  buckets: [1e7, 5e7, 1e8, 5e8, 1e9, 5e9, 1e10],
  registers: [register],
});

export const feeRateGauge = new Gauge({
  name: 'fee_rate_bps',
  help: 'Current bridge fee rate in basis points',
  registers: [register],
});

export const exchangeRoutingCount = new Counter({
  name: 'exchange_routing_total',
  help: 'CEX withdrawal routing count per exchange',
  labelNames: ['exchange', 'status'],
  registers: [register],
});

export const onrampRequestCount = new Counter({
  name: 'onramp_requests_total',
  help: 'On-ramp widget URL generation count',
  labelNames: ['provider', 'status'],
  registers: [register],
});

export const transactionStatusCount = new Counter({
  name: 'transaction_status_total',
  help: 'Transaction status transitions',
  labelNames: ['status', 'source'],
  registers: [register],
});

const funderTimestamps = new Map<string, number>();
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export function recordUniqueFunder(funderId: string): void {
  const now = Date.now();
  // Evict stale entries older than 24 hours
  for (const [id, ts] of funderTimestamps.entries()) {
    if (now - ts > TWENTY_FOUR_HOURS_MS) {
      funderTimestamps.delete(id);
    }
  }
  funderTimestamps.set(funderId, now);
  uniqueFundersGauge.set(funderTimestamps.size);
}

export interface FundingMetricInput {
  source: 'api' | 'sdk' | 'cex' | 'onramp';
  status: 'success' | 'pending' | 'failed';
  amountStroops?: string;
  feeStroops?: string;
  currency?: string;
  funderId?: string;
}

export function recordFundingMetrics(input: FundingMetricInput): void {
  const currency = input.currency ?? 'XLM';

  // Increment the operation count for this source/status pair
  fundingCount.inc({ source: input.source, status: input.status });

  // Only track volume and fee metrics for successful operations with amounts
  if (input.status === 'success') {
    if (input.amountStroops !== undefined) {
      const amount = Number(input.amountStroops);
      if (!Number.isNaN(amount) && amount > 0) {
        fundingVolume.inc({ source: input.source, currency }, amount);
        fundingAmountHistogram.observe({ source: input.source }, amount);
      }
    }

    if (input.feeStroops !== undefined) {
      const fee = Number(input.feeStroops);
      if (!Number.isNaN(fee) && fee > 0) {
        feeCollected.inc({ source: input.source, currency }, fee);
      }
    }

    if (input.funderId !== undefined) {
      recordUniqueFunder(input.funderId);
    }
  }
}

/**
 * Set the current bridge fee rate gauge.
 *
 * @param bps Fee rate in basis points (1 bps = 0.01%). Must be a finite,
 *   non-negative number; invalid values are ignored so a bad config cannot
 *   corrupt the exported metric.
 */
export function setFeeRateBps(bps: number): void {
  if (!Number.isFinite(bps) || bps < 0) {
    return;
  }
  feeRateGauge.set(bps);
}

const CB_STATE_MAP: Record<string, number> = { closed: 0, open: 1, 'half-open': 2 };

/**
 * Export the current state of every registered circuit breaker to Prometheus.
 *
 * Each entry in `circuits` maps a service name to a breaker exposing
 * `getState()`. The state string is translated to its numeric gauge value via
 * {@link CB_STATE_MAP} (0=closed, 1=open, 2=half-open). Unknown states are
 * skipped so an unexpected value cannot corrupt the exported metric.
 *
 * @param circuits Map of service name → circuit breaker instance.
 */
export function updateCircuitBreakerMetrics(circuits: Map<string, { getState(): string }>): void {
  for (const [service, breaker] of circuits.entries()) {
    const state = breaker.getState();
    const value = CB_STATE_MAP[state];
    if (value === undefined) {
      continue;
    }
    circuitBreakerState.set({ service }, value);
  }
}

// ─── Async Pipeline metrics ───────────────────────────────────────────────────

/** Current number of waiting jobs per queue (sampled when jobs are enqueued). */
export const asyncPipelineQueueDepth = new Gauge({
  name: 'async_pipeline_queue_depth',
  help: 'Number of waiting jobs in the async pipeline queue',
  labelNames: ['queue'],
  registers: [register],
});

/** End-to-end processing time for async pipeline jobs. */
export const asyncPipelineJobDuration = new Histogram({
  name: 'async_pipeline_job_duration_seconds',
  help: 'Processing time for async pipeline jobs',
  labelNames: ['queue', 'job'],
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
  registers: [register],
});

/**
 * Jobs handed to the async pipeline. asyncPipeline.ts has always imported this
 * and the dropped counter below; without them, the `.inc()` after a successful
 * enqueue threw, which sent enqueueAudit into its catch and ran the sync
 * fallback too, so a queued audit entry was also written a second time.
 */
export const asyncPipelineEnqueueCounter = new Counter({
  name: 'async_pipeline_enqueued_total',
  help: 'Total number of jobs enqueued on the async pipeline',
  labelNames: ['queue', 'job'],
  registers: [register],
});

/** Jobs that could not be enqueued (Redis down, backpressure) and fell back or were dropped. */
export const asyncPipelineDroppedCounter = new Counter({
  name: 'async_pipeline_dropped_total',
  help: 'Total number of async pipeline jobs dropped or run through the sync fallback',
  labelNames: ['queue', 'job'],
  registers: [register],
});

/** Cumulative count of async pipeline job failures. */
export const asyncPipelineFailureCounter = new Counter({
  name: 'async_pipeline_failures_total',
  help: 'Total number of async pipeline job failures',
  labelNames: ['queue', 'job'],
  registers: [register],
});

// #1053 — surface audit log insert failures (see services/auditLog.ts)
export const auditLogInsertFailureCounter = new Counter({
  name: "audit_log_insert_failures_total",
  help: "Number of failed INSERTs into audit_log_entries / audit_log_checkpoints",
  registers: [register],
});

// ─── Webhook delivery and job queue metrics (#1254, #1257) ─────────────────

export const webhookDeliveriesTotal = new Counter({
  name: 'webhook_deliveries_total',
  help: 'Webhook deliveries by final or interim outcome: delivered, retry_scheduled, dead_lettered',
  labelNames: ['event', 'outcome'],
  registers: [register],
});

export const webhookDeliveryAttemptsTotal = new Counter({
  name: 'webhook_delivery_attempts_total',
  help: 'Individual webhook HTTP attempts by result (success or failure)',
  labelNames: ['result'],
  registers: [register],
});

export const webhookDeliveryAttemptNumber = new Histogram({
  name: 'webhook_delivery_attempt_number',
  help: 'Attempt number (1 = first try) at which a delivery succeeded or was dead-lettered; shows retry depth',
  labelNames: ['outcome'],
  buckets: [1, 2, 3, 4],
  registers: [register],
});

export const webhookDeliveryDuration = new Histogram({
  name: 'webhook_delivery_duration_seconds',
  help: 'Duration of one webhook HTTP attempt in seconds',
  labelNames: ['result'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register],
});

let webhookDlqSizeSource: (() => Promise<number>) | undefined;

/** Lets the webhook service report its dead letter queue size on each scrape. */
export function setWebhookDlqSizeSource(source: () => Promise<number>): void {
  webhookDlqSizeSource = source;
}

export const webhookDlqEntries = new Gauge({
  name: 'webhook_dlq_entries',
  help: 'Webhook deliveries currently in the dead letter queue',
  registers: [register],
  async collect() {
    if (!webhookDlqSizeSource) return;
    try {
      this.set(await webhookDlqSizeSource());
    } catch {
      // Leave the last value; a failed store read must not break /metrics.
    }
  },
});

export interface QueueStatsSample {
  queue: string;
  waiting: number;
  active: number;
  failed: number;
  delayed: number;
  /** Enqueue time (epoch ms) of the oldest waiting job, if any. */
  oldestWaitingTimestamp?: number;
}

let queueStatsSource: (() => Promise<QueueStatsSample[]>) | undefined;

/** Lets the job layer report BullMQ queue stats on each scrape. */
export function setQueueStatsSource(source: () => Promise<QueueStatsSample[]>): void {
  queueStatsSource = source;
}

// prom-client runs every metric's collect() in parallel during one scrape, so
// both queue gauges share a single read of the queues per scrape.
let queueStatsInFlight: { at: number; samples: Promise<QueueStatsSample[] | undefined> } | undefined;

function queueStatsForScrape(): Promise<QueueStatsSample[] | undefined> {
  if (!queueStatsSource) return Promise.resolve(undefined);
  const now = Date.now();
  if (!queueStatsInFlight || now - queueStatsInFlight.at > 1000) {
    // Redis unreachable: resolve undefined and keep the last values.
    queueStatsInFlight = { at: now, samples: queueStatsSource().catch(() => undefined) };
  }
  return queueStatsInFlight.samples;
}

export const bullmqQueueJobs = new Gauge({
  name: 'bullmq_queue_jobs',
  help: 'BullMQ jobs per queue and state (waiting, active, failed, delayed)',
  labelNames: ['queue', 'state'],
  registers: [register],
  async collect() {
    const samples = await queueStatsForScrape();
    for (const s of samples ?? []) {
      for (const state of ['waiting', 'active', 'failed', 'delayed'] as const) {
        this.set({ queue: s.queue, state }, s[state]);
      }
    }
  },
});

export const bullmqOldestWaitingAge = new Gauge({
  name: 'bullmq_queue_oldest_waiting_job_age_seconds',
  help: 'Age in seconds of the oldest waiting job per BullMQ queue (0 when the queue is empty)',
  labelNames: ['queue'],
  registers: [register],
  async collect() {
    const samples = await queueStatsForScrape();
    const now = Date.now();
    for (const s of samples ?? []) {
      this.set(
        { queue: s.queue },
        s.oldestWaitingTimestamp ? Math.max(0, (now - s.oldestWaitingTimestamp) / 1000) : 0,
      );
    }
  },
});
