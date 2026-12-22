import { describe, it, expect, beforeAll } from 'vitest';

process.env.NODE_ENV = 'test';

import { register, httpRequestCounter, observeHttpRequestDuration, activeRequestsGauge, circuitBreakerState, updateCircuitBreakerMetrics } from '../services/metrics';

describe('metrics service', () => {
  it('register has default metrics', async () => {
    const output = await register.metrics();
    expect(typeof output).toBe('string');
    expect(output.length).toBeGreaterThan(0);
  });

  it('httpRequestCounter is a counter', async () => {
    httpRequestCounter.inc({ method: 'GET', path: '/health', status: '200' });
    const output = await register.metrics();
    expect(output).toContain('http_requests_total');
  });

  it('httpRequestDuration tracks latency buckets', async () => {
    observeHttpRequestDuration({ method: 'GET', path: '/health', status: '200' }, 0.05);
    const output = await register.metrics();
    expect(output).toContain('http_request_duration_seconds');
  });

  it('httpRequestDuration attaches a trace id exemplar in OpenMetrics output', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    observeHttpRequestDuration({ method: 'GET', path: '/exemplar', status: '200' }, 0.07, traceId);
    expect(register.contentType).toContain('application/openmetrics-text');
    const output = await register.metrics();
    expect(output).toContain(`# {trace_id="${traceId}"} 0.07`);
  });

  it('activeRequestsGauge can be incremented and decremented', async () => {
    activeRequestsGauge.inc();
    activeRequestsGauge.dec();
    const output = await register.metrics();
    expect(output).toContain('http_active_requests');
  });

  it('circuitBreakerState gauge works', async () => {
    circuitBreakerState.set({ service: 'soroban' }, 0);
    const output = await register.metrics();
    expect(output).toContain('circuit_breaker_state');
  });

  it('updateCircuitBreakerMetrics exports breaker state to the gauge', async () => {
    updateCircuitBreakerMetrics();
    const output = await register.metrics();
    expect(output).toContain('circuit_breaker_state');
  });

  it('register serves OpenMetrics so exemplars are exported (#1255)', () => {
    expect(register.contentType).toContain('application/openmetrics-text');
  });
});
