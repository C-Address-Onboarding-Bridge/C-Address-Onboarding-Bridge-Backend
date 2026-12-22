# SLSA build provenance

Every tagged release (`v*`) is built by [`.github/workflows/release.yml`](../../.github/workflows/release.yml),
which records **SLSA v1 build provenance** for each artifact (#1251):

| Artifact | Where | Provenance |
| --- | --- | --- |
| API container image | `ghcr.io/c-address-onboarding-bridge/c-address-onboarding-bridge-backend:<tag>` | pushed to the registry next to the image, stored in GitHub attestations, and attached to the release as `image-provenance.sigstore.json` |
| SDK npm tarball | release asset `c-address-bridge-sdk-<version>.tgz` | stored in GitHub attestations, attached as `sdk-provenance.sigstore.json` |

The provenance says which repository, commit, workflow and runner produced
the artifact. It is signed with Sigstore through GitHub OIDC (keyless), so no
signing keys exist to leak. The workflow runs only on tags, never on PRs.

## Verify

With the GitHub CLI (2.49 or later):

```sh
# Image: use the digest from the release notes or image-ref.txt
gh attestation verify \
  oci://ghcr.io/c-address-onboarding-bridge/c-address-onboarding-bridge-backend@sha256:<digest> \
  -R C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge-Backend

# SDK tarball downloaded from the release
gh attestation verify c-address-bridge-sdk-0.1.0.tgz \
  -R C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge-Backend
```

To require that the artifact came from the release workflow on a tag:

```sh
gh attestation verify <artifact> \
  -R C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge-Backend \
  --signer-workflow C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge-Backend/.github/workflows/release.yml \
  --source-ref refs/tags/v0.1.0
```

Offline, with the bundle attached to the release:

```sh
gh attestation verify c-address-bridge-sdk-0.1.0.tgz \
  -R C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge-Backend \
  --bundle sdk-provenance.sigstore.json
```

A failed verification means the artifact was not built by this repository's
release workflow, or was modified afterwards. Do not deploy it.
