# SDK Telemetry

The TypeScript SDK (`@c-address-bridge/sdk`) can emit anonymous usage telemetry. This page documents exactly what is collected, how to opt out in code, and how to disable telemetry globally for privacy-sensitive environments.

## What is collected

Telemetry events contain only non-PII operational metadata. Each event is a JSON object with the following fields:

| Field | Type | Description |
|---|---|---|
| `sdkVersion` | `string` | SDK version (from the SDK itself, never the host app's `npm_package_version`) |
| `nodeVersion` | `string` | Node.js runtime version, or `'unknown'` in browsers |
| `platform` | `string` | OS platform (`process.platform`), or `'unknown'` in browsers |
| `method` | `string` | Name of the SDK method invoked (e.g. `getQuote`, `getTokenMetadata`, `health`) |
| `responseTimeMs` | `number` | Wall-clock duration of the request in milliseconds |
| `errorType` | `string` (optional) | Error class name when the request failed (e.g. `RateLimitError`); absent on success |

Never collected: API keys, request signing material, source/target addresses, token contract ids, amounts, transaction hashes or XDR, memos, or any response body content.

Events are queued in memory and flushed in a single batched `POST` to the configured telemetry endpoint at most once per flush interval (60 s by default). No request is sent unless an endpoint is configured and telemetry is enabled.

## Opting out in code

Telemetry is opt-in for a client unless configured otherwise. Disable it explicitly:

```ts
const client = new BridgeClient({
  baseUrl: 'https://api.bridge.example.com',
  telemetry: { enabled: false },
});
```

The environment variable `SDK_TELEMETRY_ENABLED=false` disables telemetry for every client in the process without code changes.

## Global kill switch

Set either of the following environment variables to guarantee that no telemetry request leaves the process, regardless of any code configuration (including `telemetry: { enabled: true }` and a configured endpoint):

| Variable | Effect when `1`/`true`/`yes`/`on` |
|---|---|
| `SDK_TELEMETRY_DISABLED` | Disables telemetry for all SDK clients in the process |
| `C_ADDRESS_TELEMETRY_DISABLED` | Same as above; alias for deployments that namespace by product |

Precedence, highest first:

1. `SDK_TELEMETRY_DISABLED` / `C_ADDRESS_TELEMETRY_DISABLED` (global kill switch)
2. `telemetry.enabled` in the `BridgeClientConfig` passed to the client
3. `SDK_TELEMETRY_ENABLED=false` (process-wide opt-out default)
4. Default: telemetry is only emitted when explicitly enabled with an endpoint

The kill switch is enforced in two places: the telemetry client never queues or flushes events, and the fetch transport itself refuses to send a request, so a misconfigured client cannot leak telemetry in a locked-down environment.

## Verifying the kill switch

`isTelemetryGloballyDisabled()` is exported from the package root so hosts can assert the state:

```ts
import { isTelemetryGloballyDisabled } from '@c-address-bridge/sdk';

if (isTelemetryGloballyDisabled()) {
  // telemetry is hard-off for this process
}
```

The SDK's own test suite asserts that no transport request is made when the kill switch is set (see `sdk/tests/telemetry.test.ts`).
