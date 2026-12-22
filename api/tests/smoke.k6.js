// k6 smoke test (#1252). Hits endpoints that need only the API, Postgres and
// Redis, not a live Soroban RPC, so it runs against a compose-started stack in
// CI. performance.k6.js remains the full load test (it calls /quote).
//
//   k6 run api/tests/smoke.k6.js                      # PR profile, ~1 min
//   K6_PROFILE=nightly k6 run api/tests/smoke.k6.js   # longer, more VUs
import http from 'k6/http';
import { check, group, sleep } from 'k6';

const BASE_URL = __ENV.API_BASE_URL || 'http://localhost:3001';
const API_KEY = __ENV.API_KEY || 'k6-smoke-key';
const PROFILE = __ENV.K6_PROFILE || 'pr';

const profiles = {
  // Under a minute: keeps the PR job well inside its 5-minute budget.
  pr: [
    { duration: '10s', target: 5 },
    { duration: '30s', target: 5 },
    { duration: '10s', target: 0 },
  ],
  nightly: [
    { duration: '1m', target: 25 },
    { duration: '8m', target: 25 },
    { duration: '1m', target: 0 },
  ],
};

export const options = {
  stages: profiles[PROFILE] ?? profiles.pr,
  // Any breached threshold makes k6 exit non-zero, which fails the job.
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{endpoint:live}': ['p(95)<100'],
    'http_req_duration{endpoint:health}': ['p(95)<500'],
    'http_req_duration{endpoint:openapi}': ['p(95)<500'],
    checks: ['rate>0.99'],
  },
};

export default function () {
  const headers = { 'X-API-Key': API_KEY, Accept: 'application/json' };

  group('liveness', () => {
    const res = http.get(`${BASE_URL}/health/live`, { tags: { endpoint: 'live' } });
    check(res, { 'live is 200': (r) => r.status === 200 });
  });

  group('health', () => {
    // 200 = healthy or degraded; only 503 (unhealthy) fails.
    const res = http.get(`${BASE_URL}/health`, { headers, tags: { endpoint: 'health' } });
    check(res, {
      'health is not 503': (r) => r.status === 200,
      'health reports a status': (r) => {
        try {
          return typeof r.json('status') === 'string';
        } catch {
          return false;
        }
      },
    });
  });

  group('openapi', () => {
    const res = http.get(`${BASE_URL}/api/openapi.json`, { headers, tags: { endpoint: 'openapi' } });
    check(res, { 'openapi is 200': (r) => r.status === 200 });
  });

  sleep(1);
}

export function handleSummary(data) {
  return {
    'k6-summary.json': JSON.stringify(data, null, 2),
    stdout: `\nk6 ${PROFILE}: ${data.metrics.http_reqs?.values.count ?? 0} requests, ` +
      `p95 ${Math.round(data.metrics.http_req_duration?.values['p(95)'] ?? 0)}ms, ` +
      `failed ${((data.metrics.http_req_failed?.values.rate ?? 0) * 100).toFixed(2)}%\n`,
  };
}
