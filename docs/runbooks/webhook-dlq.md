# Runbook: Webhook DLQ growth

**Alerts:** `WebhookDLQGrowing` (warning), `WebhookDLQLarge` (critical)
**Rules:** `monitoring/prometheus/rules/queues-webhooks-certs.yaml` · **Dashboard:** *Webhooks & Queues*

## Thresholds

| Alert | Condition | Why |
| --- | --- | --- |
| `WebhookDLQGrowing` | `webhook_dlq_entries` grew by more than 10 in 1 h, for 10 min | Retries take about 6 minutes (10 s + 60 s + 300 s), so a steady stream of new DLQ entries means a receiver or our egress is failing, not a single blip. |
| `WebhookDLQLarge` | more than 100 entries for 15 min | Past what a merchant can reconcile by hand; events are being lost to them. |

## Triage

1. Open *Webhooks & Queues* in Grafana. Check **Delivery outcomes** and
   **Attempt results**: are all deliveries failing, or one event type?
2. List the DLQ (needs an `admin:keys` key):
   ```sh
   curl -sS -H "X-API-Key: $ADMIN_API_KEY" https://<api>/api/v1/webhooks/dlq | jq '.[] | {id, event, url: .registration.url, failedAt, last: .attempts[-1]}'
   ```
   Group by `url`. One URL means one receiver is down; every URL means the
   problem is on our side (egress, DNS, the SSRF guard, signing).
3. **One receiver:** contact the merchant. Their endpoint must return 2xx
   within the delivery timeout.
4. **All receivers:** check API logs for `webhook delivery failed` and the
   `error` field (timeouts, DNS failures, `blocked address`). Check outbound
   network policy and NAT.
5. Once fixed, redeliver from the DLQ through the webhook admin API and watch
   `webhook_dlq_entries` fall.

## Metrics

- `webhook_dlq_entries`: current DLQ size, read from the store on each scrape.
- `webhook_deliveries_total{event,outcome}`: `delivered`, `retry_scheduled`, `dead_lettered`.
- `webhook_delivery_attempts_total{result}` and `webhook_delivery_duration_seconds{result}`.
- `webhook_delivery_attempt_number{outcome}`: attempt at which a delivery finished (retry depth).
