import { metrics, type Counter, type Gauge, type Histogram, type Meter } from '@opentelemetry/api';
import { PeriodicExportingMetricReader, type IMetricReader } from '@opentelemetry/sdk-metrics';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';

/**
 * OpenTelemetry metrics (#1188), exported over OTLP to the same collector as
 * traces. The instruments mirror the Prometheus metrics in
 * services/metrics.ts: same names once the collector's Prometheus exporter
 * adds its unit/type suffixes, same attributes, same histogram buckets.
 *
 * | OTel instrument              | unit      | Prometheus name                     |
 * |------------------------------|-----------|-------------------------------------|
 * | http_requests (counter)      | {request} | http_requests_total                 |
 * | http_request_duration (hist) | s         | http_request_duration_seconds       |
 * | async_pipeline_queue_depth   | {job}     | async_pipeline_queue_depth          |
 *
 * Off when OTEL_ENABLED=false (as for traces) or OTEL_METRICS_ENABLED=false:
 * no reader is registered, the global meter stays the API's no-op meter, and
 * recording costs nothing.
 */
export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5];

export function otelMetricsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OTEL_ENABLED !== 'false' && env.OTEL_METRICS_ENABLED !== 'false' && env.NODE_ENV !== 'test';
}

/** OTLP/HTTP metrics endpoint: explicit, or the trace endpoint's /v1/metrics sibling. */
export function otlpMetricsEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT) return env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
  const traces = env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318/v1/traces';
  return traces.replace(/\/v1\/traces\/?$/, '') + '/v1/metrics';
}

/** The reader NodeSDK should export through, or undefined when metrics are off. */
export function buildMetricReader(env: NodeJS.ProcessEnv = process.env): IMetricReader | undefined {
  if (!otelMetricsEnabled(env)) return undefined;
  return new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter({ url: otlpMetricsEndpoint(env) }),
    exportIntervalMillis: parseInt(env.OTEL_METRIC_EXPORT_INTERVAL || '60000', 10),
  });
}

interface Instruments {
  requests: Counter;
  duration: Histogram;
  queueDepth: Gauge;
}

let instruments: Instruments | null = null;
let meterOverride: Meter | null = null;

// Created on first use, not at import: the metrics API has no proxy provider,
// so a meter taken before NodeSDK starts would stay a no-op forever.
function get(): Instruments {
  if (instruments) return instruments;
  const meter = meterOverride ?? metrics.getMeter('bridge-api');
  instruments = {
    requests: meter.createCounter('http_requests', { description: 'Total HTTP requests', unit: '{request}' }),
    duration: meter.createHistogram('http_request_duration', {
      description: 'HTTP request duration in seconds',
      unit: 's',
      advice: { explicitBucketBoundaries: HTTP_DURATION_BUCKETS },
    }),
    queueDepth: meter.createGauge('async_pipeline_queue_depth', {
      description: 'Number of waiting jobs in the async pipeline queue',
      unit: '{job}',
    }),
  };
  return instruments;
}

/** For tests: record into this meter instead of the global one. */
export function useMeterForTests(meter: Meter | null): void {
  meterOverride = meter;
  instruments = null;
}

export function recordHttpRequest(attrs: { method: string; path: string; status: string }, seconds: number): void {
  const i = get();
  i.requests.add(1, attrs);
  i.duration.record(seconds, attrs);
}

export function recordQueueDepth(queue: string, depth: number): void {
  get().queueDepth.record(depth, { queue });
}
