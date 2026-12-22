# Terraform drift detection

`.github/workflows/terraform-drift.yml` runs `terraform plan` against the
real state of `dev`, `staging` and `production` every day at 06:17 UTC (and on
demand from the Actions tab). An empty plan means the environment matches
`main`. A non-empty plan means someone changed resources outside Terraform, or
`main` has changes that were never applied (#1258).

## What happens on drift

The job opens an issue titled `Terraform drift detected: <environment>`
with the `terraform-drift` label. If that issue is already open, it adds a
comment instead, so there is at most one open issue per environment. The
issue lists resource addresses and the planned actions only (for example
``- `aws_ecs_cluster.main`: update``); attribute values are never posted
because they can include secrets.

Close the issue after either:

- applying `main` to put the environment back, or
- changing the Terraform code so it describes the manual change, then applying.

## Credentials

The job assumes an IAM role through GitHub OIDC; there are no long-lived AWS
keys. The role must be **read-only**:

- `ReadOnlyAccess` (or a narrower read policy covering the managed resources),
- `s3:GetObject` and `s3:ListBucket` on the `c-address-terraform-state` bucket,
- nothing on the `terraform-locks` table: the plan runs with `-lock=false`,
  so it never takes or waits for the state lock.

Trust policy condition: `token.actions.githubusercontent.com:sub` equal to
`repo:C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge-Backend:environment:drift-<env>`.

## Setup

For each environment create a GitHub environment named `drift-dev`,
`drift-staging` or `drift-production` with:

| Kind | Name |
| --- | --- |
| secret | `AWS_TERRAFORM_READONLY_ROLE_ARN` |
| secret | `TF_VAR_DB_USERNAME`, `TF_VAR_DB_PASSWORD`, `TF_VAR_REDIS_AUTH_TOKEN`, `TF_VAR_CDN_API_ORIGIN_DOMAIN`, `TF_VAR_CDN_ORIGIN_VERIFY_SECRET` |
| variable | `TF_VAR_REDIS_SUBNET_GROUP_NAME`, `TF_VAR_REDIS_SECURITY_GROUP_ID`, `TF_VAR_DB_SECURITY_GROUP_ID`, `TF_VAR_DB_SUBNET_GROUP_NAME` |

An environment without `AWS_TERRAFORM_READONLY_ROLE_ARN` is skipped with a
notice, so the workflow is safe to merge before the roles exist. It never runs
on forks.
