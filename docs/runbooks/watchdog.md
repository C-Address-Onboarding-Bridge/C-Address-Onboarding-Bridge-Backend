# Runbook: Watchdog (dead man's switch)

**Alert:** `Watchdog` · **Severity:** none · **Rule:** `monitoring/prometheus/rules/watchdog.yaml`

## What it is

`Watchdog` is always firing (`expr: vector(1)`). Alertmanager sends it to the
`heartbeat` receiver once a minute and nowhere else. An external heartbeat
service expects that ping. If pings stop, the heartbeat service alerts the
on-call rotation, because one of these is broken:

- Prometheus is down or not evaluating rules,
- Alertmanager is down, or Prometheus cannot reach it,
- Alertmanager cannot reach the internet.

Any of these would otherwise silence every other alert.

## Routing it to a heartbeat service

1. Create a heartbeat check that expects a ping at least every 5 minutes
   (grace period about 5 minutes), for example:
   - healthchecks.io: a check with period 1 min, grace 5 min; use its ping URL.
   - PagerDuty: an inbound heartbeat / "dead man's snitch" integration.
   - Opsgenie: a heartbeat; ping `https://api.opsgenie.com/v2/heartbeats/<name>/ping`
     (needs an `Authorization: GenieKey ...` header, so put a small proxy or
     use the Opsgenie Alertmanager integration instead).
2. Write the ping URL, alone, to a file mounted into Alertmanager at
   `/etc/alertmanager/secrets/heartbeat_url`. Alertmanager does not expand
   `${VAR}`, so the URL is read from the file (`url_file`).
3. Point the heartbeat service's own alert at the on-call rotation (PagerDuty,
   phone), not at Slack routed through this Alertmanager.

Check routing without sending anything:

```sh
docker run --rm --entrypoint amtool -v "$PWD/monitoring/alertmanager:/a:ro" \
  prom/alertmanager:v0.27.0 config routes test --config.file=/a/alertmanager.yaml \
  alertname=Watchdog severity=none
# → heartbeat
```

## When the heartbeat service pages

1. **Prometheus:** open `http://<prometheus>:9090/alerts`. `Watchdog` should
   be *firing*. If the page does not load, restart Prometheus and check its
   logs (`docker compose logs prometheus`). If `Watchdog` is missing, the rules
   directory is not mounted (`/etc/prometheus/rules`).
2. **Prometheus → Alertmanager:** `http://<prometheus>:9090/api/v1/alertmanagers`
   must list Alertmanager as active.
3. **Alertmanager:** `http://<alertmanager>:9093/#/alerts` should show
   `Watchdog`. Check `docker compose logs alertmanager` for webhook errors to
   the heartbeat URL (DNS, egress firewall, expired URL).
4. Once pings resume, the heartbeat service resolves on its own.

## When `Watchdog` shows up somewhere else

It should never reach Slack, email or PagerDuty directly. If it does, the
`alertname = "Watchdog"` route at the top of `monitoring/alertmanager/alertmanager.yaml`
was moved below a route with `continue: false`, or removed. Put it back first.
