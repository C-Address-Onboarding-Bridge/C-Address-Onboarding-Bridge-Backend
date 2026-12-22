# API load balancer

`infrastructure/alb.tf` defines an internet-facing Application Load Balancer
for the API (#1242):

- **HTTPS listener** on 443 with the ACM certificate in `alb_certificate_arn`
  and the `ELBSecurityPolicy-TLS13-1-2-2021-06` policy (TLS 1.2 and 1.3 only).
- **HTTP redirect:** port 80 answers every request with a 301 to HTTPS.
- **Target group** of type `ip` (ECS awsvpc tasks) on `api_container_port`
  (3001). The health check path is `alb_health_check_path`, default
  `/health`: 200 when healthy or degraded, 503 when a hard dependency is down,
  so a task that cannot reach its database is taken out of rotation. Use
  `/health/live` to check only that the process is up.
- **Access logs** to the private bucket `c-address-alb-logs-<env>` (SSE-S3,
  public access blocked, expiry after `alb_log_retention_days`, default 90).
- Invalid HTTP headers are dropped; deletion protection is on in production.

## Enabling it

It is off by default so existing plans need no new inputs. Per environment, set:

```hcl
alb_enabled         = true
vpc_id              = "vpc-..."
vpc_cidr            = "10.0.0.0/16"
public_subnet_ids   = ["subnet-...", "subnet-..."]   # two or more AZs
alb_certificate_arn = "arn:aws:acm:us-east-1:...:certificate/..."
# optional
alb_health_check_path = "/health"
alb_ingress_cidrs     = ["0.0.0.0/0"]
```

Then register the API ECS service with the `alb_target_group_arn` output and
point DNS (or the CloudFront origin, `cdn_api_origin_domain`) at
`alb_dns_name`. The API's tasks must allow inbound `api_container_port` from
the ALB security group.
