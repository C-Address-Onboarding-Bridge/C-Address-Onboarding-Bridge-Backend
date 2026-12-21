# Releasing the SDK (#1211)

1. Update the version in `sdk/package.json` and commit.
2. Tag the release as `sdk@x.y.z` and create a GitHub release.
3. The `Publish SDK` workflow builds and runs `npm publish --provenance` using
   GitHub Actions OIDC (`id-token: write`). No long-lived npm token is stored in
   secrets; the provenance attestation is visible on npm.

Verify provenance on npm with `npm view @c-address-bridge/sdk dist.attestations`.
