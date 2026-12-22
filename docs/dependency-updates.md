# Dependency updates (Dependabot)

`.github/dependabot.yml` opens update PRs for four ecosystems (#1247):

| Ecosystem | Scope | Schedule | Grouping | Labels |
| --- | --- | --- | --- | --- |
| npm | root workspace (`api`, `sdk`, `hooks`) | daily | one PR for all minor and patch updates (`dependencies`) | `dependencies`, `npm` |
| docker | `Dockerfile` base image | daily | one PR for minor and patch (`docker-deps`) | `dependencies`, `docker` |
| github-actions | `.github/workflows` and `.github/actions/*` | weekly, Monday 06:00 UTC | one PR for minor and patch (`github-actions`) | `dependencies`, `github-actions` |
| terraform | `infrastructure/` and `infrastructure/cdn/` providers | weekly, Monday 06:00 UTC | one PR for minor and patch (`terraform-providers`) | `dependencies`, `terraform` |

All commits use the `chore(deps)` prefix. Major versions are never grouped:
each gets its own PR, because a major can change action inputs, provider
schemas or APIs and deserves a separate review.

## Reviewing

- **Actions:** read the release notes for input or permission changes.
  Workflows that deploy or sign (`deploy.yml`, `release.yml`) deserve the most care.
- **Terraform providers:** the CI Terraform job validates both roots. For
  infrastructure PRs, the plan comment shows whether the upgrade changes
  resources; a provider bump should normally plan no changes.
- **Docker base image:** the Node LTS major is pinned deliberately
  (see developer-setup); Dependabot only proposes patch and minor tags.
