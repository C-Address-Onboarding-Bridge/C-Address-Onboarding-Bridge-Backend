# Container image signing (cosign)

Every image built by [`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml)
is signed with [cosign](https://docs.sigstore.dev/) in keyless mode, and no
environment deploys an image whose signature does not verify (#1250).

## How it works

1. The `build` job pushes the image and signs its digest with
   `cosign sign --yes ghcr.io/<repo>@sha256:...`. Cosign gets a short-lived
   certificate from Sigstore's Fulcio using the job's GitHub OIDC token; the
   certificate names this repository and `deploy.yml` as the signer. The
   signature is recorded in the Rekor transparency log and stored next to the
   image in ghcr.io. **No long-lived signing key exists**, so there is none to
   rotate or leak.
2. The `verify-signature` job runs `cosign verify` against the same digest
   (or the `image_tag` being promoted) and requires:
   - issuer `https://token.actions.githubusercontent.com`, and
   - identity `https://github.com/<repo>/.github/workflows/deploy.yml@...`.
3. `deploy-dev`, `deploy-staging` and `deploy-production` all `need`
   `verify-signature`. An unsigned image, or one signed by another identity
   (a fork, a different workflow, a laptop), fails verification and nothing
   deploys.

Images built before this change are unsigned. Promoting one of them with
`image_tag` now fails; rebuild it through the workflow instead.

## Verify by hand

```sh
cosign verify ghcr.io/c-address-onboarding-bridge/c-address-onboarding-bridge-backend@sha256:<digest> \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github.com/C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge-Backend/\.github/workflows/deploy\.yml@'
```

Exit code 0 and a JSON payload mean the signature is valid. "no matching
signatures" means the image is unsigned or was signed by something else: do
not run it.

To enforce the same rule inside a cluster, use the Sigstore policy-controller
or Kyverno `verifyImages` with the issuer and identity above.
