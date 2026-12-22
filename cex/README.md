# CEX Withdrawal Routing — Reference Implementation

## Overview

This module provides a reference implementation for routing CEX (centralized exchange) withdrawals directly to Soroban C-addresses. Exchanges can integrate this pattern to support smart account withdrawals without requiring users to understand the G → C address migration.

## Architecture

```
User → CEX Withdrawal UI
         │
         ▼
    WithdrawalRouter.routeWithdrawal(exchange, request)
         │
         ▼
    Exchange-specific handler (binance | coinbase | kraken | okx | bybit | generic)
         │
         ▼
    Soroban Bridge Contract → C-address funded
```

## Integration Guide

### For Exchanges

1. Register your exchange handler:
```ts
import { WithdrawalRouter, defaultCexHandlers } from './withdrawal-router';

const router = new WithdrawalRouter();
router.registerExchange('your-exchange', {
  name: 'your-exchange',
  apiBaseUrl: 'https://api.your-exchange.com',
  apiKey: process.env.API_KEY,
  apiSecret: process.env.API_SECRET,
}, async (req, config) => {
  // Implement your exchange's withdrawal API call
  // Then route through the bridge contract
  return {
    success: true,
    withdrawalId: '...',
    status: 'pending',
  };
});
```

> **`defaultCexHandlers` call the real exchange APIs and need credentials.**
> Registering them with an empty `apiKey`/`apiSecret` yields `status: 'failed'`
> rather than moving funds. Provide production credentials through `CexConfig`
> (or the documented environment variables in the API server) before routing
> real withdrawals.

2. Use the bridge memo format for tracking:
- Format: `bridge:{exchange_name}:{c_address_suffix}`
- Example: `bridge:binance:AB12CD34`

### For Wallets

Route CEX withdrawals through the bridge API:

```ts
const result = await bridgeClient.routeCexWithdrawal({
  exchange: 'binance',
  sourceAsset: 'XLM',
  amount: '10000000',  // 1 XLM in stroops
  targetCAddress: 'C...',
  targetNetwork: 'stellar',
});
```

### Exchange Credentials Configuration

#### Coinbase Exchange

The Coinbase integration targets the Coinbase Exchange API endpoint `POST /withdrawals/crypto`.

Required credentials in `CexConfig`:
- `apiKey`: Coinbase Exchange API key (`CB-ACCESS-KEY`)
- `apiSecret`: Base64-encoded Coinbase Exchange API secret used for HMAC-SHA256 signing (`CB-ACCESS-SIGN`)
- `apiPassphrase`: Passphrase created alongside the API key (`CB-ACCESS-PASSPHRASE`)
- `apiBaseUrl`: Coinbase Exchange API base URL (e.g. `https://api.exchange.coinbase.com`)

Payload format sent to `POST /withdrawals/crypto`:
```json
{
  "amount": "1",
  "currency": "XLM",
  "crypto_address": "G...",
  "destination_tag": "12345"
}
```
*Note*: The Stellar memo is forwarded in the `destination_tag` field, and stroops are converted to decimal units before posting.

#### OKX (#1230)

The OKX adapter (`cex/okx.ts`) targets the OKX v5 endpoint `POST /api/v5/asset/withdrawal`.
Idempotency: a deterministic client order id is derived from the withdrawal
parameters and sent as the `clientId` field, so retrying the same logical
withdrawal is de-duplicated by the exchange rather than double-sent.

Required credentials in `CexConfig`:
- `apiKey`: OKX API key (`OK-ACCESS-KEY`)
- `apiSecret`: OKX API secret used for HMAC-SHA256 signing (`OK-ACCESS-SIGN`)
- `apiPassphrase`: Passphrase created alongside the API key (`OK-ACCESS-PASSPHRASE`)
- `apiBaseUrl`: OKX v5 API base URL (e.g. `https://www.okx.com`)

Environment variables used by the API server:

| Variable | Default | Description |
|----------|---------|-------------|
| `OKX_API_KEY` | — | OKX API key |
| `OKX_API_SECRET` | — | OKX API secret |
| `OKX_API_PASSPHRASE` | — | Passphrase for the API key |
| `OKX_API_BASE_URL` | `https://www.okx.com` | OKX v5 API base URL |

Failure semantics match the other adapters: a definitive exchange rejection
(non-zero `code`) maps to `status: 'failed'`, and a request timeout maps to
`status: 'unknown'` with the `clientOrderId` preserved for reconciliation.

#### Bybit (#1231)

The Bybit adapter (`cex/bybit.ts`) targets the Bybit v5 endpoint
`POST /v5/asset/withdraw/withdraw`. Bybit has no client order id field on
withdrawals, so the deterministic `clientOrderId` is kept on the result and
reconciled through the exchange's withdrawal record list
(`GET /v5/asset/draw-record/list`).

Required credentials in `CexConfig`:
- `apiKey`: Bybit API key (`X-BAPI-API-KEY`)
- `apiSecret`: Bybit API secret used for HMAC-SHA256 signing (`X-BAPI-SIGN`)
- `apiBaseUrl`: Bybit v5 API base URL (e.g. `https://api.bybit.com`)

Environment variables used by the API server:

| Variable | Default | Description |
|----------|---------|-------------|
| `BYBIT_API_KEY` | — | Bybit API key |
| `BYBIT_API_SECRET` | — | Bybit API secret |
| `BYBIT_API_BASE_URL` | `https://api.bybit.com` | Bybit v5 API base URL |

Failure semantics match the other adapters: a non-zero `retCode` maps to
`status: 'failed'`, and a request timeout maps to `status: 'unknown'`.

### Built-in adapters

`cex/adapters.ts` exports `adapterWithdrawalHandlers` (binance, coinbase,
kraken, okx, bybit, generic) and `adapterStatusHandlers` (okx, bybit). Use
`registerDefaultAdapters(router, configs)` to register every built-in adapter
on a `WithdrawalRouter`. The OKX and Bybit adapters are covered by
recorded-fixture tests (`cex/adapters.recorded.test.ts` replaying responses
captured under `cex/fixtures/`).

### Ambiguous-withdrawal reconciliation (#1234)

Withdrawal handlers may time out after the exchange has already executed the
request; those results are returned with `status: 'unknown'` and must never be
blindly retried.

- `cex/reconciliation.ts` provides `WithdrawalReconciler`, an idempotent engine:
  recording the same withdrawal twice is a no-op, each withdrawal transitions
  out of `unknown` at most once, and resolved outcomes are emitted through the
  `onResolved` audit callback exactly once.
- A withdrawal that stays unresolved after `alertThreshold` inconclusive
  lookups triggers the `onAlert` callback once and is marked `alerted`, so
  later passes neither re-query nor re-alert it.
- In the API server this engine backs the BullMQ `cex-reconcile` job
  (`api/src/jobs/processors/cexReconciliation.ts`): the routing route records
  every `unknown` result, the job queries the exchange, resolved outcomes are
  written to the integrity audit log (`cex_withdrawal_reconciled`), and
  unresolved withdrawals raise an alert (`cex_withdrawal_unresolved`).

Environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `JOB_CEX_RECONCILIATION_INTERVAL_MS` | `60000` | Interval between reconciliation passes |
| `CEX_RECONCILIATION_ALERT_ATTEMPTS` | `5` | Inconclusive attempts before the unresolved alert |
| `JOB_CONCURRENCY_CEX_RECONCILIATION` | `1` | Worker concurrency for the job |
