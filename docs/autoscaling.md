# Autoscaling

`infrastructure/autoscaling.tf` scales the API and worker ECS services with
target tracking (#1243).

| Service | Policies | Default target |
| --- | --- | --- |
| API | average CPU; ALB requests per target (when the ALB is enabled) | 60% CPU; 1000 requests per task per minute |
| Worker | average CPU | 70% CPU |

With two policies, ECS scales out when either is above target and scales in
only when both are below it.

## Per-environment limits

`api_capacity` and `worker_capacity` are maps of `{ min, max }` keyed by
environment, with a `default` entry for unlisted environments:

| Environment | API min–max | Worker min–max |
| --- | --- | --- |
| dev | 1–2 | 1–1 |
| staging | 1–4 | 1–3 |
| production | 2–10 | 1–6 |

Override them in the environment's variables. Autoscaling for a service is
created only when its name is set (`api_service_name`,
`worker_service_name`), so the file is inert until the ECS services exist.

## Scale-in protection

Scale-out is fast (60 s cooldown for the API) so funding bursts get capacity
quickly; scale-in is slow (300 s for the API, 600 s for workers) to avoid
flapping.

Removing a task must never drop work:

- **API tasks** are drained by the ALB first: the target group's
  deregistration delay (30 s) lets in-flight requests finish, and the API's
  graceful shutdown handles SIGTERM.
- **Worker tasks** finish their current job on SIGTERM before exiting. For
  jobs longer than the ECS stop timeout, set the task definition's
  `stopTimeout` (up to 120 s), or have the worker call the ECS
  task scale-in protection endpoint
  (`PUT $ECS_AGENT_URI/task-protection/v1/state` with `{"ProtectionEnabled": true}`)
  while a job runs and clear it afterwards. A protected task is never chosen
  for scale-in.
- To freeze capacity during an incident or a release, set
  `suspended_state` on the scalable target, or temporarily raise `min`.

## Load testing

Validate the policies against staging with the existing k6 script before
relying on them in production:

```sh
API_BASE_URL=https://<staging-api> API_KEY_PREFIX=<prefix> \
  K6_TARGET_VUS=200 K6_STEADY_SECONDS=15m \
  k6 run api/tests/performance.k6.js
```

Watch the service's desired and running counts and the
`ECSServiceAverageCPUUtilization` / `RequestCountPerTarget` metrics in
CloudWatch. Expected behaviour: scale-out within a few minutes of the ramp,
the k6 thresholds (p95 < 500 ms, < 1% errors) holding after the new tasks
are healthy, and scale-in back to `min` about 5–10 minutes after the test.
Record the numbers in the PR that changes any target or limit.
