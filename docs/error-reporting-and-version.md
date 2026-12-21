# Error reporting and the version endpoint

## Error reporting (#1189)

Off by default. Set `ERROR_REPORTING_DSN` to a Sentry DSN, or a DSN from any
Sentry-compatible server (GlitchTip, self-hosted Sentry), and the API reports:

| Source | Level | Tags |
|---|---|---|
| unexpected errors that reach the Express error handler (the ones answered with 500) | `error` | `method`, `route` (the route pattern, e.g. `/api/v1/fund/batch`, never the URL), `status` |
| `unhandledRejection` | `error` | `kind` |
| `uncaughtException` (reported, flushed for up to 2 s, then the process exits) | `fatal` | `kind` |

Validation errors, `AppError`s, circuit-breaker 503s and other 4xx responses are not
reported: they are not bugs.

Every event carries:

- `release`: `APP_VERSION`, plus `+<GIT_SHA>` when the image was built with one
  (e.g. `1.4.0+3f2a9c1deadb`). This is the same commit `/api/v1/version` reports.
- `environment`: `ERROR_REPORTING_ENVIRONMENT`, defaulting to `NODE_ENV`.
- `server_name`: the host name, and an `error_code` tag when the error has a `code`.

### Scrubbing

Events are scrubbed in the API, before they are sent, using the same
`LOG_SENSITIVE_FIELDS` list as log redaction, so one setting covers both:

- any key on the list is replaced with `[REDACTED]` at any depth, matched without regard
  to case, `-` or `_` (`X-API-KEY`, `x_api_key`, `xApiKey` all match `x-api-key`);
- inside strings (messages, tags, extra data): Stellar secret seeds, `Bearer`/`Basic`
  credentials, email addresses, and `key=value` / `"key": "value"` pairs whose key is on
  the list.

Request bodies, headers and query strings are never attached.

| Variable | Default | |
|---|---|---|
| `ERROR_REPORTING_DSN` | unset (off) | `https://<public key>@<host>[/<path>]/<project id>` |
| `ERROR_REPORTING_SAMPLE_RATE` | `1` | fraction of events sent |
| `ERROR_REPORTING_ENVIRONMENT` | `NODE_ENV` | |

A reporter that cannot reach its server logs a warning and carries on: reporting never
fails a request. Another backend can be plugged in by implementing `ErrorReporter`
(`api/src/monitoring/errorReporter.ts`) and passing it to `setErrorReporter`.

## `GET /api/v1/version` (#1190)

Which build is running and which contract it talks to. Public (no API key, no request
signing), and cacheable: `Cache-Control: public, max-age=300` with an `ETag`, answered
`304` on `If-None-Match`. Also at `/api/v2/version`.

```json
{
  "apiVersion": "1.4.0",
  "gitSha": "3f2a9c1deadbeef0123456789abcdef01234567",
  "network": "testnet",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "contractId": "CB…",
  "wasmHash": "9f3c…64 hex",
  "wasmHashSource": "deployment_record",
  "deployment": { "deployedAt": "2026-12-01T10:00:00Z", "deployTx": "…", "gitSha": "…", "gitTag": "v1.4.0" }
}
```

| Field | Source |
|---|---|
| `apiVersion` | `APP_VERSION` |
| `gitSha` | `GIT_SHA`, baked into the image by the deploy workflow (`--build-arg GIT_SHA=${{ github.sha }}`) |
| `network` | from `SOROBAN_NETWORK_PASSPHRASE` (`custom` for any other passphrase) |
| `contractId` | `BRIDGE_CONTRACT_ID` |
| `wasmHash` | the deployment record `deployments/deployment-<network>.json` written by `scripts/deploy-contract.sh` (copied into the image), when its `contractId` matches; otherwise `EXPECTED_WASM_HASH` |
| `deployment` | the record's public fields, when it matches the contract |

Nothing else is passed through: the record's `rpcUrl` (which can embed a provider API
key), `deployedBy` and `initParams` are never returned, and malformed values are reported
as `null`. The document is built once at start-up.

### SDK compatibility check

```ts
const result = await client.checkCompatibility({
  contractId: 'CB…',           // the contract you integrated against
  wasmHash: '9f3c…',           // the WASM you audited or tested
  network: 'mainnet',
  minApiVersion: '1.2.0',
});
if (!result.compatible) console.error(result.problems);
```

It checks that the API is on the SDK's release line (same major version, and same minor
while on `0.x`) and, for whatever you pass, the minimum API version, network, contract id
and WASM hash. A server that reports no WASM hash gives a `wasm_unknown` warning rather
than a failure. `client.getVersion()` returns the raw document, and `evaluateCompatibility`
applies the same rules to a document you already have.
