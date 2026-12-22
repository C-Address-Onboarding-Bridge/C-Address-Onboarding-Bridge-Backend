# Runbook: TLS certificate expiry

**Alerts:** `TLSCertificateExpiringSoon` (warning, under 21 days), `TLSCertificateExpiryCritical` (critical, under 7 days)
**Rules:** `monitoring/prometheus/rules/queues-webhooks-certs.yaml`

## How it is measured

The blackbox exporter (`docker-compose.observability.yml`, config
`infrastructure/observability/blackbox.yml`) connects to each endpoint in the
`tls-expiry` scrape job in `infrastructure/observability/prometheus.yml` every
5 minutes and reports `probe_ssl_earliest_cert_expiry`. **Keep that target
list in step with the public HTTPS endpoints** (API, CDN aliases).

21 days leaves three weekly chances to fix a failed automatic renewal before
the critical alert at 7 days.

## Triage

1. Which host? The `instance` label is the probed URL.
2. ACM certificates (CloudFront, ALB) renew automatically only while DNS
   validation records exist. Check the certificate in ACM: status
   *Pending validation* means the CNAME validation record is missing.
3. Let's Encrypt or other: check the renewal job's logs.
4. After renewal, the alert resolves on the next probe (up to 5 minutes).
   Check by hand: `echo | openssl s_client -connect <host>:443 -servername <host> 2>/dev/null | openssl x509 -noout -enddate`.
