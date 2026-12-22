// OpenTelemetry metrics (#1188).
import { afterEach, describe, expect, it } from 'vitest';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import {
  HTTP_DURATION_BUCKETS,
  buildMetricReader,
  otelMetricsEnabled,
  otlpMetricsEndpoint,
  recordHttpRequest,
  recordQueueDepth,
  useMeterForTests,
} from '../observability/otelMetrics';
import { httpRequestDuration } from '../services/metrics';

async function collect() {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  const provider = new MeterProvider({ readers: [reader] });
  useMeterForTests(provider.getMeter('bridge-api'));
  return {
    async flush() {
      await reader.forceFlush();
      const metrics = exporter.getMetrics().flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics));
      return Object.fromEntries(metrics.map((m) => [m.descriptor.name, m]));
    },
    shutdown: () => provider.shutdown(),
  };
}

describe('OpenTelemetry metrics', () => {
  afterEach(() => useMeterForTests(null));

  it('records request counts, latency and queue depth with the Prometheus labels', async () => {
    const c = await collect();
    const attrs = { method: 'POST', path: '/api/v2/fund', status: '201' };
    recordHttpRequest(attrs, 0.02);
    recordHttpRequest(attrs, 0.3);
    recordHttpRequest({ ...attrs, status: '400' }, 0.004);
    recordQueueDepth('async-pipeline', 7);
    const m = await c.flush();

    const req = m.http_requests!;
    expect(req.descriptor.unit).toBe('{request}');
    const counts = Object.fromEntries(req.dataPoints.map((d) => [d.attributes.status as string, d.value]));
    expect(counts).toEqual({ '201': 2, '400': 1 });
    expect(req.dataPoints[0]!.attributes).toMatchObject({ method: 'POST', path: '/api/v2/fund' });

    const dur = m.http_request_duration!;
    expect(dur.descriptor.unit).toBe('s');
    const ok = dur.dataPoints.find((d) => d.attributes.status === '201')!.value as { count: number; sum: number; buckets: { boundaries: number[] } };
    expect(ok.count).toBe(2);
    expect(ok.sum).toBeCloseTo(0.32);
    expect(ok.buckets.boundaries).toEqual(HTTP_DURATION_BUCKETS);

    expect(m.async_pipeline_queue_depth!.dataPoints[0]).toMatchObject({ value: 7, attributes: { queue: 'async-pipeline' } });
    await c.shutdown();
  });

  it('names map onto the Prometheus series once the collector adds unit/type suffixes', () => {
    // Prometheus exporter: counter + "_total", unit "s" → "_seconds".
    expect('http_requests' + '_total').toBe('http_requests_total');
    expect('http_request_duration' + '_seconds').toBe((httpRequestDuration as unknown as { name: string }).name);
    expect(HTTP_DURATION_BUCKETS).toEqual((httpRequestDuration as unknown as { upperBounds: number[] }).upperBounds);
  });

  it('is disabled by OTEL_ENABLED=false or OTEL_METRICS_ENABLED=false: no reader, recording is a no-op', () => {
    expect(otelMetricsEnabled({ NODE_ENV: 'production' })).toBe(true);
    expect(otelMetricsEnabled({ NODE_ENV: 'production', OTEL_ENABLED: 'false' })).toBe(false);
    expect(otelMetricsEnabled({ NODE_ENV: 'production', OTEL_METRICS_ENABLED: 'false' })).toBe(false);
    expect(buildMetricReader({ OTEL_ENABLED: 'false' })).toBeUndefined();
    // Global meter is the API no-op until NodeSDK registers a provider.
    expect(() => {
      recordHttpRequest({ method: 'GET', path: '/x', status: '200' }, 0.1);
      recordQueueDepth('q', 1);
    }).not.toThrow();
  });

  it('exports to the same collector as traces', () => {
    expect(otlpMetricsEndpoint({})).toBe('http://localhost:4318/v1/metrics');
    expect(otlpMetricsEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318/v1/traces' })).toBe('http://otel-collector:4318/v1/metrics');
    expect(otlpMetricsEndpoint({ OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://m:4318/v1/metrics' })).toBe('http://m:4318/v1/metrics');
    expect(buildMetricReader({ NODE_ENV: 'production' })).toBeInstanceOf(PeriodicExportingMetricReader);
  });
});
