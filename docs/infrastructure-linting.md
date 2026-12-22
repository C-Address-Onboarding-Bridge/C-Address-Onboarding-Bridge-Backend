# Infrastructure checks

Every pull request that changes `infrastructure/` runs, in the **Terraform
validate** job of `ci.yml`:

1. `terraform fmt -check` and `terraform validate` (both roots),
2. **tflint** (#1245) with the AWS ruleset, configured in `.tflint.hcl`,
3. a **security scan** with [trivy](https://trivy.dev/) `config` (the
   successor to tfsec) (#1245).

## Failure policy

| Tool | Fails the job on | Shown but not failing |
| --- | --- | --- |
| tflint | errors (for example a value AWS would reject, an invalid instance type) | warnings and notices |
| trivy | HIGH and CRITICAL findings not in the baseline | MEDIUM and LOW (run locally to see them) |

checkov was considered; its open-source version does not rate findings by
severity without a Prisma Cloud key, so it cannot implement "fail on high
severity". trivy rates them offline.

## Baseline of accepted risks

`infrastructure/.trivyignore` lists findings the team has accepted. Each
entry must state why, an owner and a review date, and carries an `exp:` date
after which it fails CI again. To accept a new finding, add it there in the
same PR and get the change reviewed like any other security decision.
Prefer fixing over accepting.

## Run locally

```sh
# tflint
tflint --init --config .tflint.hcl
tflint --chdir=infrastructure --config "$PWD/.tflint.hcl"
tflint --chdir=infrastructure/cdn --config "$PWD/.tflint.hcl"

# trivy (Docker)
docker run --rm -v "$PWD:/src:ro" -w /src aquasec/trivy:0.58.1 \
  config --severity HIGH,CRITICAL --ignorefile infrastructure/.trivyignore infrastructure
```

## Terraform plan on pull requests

`.github/workflows/terraform-plan.yml` (#1246) runs `terraform plan` for
staging and production on PRs that touch `infrastructure/` and posts one
comment per environment (updated on each push) with the counts and the list
of resource addresses and actions. Values are never posted.

- **Read-only credentials.** It assumes `AWS_TERRAFORM_PLAN_ROLE_ARN` through
  GitHub OIDC. Give that role `ReadOnlyAccess` plus read on the
  `c-address-terraform-state` bucket, nothing on the `terraform-locks` table
  (the plan uses `-lock=false`). Trust condition:
  `repo:C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge-Backend:environment:terraform-plan-<env>`.
- **Forks are skipped.** PRs from forks get neither the OIDC token nor
  secrets, and running untrusted Terraform with our role would be unsafe.
- **Setup.** Create GitHub environments `terraform-plan-staging` and
  `terraform-plan-production` with the role secret and the same `TF_VAR_*`
  secrets and variables as the drift job. Without the role secret the job
  skips with a notice.
