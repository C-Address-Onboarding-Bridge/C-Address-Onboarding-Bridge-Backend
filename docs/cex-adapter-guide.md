# CEX Adapter Authoring Guide

This guide walks through adding a new exchange adapter to the
[`cex/`](../cex/) module. It covers the required interface, idempotency
contract, error mapping, fixture layout, and testing expectations.

---

## Contents

1. [Architecture recap](#architecture-recap)
2. [The `WithdrawalHandler` interface](#the-withdrawalhandler-interface)
3. [Step 1 — Create the adapter file](#step-1--create-the-adapter-file)
4. [Step 2 — Implement the withdrawal handler](#step-2--implement-the-withdrawal-handler)
5. [Step 3 — Add a status handler (optional)](#step-3--add-a-status-handler-optional)
6. [Step 4 — Register the adapter](#step-4--register-the-adapter)
7. [Idempotency](#idempotency)
8. [Error mapping](#error-mapping)
9. [Fixtures](#fixtures)
10. [Testing](#testing)

---

## Architecture recap

The CEX routing layer follows ADR-006. A `WithdrawalRouter` dispatches
withdrawal requests to exchange-specific handlers keyed by name. Each handler
is a plain async function — no classes, no inheritance. The router is unaware
of any exchange internals.

```
WithdrawalRouter.routeWithdrawal('acme', request)
        │
        ▼
acmeWithdrawalHandler(request, config)   ← your code
        │
        ▼
Acme exchange API → returns WithdrawalResult
```

---

## The `WithdrawalHandler` interface

```ts
// cex/withdrawal-router.ts
export type WithdrawalHandler = (
  req: WithdrawalRequest,
  config: CexConfig,
) => Promise<WithdrawalResult>;
```

**`WithdrawalRequest`** fields you will use:

| Field               | Type   | Description                                     |
|---------------------|--------|-------------------------------------------------|
| `destinationAddress`| string | Stellar G-address or C-address                  |
| `destinationTag`    | string | Optional Stellar memo / exchange tag            |
| `asset`             | string | Asset code, e.g. `XLM`, `USDC`                 |
| `amount`            | string | Integer amount in stroops (`"10000000"` = 1 XLM)|
| `network`           | string | Network identifier, e.g. `stellar`              |

**`WithdrawalResult`** fields you must return:

| Field               | Type    | Required | Description                                                |
|---------------------|---------|----------|------------------------------------------------------------|
| `success`           | boolean | ✓        | `true` only when the exchange confirmed acceptance         |
| `withdrawalId`      | string  | ✓        | Exchange reference or fallback `acme-<clientOrderId>`      |
| `status`            | string  | ✓        | One of `pending`, `processing`, `completed`, `failed`, `unknown` |
| `txHash`            | string  |          | On-chain tx hash when available                            |
| `clientOrderId`     | string  |          | Your deterministic idempotency key                         |
| `amount`            | string  |          | Human-readable decimal amount submitted                    |
| `estimatedCompletion`| string |          | Free-text ETA                                              |
| `error`             | string  |          | Human-readable error when `success: false`                 |

The `status` field has a precise meaning:

- **`pending` / `processing` / `completed`** — the exchange definitively accepted the request.
- **`failed`** — the exchange definitively rejected it (bad payload, bad credentials, insufficient balance). Safe to report to the caller without further action.
- **`unknown`** — the network timed out or connection was reset **before** an exchange response arrived. The withdrawal **may** have been executed. **Never retry an `unknown` result** without first calling `getWithdrawalStatus` or waiting for the reconciliation job.

---

## Step 1 — Create the adapter file

Create `cex/acme.ts`. Import only from `./withdrawal-router` and `./http`:

```ts
// cex/acme.ts
import crypto from 'crypto';
import type {
  CexConfig,
  GetWithdrawalStatusHandler,
  WithdrawalHandler,
  WithdrawalRequest,
  WithdrawalResult,
} from './withdrawal-router';
import { stroopsToDecimal } from './withdrawal-router';
import { clientOrderIdFor, postToExchange, getFromExchange, isTimeoutError } from './http';
```

---

## Step 2 — Implement the withdrawal handler

```ts
export const acmeWithdrawalHandler: WithdrawalHandler = async (
  req: WithdrawalRequest,
  config: CexConfig,
): Promise<WithdrawalResult> => {
  const decimalAmount  = stroopsToDecimal(req.amount);
  const clientOrderId  = clientOrderIdFor('acme', req);
  const requestPath    = '/v1/withdrawals';

  try {
    const body = JSON.stringify({
      asset:          req.asset.toUpperCase(),
      amount:         decimalAmount,
      toAddress:      req.destinationAddress,
      network:        req.network,
      idempotencyKey: clientOrderId,
      ...(req.destinationTag ? { memo: req.destinationTag } : {}),
    });

    const res = await postToExchange(
      `${config.apiBaseUrl}${requestPath}`,
      {
        'Content-Type': 'application/json',
        'X-API-KEY':    config.apiKey ?? '',
        // Add exchange-specific auth headers here
      },
      body,
    );

    const data = (await res.json().catch(() => ({}))) as {
      id?: string;
      status?: string;
      error?: string;
    };

    if (!res.ok || data.error) {
      console.error(`acme withdrawal failed: ${res.status} ${data.error ?? ''}`);
      return {
        success:      false,
        withdrawalId: `acme-${clientOrderId}`,
        clientOrderId,
        status:       'failed',
        amount:       decimalAmount,
        error:        data.error,
      };
    }

    return {
      success:             true,
      withdrawalId:        `acme-${data.id ?? clientOrderId}`,
      clientOrderId,
      status:              'pending',
      estimatedCompletion: '5-30 minutes',
      amount:              decimalAmount,
    };
  } catch (err) {
    if (isTimeoutError(err)) {
      // The network timed out before we got an exchange response.
      // The withdrawal may already be in-flight — do not retry blindly.
      console.error('acme API timeout — outcome unknown:', err.message);
      return {
        success:      false,
        withdrawalId: `acme-${clientOrderId}`,
        clientOrderId,
        status:       'unknown',
        error:        err.message,
        amount:       decimalAmount,
      };
    }
    console.error('acme API error:', err);
    return {
      success:      false,
      withdrawalId: `acme-${clientOrderId}`,
      clientOrderId,
      status:       'failed',
      amount:       decimalAmount,
    };
  }
};
```

---

## Step 3 — Add a status handler (optional)

If Acme exposes a withdrawal query endpoint, implement
`GetWithdrawalStatusHandler` so the reconciliation job can resolve
`unknown`-status withdrawals without retrying:

```ts
export const acmeGetWithdrawalStatus: GetWithdrawalStatusHandler = async (
  clientOrderId: string,
  config: CexConfig,
): Promise<WithdrawalResult | null> => {
  const requestPath = `/v1/withdrawals?idempotencyKey=${encodeURIComponent(clientOrderId)}`;
  try {
    const res = await getFromExchange(
      `${config.apiBaseUrl}${requestPath}`,
      { 'X-API-KEY': config.apiKey ?? '' },
    );

    const data = (await res.json().catch(() => null)) as {
      id?: string;
      status?: string;
      txHash?: string;
    } | null;

    if (!res.ok || !data) return null;

    const status = mapAcmeStatus(data.status);
    return {
      success:      status !== 'failed',
      withdrawalId: `acme-${data.id ?? clientOrderId}`,
      txHash:       data.txHash,
      clientOrderId,
      status,
    };
  } catch {
    return null;
  }
};

function mapAcmeStatus(raw: string | undefined): WithdrawalResult['status'] {
  switch (raw?.toLowerCase()) {
    case 'completed': return 'completed';
    case 'failed':
    case 'rejected':  return 'failed';
    case 'processing': return 'processing';
    default:          return 'pending';
  }
}
```

Return `null` whenever the exchange is unreachable or has no record yet.
The reconciliation engine will retry on the next pass.

---

## Step 4 — Register the adapter

Open `cex/adapters.ts` and add your adapter:

```ts
import { acmeWithdrawalHandler, acmeGetWithdrawalStatus } from './acme';

export const adapterWithdrawalHandlers: Record<string, WithdrawalHandler> = {
  ...defaultCexHandlers,
  okx:   okxWithdrawalHandler,
  bybit: bybitWithdrawalHandler,
  acme:  acmeWithdrawalHandler,   // ← add this line
};

export const adapterStatusHandlers: Record<string, GetWithdrawalStatusHandler> = {
  okx:   okxGetWithdrawalStatus,
  bybit: bybitGetWithdrawalStatus,
  acme:  acmeGetWithdrawalStatus, // ← add this line (if you implemented it)
};
```

---

## Idempotency

Always generate the client order id with `clientOrderIdFor` from `./http`:

```ts
const clientOrderId = clientOrderIdFor('acme', req);
```

This produces a deterministic SHA-256 hash of `exchange + asset + amount + destinationAddress + network`. Sending the same `clientOrderId` to exchanges that support idempotency keys prevents double-sends on retry. Even if the exchange does not support one, record it on the result so the reconciliation job can correlate.

**Never generate a new id on a retry.** The id must be identical across all attempts for the same logical withdrawal.

---

## Error mapping

| Scenario                                  | `success` | `status`    | Notes                                      |
|-------------------------------------------|-----------|-------------|--------------------------------------------|
| Exchange responded 2xx, withdrawal queued | `true`    | `pending`   | Normal happy path                          |
| Exchange responded 4xx / bad payload      | `false`   | `failed`    | Do not retry                               |
| Exchange responded 4xx / insufficient balance | `false` | `failed`  | Do not retry                               |
| Exchange responded 5xx                    | `false`   | `failed`    | May retry — idempotency key prevents double-send |
| Network timeout / connection reset        | `false`   | `unknown`   | **Do not retry** — reconcile first         |

Map every exchange-specific error code to one of these five statuses. If you are unsure whether a failure is retriable, prefer `unknown` over `failed`.

---

## Fixtures

Place recorded API response fixtures under `cex/fixtures/acme/`. Use
descriptive filenames that reflect the scenario:

```
cex/fixtures/acme/withdrawal.success.json
cex/fixtures/acme/withdrawal.rejected.json
cex/fixtures/acme/history.executed.json
cex/fixtures/acme/history.empty.json
```

Fixtures are raw JSON bodies from the exchange API. Redact all real credentials
and addresses before committing.

```json
// cex/fixtures/acme/withdrawal.success.json
{
  "id": "wd_abc123",
  "status": "PENDING",
  "amount": "1",
  "asset": "XLM"
}
```

---

## Testing

Add `cex/acme.test.ts` (or extend `cex/adapters.recorded.test.ts`) using the
fixture pattern already established in the codebase:

```ts
import { describe, it, expect, vi } from 'vitest';
import { acmeWithdrawalHandler } from './acme';
import successFixture from './fixtures/acme/withdrawal.success.json';
import rejectedFixture from './fixtures/acme/withdrawal.rejected.json';

const config = {
  name: 'acme',
  apiBaseUrl: 'https://api.acme.example.com',
  apiKey: 'test-key',
  apiSecret: 'test-secret',
};

const req = {
  destinationAddress: 'GABC1234',
  asset: 'XLM',
  amount: '10000000', // 1 XLM in stroops
  network: 'stellar',
};

describe('acmeWithdrawalHandler', () => {
  it('returns pending on success', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => successFixture,
    }));

    const result = await acmeWithdrawalHandler(req, config);
    expect(result.success).toBe(true);
    expect(result.status).toBe('pending');
    expect(result.clientOrderId).toBeDefined();
  });

  it('returns failed on exchange rejection', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: false,
      status: 400,
      json: async () => rejectedFixture,
    }));

    const result = await acmeWithdrawalHandler(req, config);
    expect(result.success).toBe(false);
    expect(result.status).toBe('failed');
  });

  it('returns unknown on timeout', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(Object.assign(new Error('timeout'), { code: 'ABORT_ERR' })));

    const result = await acmeWithdrawalHandler(req, config);
    expect(result.success).toBe(false);
    expect(result.status).toBe('unknown');
    // clientOrderId is preserved for reconciliation
    expect(result.clientOrderId).toBeDefined();
  });
});
```

**Coverage expectations** (see CONTRIBUTING):

- Happy path (2xx, withdrawal created) → `status: 'pending'`
- Exchange rejection (4xx) → `status: 'failed'`
- Timeout / connection reset → `status: 'unknown'`, `clientOrderId` preserved
- Status handler: `null` when record not found, correct mapping when found

---

## Maintainer review checklist

Before merging an adapter PR, verify:

- [ ] `clientOrderIdFor` used — no ad-hoc id generation
- [ ] Timeout/network-error caught and mapped to `status: 'unknown'`
- [ ] Non-timeout errors mapped to `status: 'failed'` (not silently swallowed)
- [ ] Adapter registered in `cex/adapters.ts`
- [ ] Fixtures added under `cex/fixtures/<exchange>/`
- [ ] Tests cover happy path, rejection, and timeout
- [ ] Environment variables documented in `cex/README.md`
- [ ] `.env.example` updated with new env var placeholders
