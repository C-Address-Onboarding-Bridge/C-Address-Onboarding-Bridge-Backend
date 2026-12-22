# Grafana dashboards

Dashboards live in `monitoring/grafana/dashboards/` and are provisioned
automatically: the observability stack mounts that directory into Grafana
(`docker-compose.observability.yml`), so a new JSON file shows up in the
*C-Address Bridge* folder within 30 seconds, no import needed.

## Webhooks & Queues (`cab-webhooks-queues`)

Added in #1257 for webhook delivery and background job health.

| Row | Panel | Metric |
| --- | --- | --- |
| Webhook delivery | Delivery success rate | `webhook_delivery_attempts_total{result}` |
| | DLQ entries | `webhook_dlq_entries` (thresholds at 10 and 100, matching the alerts) |
| | Delivery outcomes | `webhook_deliveries_total{outcome}`: delivered, retry_scheduled, dead_lettered |
| | Attempt results | `webhook_delivery_attempts_total{result}` |
| | Retry depth | `webhook_delivery_attempt_number` p50/p95 for delivered webhooks |
| | Attempt latency | `webhook_delivery_duration_seconds` p95 by result |
| | DLQ size over time | `webhook_dlq_entries` |
| Job queues | Oldest waiting job age | `bullmq_queue_oldest_waiting_job_age_seconds{queue}` (per-queue latency) |
| | Waiting jobs | `bullmq_queue_jobs{state="waiting"}` |
| | Active and delayed jobs | `bullmq_queue_jobs{state=~"active\|delayed"}` |
| | Failed jobs | `bullmq_queue_jobs{state="failed"}` |
| | Job duration p95 | `async_pipeline_job_duration_seconds` |

The `queue` variable filters the queue row. The `datasource` variable picks
the Prometheus datasource, so the dashboard works both provisioned and
imported by hand.

Related alerts and runbooks: [webhook DLQ](runbooks/webhook-dlq.md),
[queue backlog](runbooks/queue-backlog.md).
