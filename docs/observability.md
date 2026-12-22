# Observability: OpenTelemetry metrics and Server-Timing

## OpenTelemetry metrics (#1188)

The API exports metrics over OTLP/HTTP to the same collector as its traces
(`OTEL_EXPORTER_OTLP_ENDPOINT`, with `/v1/traces` swapped for `/v1/metrics`, or
`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`). The existing Prometheus `/metrics`
endpoint is unchanged; both are fed by the same measurements, with the same
labels and histogram buckets.

| OTel instrument | Type | Unit | Attributes | Prometheus series (after the collector's Prometheus exporter) |
|---|---|---|---|---|
| `http_requests` | counter | `{request}` | `method`, `path`, `status` | `http_requests_total` |
| `http_request_duration` | histogram, buckets 5ms…5s | `s` | `method`, `path`, `status` | `http_request_duration_seconds` |
| `async_pipeline_queue_depth` | gauge | `{job}` | `queue` | `async_pipeline_queue_depth` |

The OTel names leave out the `_total` and `_seconds` suffixes on purpose:
the collector's Prometheus exporter adds them from the instrument type and
unit (with `add_metric_suffixes`, its default), so dashboards and alerts built
on the Prometheus names keep working whichever path the data takes. Leave
`resource_to_telemetry_conversion` off if you scrape both, or the series
gain resource labels.

| Variable | Default | |
|---|---|---|
| `OTEL_ENABLED` | `true` | `false` turns off traces **and** metrics |
| `OTEL_METRICS_ENABLED` | `true` | `false` turns off metrics only |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | trace endpoint with `/v1/metrics` | |
| `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | ms between exports |

When disabled, no meter provider is registered: the instruments are the
OpenTelemetry API's no-ops and recording costs nothing. Metrics are also off
under `NODE_ENV=test`.

## Server-Timing header (#1192)

Every response carries a [`Server-Timing`](https://www.w3.org/TR/server-timing/)
header showing where the time went. Browser dev tools show it in the network
panel's Timing tab.

```
Server-Timing: cache;dur=1.2;desc="2 lookups", rpc;dur=84.0;desc="1 call", handler;dur=91.7
```

| Metric | Measures |
|---|---|
| `cache` | total time in Redis cache lookups (`cacheGet`, `swrGet`) and how many |
| `rpc` | total time in Soroban RPC calls (`rpcPool.execute`, failover included) and how many. Overlapping calls are summed, so this can exceed `handler` |
| `handler` | from the first middleware to the response headers |

Only these fixed names, durations and counts are ever emitted: no hostnames,
URLs, RPC provider names or cache keys.

| Variable | Default |
|---|---|
| `SERVER_TIMING_ENABLED` | on everywhere except `NODE_ENV=production`; `true`/`false` overrides |

Timings flow through `AsyncLocalStorage`, so concurrent requests never mix.
