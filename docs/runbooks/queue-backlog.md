# Runbook: Queue backlog

**Alerts:** `QueueBacklogStale` (warning), `QueueBacklogCritical` (critical)
**Rules:** `monitoring/prometheus/rules/queues-webhooks-certs.yaml` · **Dashboard:** *Webhooks & Queues*

## Thresholds

| Alert | Condition | Why |
| --- | --- | --- |
| `QueueBacklogStale` | oldest waiting job in a queue older than 5 min, for 10 min | Jobs normally start within seconds. |
| `QueueBacklogCritical` | older than 15 min, for 5 min | Webhook retries and audit log writes are now late. |

The metric is `bullmq_queue_oldest_waiting_job_age_seconds{queue}`, with job
counts per state in `bullmq_queue_jobs{queue,state}`.

## Triage

1. Which queue? (`queue` label: `webhook-retry`, `async-critical`,
   `async-pipeline`, `metrics-compute`, `cache-warmup`.)
2. Are workers running? The worker process runs only with `JOBS_ENABLED=true`.
   Check its logs and restarts. `bullmq_queue_jobs{state="active"}` at 0 with
   waiting jobs means no worker is consuming.
3. Is Redis healthy? Check memory, `maxmemory-policy` (must be `noeviction`
   for BullMQ) and latency.
4. Failing jobs? A rising `bullmq_queue_jobs{state="failed"}` points at a bad
   job or a dependency down (database for `async-critical`, receivers for
   `webhook-retry`).
5. Scale workers up if they are healthy but saturated.
