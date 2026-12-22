#!/usr/bin/env bash
# Runs once after the dev container is created (#1259).
set -euo pipefail

echo "==> Installing npm dependencies"
npm ci

echo "==> Applying database migrations"
npm run migrate -w api || echo "Migrations failed; run 'npm run migrate -w api' after fixing the error above."

if ! command -v stellar >/dev/null 2>&1; then
  echo "==> Installing the Stellar CLI (for contract work)"
  cargo install --locked stellar-cli --features opt || echo "Stellar CLI install failed; contract deploys need it, the API does not."
fi

cat <<'MSG'

Dev container ready.
  npm test --workspaces      run the test suites
  npm run dev -w api         start the API on :3001 (hot reload)
  cargo test                 contract tests (in contracts/)
MSG
