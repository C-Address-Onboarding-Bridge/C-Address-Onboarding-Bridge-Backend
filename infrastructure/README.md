# Infrastructure

Terraform configuration for the C-Address Onboarding Bridge backend.

## Per-environment initialization

Remote state is keyed per environment to prevent cross-environment state
collisions. Initialize Terraform for a specific environment using
`-backend-config`:

```bash
# Development
terraform init -backend-config=env/dev.backend.hcl

# Staging
terraform init -backend-config=env/staging.backend.hcl

# Production
terraform init -backend-config=env/production.backend.hcl
```

After initialization, plan and apply as usual:

```bash
terraform plan -var environment=<env>
terraform apply -var environment=<env>
```

## Network topology

The VPC, public/private subnets and least-privilege security groups are
defined in `network.tf`; see [docs/network-topology.md](../docs/network-topology.md)
for the diagram and the reachability rules (database and Redis are only
reachable from the API service security group inside the private subnets).

## Backend configuration

The S3 backend (`infrastructure/main.tf`) defines the bucket, region,
DynamoDB locking table, and encryption. The `key` is intentionally
omitted and supplied per environment via `-backend-config` so that each
environment (dev, staging, production) uses its own state file.

## ECS services and task definitions (#1240)

The API and worker services are defined in `ecs.tf`. Each Fargate task pulls
secrets from the `c-address-api-secrets-<env>` Secrets Manager secret (a JSON
object) and injects them as environment variables at startup — no secrets appear
in Terraform state or container environment configs.

### Required Secrets Manager keys

Populate the secret JSON before the first `terraform apply`:

| Key | Description |
|-----|-------------|
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis connection string (include the AUTH token) |
| `API_KEYS` | Comma-separated API keys |
| `ADMIN_API_KEY` | Bootstrap admin key |
| `SIGNING_SECRET` | HMAC request signing secret |
| `WEBHOOK_SIGNING_SECRET` | Outbound webhook HMAC secret |
| `MOONPAY_API_KEY` | MoonPay public API key |
| `MOONPAY_SECRET_KEY` | MoonPay secret for HMAC signing |
| `TRANSAK_API_KEY` | Transak public API key |
| `RAMP_API_SECRET` | Ramp Network webhook secret |
| `BINANCE_API_KEY` | Binance withdrawal API key |
| `BINANCE_API_SECRET` | Binance withdrawal API secret |
| `OKX_API_KEY` | OKX v5 API key |
| `OKX_API_SECRET` | OKX v5 API secret |
| `OKX_API_PASSPHRASE` | OKX API passphrase |
| `BYBIT_API_KEY` | Bybit v5 API key |
| `BYBIT_API_SECRET` | Bybit v5 API secret |

Update secrets at any time with:

```bash
aws secretsmanager put-secret-value \
  --secret-id c-address-api-secrets-<env> \
  --secret-string '{"DATABASE_URL":"postgres://...","REDIS_URL":"rediss://...",...}'
```

### Required variables

| Variable | Description |
|----------|-------------|
| `ecr_image_api` | Full ECR image URI for the API container |
| `ecr_image_worker` | Full ECR image URI for the worker container |

The autoscaling targets in `autoscaling.tf` read the service names from
`ecs_api_service_name` and `ecs_worker_service_name` outputs. After the first
apply, pass them back as `api_service_name` and `worker_service_name` variables
to activate autoscaling.

## CI validation

The `Terraform validate` job in `.github/workflows/ci.yml` runs on every push
and pull request, without backend credentials:

```sh
terraform fmt -check -recursive infrastructure
cd infrastructure     && terraform init -backend=false && terraform validate
cd infrastructure/cdn && terraform init -backend=false && terraform validate
```

Run the same commands locally before opening a PR.
