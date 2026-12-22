# Prometheus Scrape Authentication

Prometheus scrapes `/metrics` using a dedicated API key with only the
`metrics:read` scope. Create the key through the API key management endpoint
using an existing key authorized for `admin:keys`:

```sh
curl -sS -X POST http://localhost:3001/api/v1/keys \
  -H "X-API-Key: $ADMIN_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"name":"prometheus-scrape","scopes":["metrics:read"]}'
```

The response includes `rawKey` once. Store that value by itself in a file
outside the repository, for example `/secure/prometheus-scrape-key`, and set
`PROMETHEUS_SCRAPE_API_KEY_FILE` to that file's path in the environment used by
Docker Compose. Restrict access to the file and do not commit it.

Start the stack with both compose files:

```sh
docker compose -f docker-compose.yml -f docker-compose.observability.yml up -d
```

Confirm the scrape is healthy:

```sh
curl -fsS 'http://localhost:9090/api/v1/targets' \
  | jq -e '.data.activeTargets[] | select(.labels.job == "c-address-bridge" and .health == "up")'
```

## Where the config lives

There is one copy of each piece (#1256):

| What | File | Mounted at |
| --- | --- | --- |
| Prometheus config | `infrastructure/observability/prometheus.yml` | `/etc/prometheus/prometheus.yml` |
| Alert rules | `monitoring/prometheus/rules/*.yaml` | `/etc/prometheus/rules/` |
| Grafana dashboards | `monitoring/grafana/dashboards/*.json` | `/var/lib/grafana/dashboards-monitoring` |
| Grafana provisioning | `infrastructure/observability/grafana/provisioning/` | `/etc/grafana/provisioning` |

Add new alert rules as a file in `monitoring/prometheus/rules/` (Prometheus
loads `*.yaml` from there) and new dashboards in `monitoring/grafana/dashboards/`.
CI (`.github/workflows/dashboards.yml`, `scripts/check-dashboard-uids.mjs`)
fails if two dashboards share a uid, a title or a file name.

## Metrics to traces (exemplars)

`http_request_duration_seconds` records an exemplar on each bucket carrying
the `trace_id` of a recent request (#1255). In Grafana, the **Request
Latency** panel on *System Health* shows them as dots; clicking one opens the
trace in Jaeger.

How it fits together:

- The API reads the active OpenTelemetry span at the start of each request
  and attaches its trace id only when the trace is sampled
  (`OTEL_TRACE_SAMPLE_RATIO`), so every exemplar points at a trace Jaeger has.
- `/metrics` is served in the OpenMetrics format, the only format that can
  carry exemplars. Prometheus negotiates it automatically.
- Prometheus runs with `--enable-feature=exemplar-storage`.
- The Grafana Prometheus datasource maps the `trace_id` exemplar label to the
  Jaeger datasource (`exemplarTraceIdDestinations`).

To check: `curl -H "Authorization: Bearer $KEY" localhost:3001/metrics | grep 'trace_id'`
shows lines such as
`http_request_duration_seconds_bucket{...,le="0.1"} 12 # {trace_id="4bf9..."} 0.07 1734...`.
With tracing disabled or a request unsampled, buckets simply have no exemplar.
