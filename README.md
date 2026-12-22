# C-Address Onboarding Bridge

> Route funds directly to Soroban smart accounts (C-addresses) without requiring a traditional G-address. The onboarding layer for all Soroban dApps.

[![Rust](https://img.shields.io/badge/Rust-1.96+-orange.svg)](https://rustup.rs)
[![Soroban](https://img.shields.io/badge/Soroban-21.0+-blue.svg)](https://soroban.stellar.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.3+-3178C6.svg)](https://www.typescriptlang.org/)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

---

## The Problem

The shift to C-addresses (Soroban smart accounts) is critical for next-generation dApps on Stellar, but two major adoption blockers persist:

1. **Funding friction**: Users cannot easily fund a C-address without first using a traditional G-address
2. **Lack of tooling**: No modern onboarding flow exists around the Smart Account standard by OpenZeppelin

**In plain terms**: new users can't interact with Soroban dApps directly. They need an old-style Stellar account first, which kills UX for mainstream adoption.

## The Solution

A protocol and backend infrastructure that lets anyone fund a Soroban smart account (C-address) directly from a CEX withdrawal, a credit card, or an existing G-address — without the user understanding the underlying account model.

### Comparison to Account Abstraction

| Concept | Ethereum | Stellar (this project) |
|---------|----------|----------------------|
| Smart accounts | EIP-4337 Account Abstraction | Soroban C-addresses |
| Funding layer | Paymasters | Onboarding Bridge contract |
| Wallet integration | ERC-4337 SDK | TypeScript SDK |
| Fiat on-ramp | Moonpay/Transak integration | Same (via off-ramp module) |

---

## Architecture

```
┌─────────────┐     ┌──────────────┐     ┌─────────────────┐
│   Wallet/   │────▶│  SDK Client  │────▶│   API Server    │
│    dApp     │     │  (TypeScript)│     │   (Express)     │
└─────────────┘     └──────────────┘     └────────┬────────┘
                                                   │
                    ┌──────────────────────────────┼──────────────────┐
                    │              ┌───────────────▼────────┐        │
                    │              │   Onboarding Bridge    │        │
                    │              │   Soroban Contract     │        │
                    │              └───────────┬────────────┘        │
                    │                          │                     │
                    │              ┌───────────▼────────────┐        │
                    │              │    C-Address Target    │        │
                    │              └────────────────────────┘        │
                    │                                                │
                    │  ┌──────────┐  ┌──────────┐  ┌─────────────┐  │
                    │  │  Moonpay  │  │  Transak  │  │ CEX Router  │  │
                    │  └──────────┘  └──────────┘  └─────────────┘  │
                    └────────────────────────────────────────────────┘
```

### Funding Flows

```
G-Address ──▶ Bridge Contract ──▶ C-Address
CEX        ──▶ Bridge Contract ──▶ C-Address
Credit Card ──▶ Moonpay/Transak ──▶ Bridge Contract ──▶ C-Address
```

---

## Dependency Vulnerability Monitoring

The repository runs automated dependency vulnerability scanning through GitHub Actions and scheduled audits. The workflow currently:

- runs a weekly dependency audit on the default branch and for pull requests,
- publishes a machine-readable audit report plus a human-readable summary artifact,
- tracks severity-based patch SLAs of critical (24 hours), high (7 days), moderate (30 days), and low (next release),
- sends Slack notifications when the workflow is configured with a webhook secret.

Accepted-risk overrides must be documented in the issue tracker with the dependency name, severity, owner, and expiry date, and they should be reviewed on the next scheduled scan.

## Project Structure

```
├── contracts/onboarding-bridge/      # Soroban smart contract (Rust)
│   ├── Cargo.toml
│   └── src/
│       ├── lib.rs                    # Core contract logic
│       └── test.rs                   # Contract unit tests
│
├── api/                              # Express API server
│   ├── package.json
│   └── src/
│       ├── index.ts                  # Server entry point
│       ├── config.ts                 # Environment configuration
│       ├── routes/                   # REST API routes
│       │   ├── quote.ts              # GET  /api/v1/quote
│       │   ├── funding.ts            # POST /api/v1/fund
│       │   ├── status.ts             # GET  /api/v1/status/:txHash
│       │   ├── offramp.ts            # POST /api/v1/offramp/{moonpay,transak}
│       │   └── cex.ts                # POST /api/v1/cex/route
│       ├── services/                 # Business logic
│       │   ├── soroban.ts            # Soroban RPC client
│       │   ├── moonpay.ts            # Moonpay integration
│       │   ├── transak.ts            # Transak integration
│       │   └── cex.ts                # CEX routing
│       └── middleware/
│           └── error.ts              # Error handling
│
├── sdk/                              # TypeScript SDK
│   ├── package.json
│   └── src/
│       ├── index.ts                  # Public API exports
│       ├── bridge.ts                 # BridgeClient class
│       ├── types.ts                  # TypeScript type definitions
│       └── utils.ts                  # Address validation, fee calculation
│
├── offramp/                          # Standalone off-ramp modules
│   ├── moonpay.ts                    # Moonpay widget + webhook verification
│   └── transak.ts                    # Transak widget generation
│
├── cex/                              # CEX withdrawal routing
│   ├── withdrawal-router.ts          # Pluggable routing engine
│   └── README.md                     # Exchange integration guide
│
├── .env.example                      # Environment variables template
├── tsconfig.base.json                # Shared TypeScript config
└── package.json                      # Workspace root
```

---

## Soroban Smart Contract

### Contract Address
`onboarding-bridge` — deployed on Stellar testnet/mainnet.

### Interface

| Function | Auth | Description |
|----------|------|-------------|
| `initialize(admin, fee_bps)` | Admin | One-time initialization |
| `version()` | None | Returns contract version |
| `admin()` | None | Returns admin address |
| `fee_bps()` | None | Returns fee in basis points |
| `accumulated_fees()` | None | Returns total fees collected |
| `set_fee(new_fee_bps)` | Admin | Update fee rate |
| `fund_c_address(source, target, token, amount, memo)` | Source | Route funds from G → C address |
| `withdraw_fees(to, token, amount)` | Admin | Withdraw accumulated fees |
| `route_from_exchange(exchange, target, token, amount, memo)` | Exchange | CEX → C-address routing |

### Fee Model

Fees are calculated in basis points (1 bps = 0.01%):
- Configurable by admin (max 10000 bps = 100%)
- Deducted from the transfer amount
- Accumulated in the contract for admin withdrawal
- Emitted in `funded` event for transparency

### Events

```rust
// On initialization
(event: "initialize", admin: Address, fee_bps: u32)

// On funding
(event: "funded", source: Address, target: Address, amount: i128, fee: i128, memo: String)

// On fee update
(event: "set_fee", new_fee_bps: u32)

// On fee withdrawal
(event: "withdrawn", to: Address, amount: i128)
```

---

## API Versioning

The API now supports URL-based versioning and Accept header versioning. Version negotiation is handled by the middleware and returns standard deprecation headers on v1 responses.

- `v1`: current stable endpoint family with deprecation headers and a sunset date
- `v2`: compatible successor endpoints that can coexist with `v1`
- `alpha -> beta -> stable -> deprecated -> sunset`: lifecycle is documented in the changelog below

### Version Lifecycle and Changelog

| Version | Status | Notes |
|---------|--------|-------|
| `v1` | deprecated | Legacy endpoints with deprecation and sunset headers |
| `v2` | beta | Newer routing surface with version negotiation support |

## API Reference

### `GET /api/v1/quote`

Get a funding quote including fee estimates.

**Query Parameters:**
| Param | Type | Description |
|-------|------|-------------|
| `sourceAsset` | `string` | Asset code (e.g. `XLM`, `USDC`) |
| `amount` | `string` | Amount in stroops (integer string) |
| `targetAddress` | `string` | Destination C-address |

**Response:**
```json
{
  "estimatedFee": "3",
  "expectedReceive": "997",
  "feeBps": 30,
  "rate": "1.0"
}
```

### `POST /api/v1/fund`

Submit a funding transaction to the Soroban bridge contract.

**Request Body:**
```json
{
  "sourceAddress": "G...",
  "targetAddress": "C...",
  "tokenAddress": "CC...",
  "amount": "1000",
  "memo": "onboarding",
  "sourceSecretKey": "S..."
}
```

**Response:**
```json
{
  "status": "success",
  "hash": "a1b2c3d4..."
}
```

### `GET /api/v1/status/:txHash`

Check the status of a funding transaction.

**Response:**
```json
{
  "status": "success",
  "hash": "a1b2c3d4..."
}
```

### `POST /api/v1/offramp/moonpay`

Generate a Moonpay widget URL for credit card → C-address funding.

**Request Body:**
```json
{
  "currencyCode": "xlm",
  "walletAddress": "C...",
  "walletNetwork": "stellar",
  "baseCurrencyAmount": 100,
  "baseCurrencyCode": "USD",
  "email": "user@example.com"
}
```

**Response:**
```json
{
  "url": "https://buy.moonpay.com?apiKey=..."
}
```

### `POST /api/v1/offramp/transak`

Generate a Transak widget URL.

**Request Body:**
```json
{
  "walletAddress": "C...",
  "network": "stellar",
  "fiatCurrency": "USD",
  "cryptoCurrency": "XLM",
  "fiatAmount": 100
}
```

**Response:**
```json
{
  "url": "https://global-stg.transak.com?apiKey=..."
}
```

### `POST /api/v1/cex/route`

Route a CEX withdrawal to a C-address.

**Request Body:**
```json
{
  "exchange": "binance",
  "sourceAsset": "XLM",
  "amount": "10000000",
  "targetCAddress": "C...",
  "targetNetwork": "stellar",
  "memo": "bridge:binance:ABCD1234"
}
```

**Response:**
```json
{
  "status": "pending",
  "withdrawalId": "bin-1712345678-a1b2c3",
  "estimatedArrival": "5-30 minutes",
  "fee": "0.0001"
}
```

---

## SDK Usage

### Installation

```bash
npm install @c-address-bridge/sdk
```

### Multi-language examples

Python, Rust, Go, and Java examples live in [`examples/`](examples/). Each includes a thin HTTP client, Docker support, and CI verification:

```bash
node examples/mock-server/server.mjs   # terminal 1
export BRIDGE_BASE_URL=http://localhost:3099
cd examples/python && python main.py     # or rust / go / java
```

A runnable React UI for the TypeScript hooks — `useQuote`, `useFund`, and `useBridgeHealth` against the same mock server — lives in [`examples/react-vite`](examples/react-vite). It runs with a single command and is linted and built in CI:

```bash
cd examples/react-vite && npm install && npm run dev
```

See [examples/README.md](examples/README.md) and [video walkthroughs](docs/video-walkthroughs.md).

### Quick Start

```typescript
import { BridgeClient, utils } from '@c-address-bridge/sdk';

const client = new BridgeClient({
  baseUrl: 'https://api.bridge.example.com',
  apiKey: 'your-api-key',
});

// Get a quote
const quote = await client.getQuote({
  sourceAsset: 'XLM',
  amount: '10000000',  // 1 XLM in stroops
  targetAddress: 'C...',
});

console.log(`Fee: ${quote.estimatedFee} stroops`);
console.log(`You receive: ${quote.expectedReceive} stroops`);

// Fund a C-address (two-step: prepare → sign → submit)
const prepared = await client.prepareFundingTransaction({
  sourceAddress: 'G...',
  targetAddress: 'C...',
  tokenAddress: 'CC...',
  amount: '10000000',
});

// Sign the prepared transaction with your wallet (off-SDK), then submit
const result = await client.submitSignedXdr({ signedXdr: '' });

console.log(`Transaction hash: ${result.hash}`);

// Check status
const status = await client.getStatus(result.hash);
console.log(`Status: ${status.status}`);

// Validate addresses
console.log(utils.isValidStellarAddress('C...'));  // true
console.log(utils.isCAddress('C...'));             // true
console.log(utils.isGAddress('G...'));             // true
console.log(utils.isGAddress('C...'));             // false

// Calculate fees
const fee = utils.calculateFee(1000n, 30);  // 30 bps fee
console.log(`Fee: ${fee} stroops`);
```

### Off-ramp Widget URLs

```typescript
// Moonpay — credit card to C-address
const moonpay = await client.createMoonpayUrl({
  walletAddress: 'C...',
  currencyCode: 'xlm',
  walletNetwork: 'stellar',
  baseCurrencyAmount: 100,
  baseCurrencyCode: 'USD',
});

// Transak — credit card to C-address
const transak = await client.createTransakUrl({
  walletAddress: 'C...',
  network: 'stellar',
  fiatCurrency: 'USD',
  cryptoCurrency: 'XLM',
  fiatAmount: 100,
});
```

### CEX Withdrawal Routing

```typescript
const result = await client.routeCexWithdrawal({
  exchange: 'coinbase',
  sourceAsset: 'USDC',
  amount: '5000000',
  targetCAddress: 'C...',
  targetNetwork: 'stellar',
});
```

---

## CEX Integration

Exchanges can integrate the bridge by implementing the `WithdrawalRouter`:

```typescript
import { WithdrawalRouter, defaultCexHandlers } from './cex/withdrawal-router';

const router = new WithdrawalRouter();
router.registerExchange('my-exchange', {
  name: 'my-exchange',
  apiBaseUrl: 'https://api.my-exchange.com',
}, async (req, config) => {
  // Implement withdrawal API call
  // Route through bridge contract
  return {
    success: true,
    withdrawalId: 'tx-...',
    status: 'pending',
    estimatedCompletion: '5-30 minutes',
  };
});
```

Memo format for tracking: `bridge:{exchange_name}:{c_address_suffix}`

> **`defaultCexHandlers` are non-functional placeholders.** The `binance`, `coinbase`, and
> `kraken` handlers exported from `cex/withdrawal-router.ts` never call an exchange API — they
> immediately return a fake `success: true` / `status: 'pending'` result. They exist only to
> illustrate the handler shape used in the snippet above. Registering them directly instead of
> supplying your own handler will silently "succeed" without ever calling the exchange or moving
> funds.

---

## Development

### Prerequisites

- Rust 1.96+ ([install](https://rustup.rs))
- Node.js 22 LTS ([install](https://nodejs.org))
- npm 9+

### Setup

```bash
# Clone
git clone https://github.com/C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge-Backend.git
cd C-Address-Onboarding-Bridge-Backend

# Install JS dependencies
npm install

# Copy environment config
cp .env.example .env
```

### Build

```bash
# Build Soroban contract
cd contracts/onboarding-bridge
cargo build

# Build TypeScript packages
cd ../..
npm run build
```

### Test

```bash
# Run Soroban contract tests
cargo test

# Run JS/TS tests
npm run test --workspaces
```

### Run API Server

```bash
npm run dev -w api
```

Server starts at `http://localhost:3001`. Health check: `GET /health`.

---

## Deployment

### Automated Contract Deployment Pipeline

Smart contract deployments are fully automated through GitHub Actions and version-tagged git pushes. No manual CLI commands are needed.

#### How it works

| Tag format | Network | Approval |
|------------|---------|----------|
| `contract/v1.2.0-dev.3` | testnet | None (auto) |
| `contract/v1.2.0` | mainnet | Required reviewers |

Push a tag to trigger the pipeline:

```bash
# Deploy to testnet (automated)
git tag contract/v1.2.0-dev.1
git push origin contract/v1.2.0-dev.1

# Deploy to mainnet (requires approval in GitHub → Environments → mainnet)
git tag contract/v1.2.0
git push origin contract/v1.2.0
```

You can also trigger it manually from [Actions → Deploy Contract](../../actions/workflows/deploy-contract.yml).

#### Pipeline steps

```
Tag push → CI gate → Build WASM → (approval for mainnet) → Deploy
                                                                ↓
                                              Initialize → Verify → Save artifact
                                                                ↓
                                              Generate report → Notify Slack
                                                                ↓
                                              Publish GitHub Release (tag pushes)
```

1. **CI gate** — all existing tests must pass before deploy starts.
2. **Build WASM** — `stellar contract build` with the `release` profile; SHA-256 is computed and stored.
3. **Mainnet approval** — the `mainnet` GitHub Environment enforces required reviewers. No code runs until approved.
4. **Deploy** — `stellar contract deploy` uploads the WASM; contract ID is captured.
5. **Initialize** — `initialize()` is called with admin addresses, threshold, and fee parameters.
6. **Verify** — `version()` and `fee_bps()` are invoked on-chain to confirm the contract is live and correctly configured.
7. **Save artifact** — `deployments/deployment-<network>.json` is written with all deployment metadata.
8. **Report** — a Markdown deployment report is generated at `reports/deployment-report-<network>-<timestamp>.md`.
9. **GitHub Release** — the WASM binary, artifact JSON, and report are attached to the release.
10. **Slack notification** — team is notified (if `SLACK_WEBHOOK_URL` is configured).

#### Required GitHub secrets

Configure these under Settings → Secrets and variables → Actions:

| Secret | Description |
|--------|-------------|
| `SOROBAN_SOURCE_ACCOUNT` | Testnet deployer secret key (`S...`) |
| `SOROBAN_SOURCE_ACCOUNT_MAINNET` | Mainnet deployer secret key (`S...`) |
| `CONTRACT_ADMIN_ADDRESSES` | Comma-separated admin addresses for testnet |
| `CONTRACT_ADMIN_ADDRESSES_MAINNET` | Comma-separated admin addresses for mainnet |
| `SOROBAN_NETWORK_PASSPHRASE_MAINNET` | Mainnet network passphrase |
| `SLACK_WEBHOOK_URL` | Optional — Slack incoming webhook URL |

#### Optional GitHub variables (with defaults)

| Variable | Default | Description |
|----------|---------|-------------|
| `SOROBAN_RPC_URL_TESTNET` | `https://soroban-rpc.testnet.stellar.org` | Testnet RPC |
| `SOROBAN_RPC_URL_MAINNET` | `https://mainnet.sorobanrpc.com` | Mainnet RPC |
| `CONTRACT_THRESHOLD` | `1` | Testnet multi-sig threshold |
| `CONTRACT_THRESHOLD_MAINNET` | `2` | Mainnet multi-sig threshold |
| `CONTRACT_FEE_BPS` | `30` | Fee in basis points |
| `CONTRACT_MAX_FEE_BPS` | `1000` | Fee cap in basis points |
| `CONTRACT_MIN_AMOUNT` | `100` | Minimum fund amount (stroops) |
| `CONTRACT_MAX_AMOUNT` | `1000000000000` | Maximum fund amount (stroops) |

#### Deployment artifacts

Every successful run saves a JSON artifact in `deployments/`:

```jsonc
// deployments/deployment-testnet.json
{
  "network": "testnet",
  "contractId": "C...",
  "deployTx": "<64-char hex>",
  "wasmHash": "<sha256>",
  "wasmSize": 38912,
  "rpcUrl": "https://soroban-rpc.testnet.stellar.org",
  "deployedAt": "2026-06-30T01:44:05Z",
  "gitTag": "contract/v1.2.0-dev.1",
  "gitSha": "<commit sha>",
  "deployedBy": "github-actor",
  "initParams": {
    "admins": ["G..."],
    "threshold": 1,
    "feeBps": 30,
    "maxFeeBps": 1000,
    "minAmount": 100,
    "maxAmount": 1000000000000
  }
}
```

#### Local / manual deployment

For one-off deployments outside of CI:

```bash
# Build and deploy to testnet
SOURCE_ACCOUNT="S..." \
ADMIN_ADDRESSES="G...addr1,G...addr2" \
THRESHOLD=1 \
BRIDGE_FEE_BPS=30 \
  bash scripts/deploy-contract.sh --network testnet

# Dry run (build + validate, no on-chain operations)
SOURCE_ACCOUNT="S..." ADMIN_ADDRESSES="G..." \
  bash scripts/deploy-contract.sh --network testnet --dry-run

# Force re-deploy (even if an existing live contract is found)
SOURCE_ACCOUNT="S..." ADMIN_ADDRESSES="G..." \
  bash scripts/deploy-contract.sh --network testnet --reinstall

# Skip build (reuse last compiled WASM)
SOURCE_ACCOUNT="S..." ADMIN_ADDRESSES="G..." \
  bash scripts/deploy-contract.sh --network testnet --skip-build
```

### Contract Rollback

Soroban contracts are immutable — rolling back means routing your API server to a previously-deployed contract ID. The pipeline preserves the previous artifact as `deployments/deployment-<network>.prev.json`.

```bash
# Roll back testnet to the previous deployment
SOURCE_ACCOUNT="S..." bash scripts/rollback-contract.sh --network testnet

# List all available rollback targets
bash scripts/rollback-contract.sh --network testnet --list

# Target a specific artifact
SOURCE_ACCOUNT="S..." bash scripts/rollback-contract.sh \
  --network testnet \
  --artifact deployments/deployment-testnet.prev.json

# Dry run — verify the rollback target is live without modifying artifacts
SOURCE_ACCOUNT="S..." bash scripts/rollback-contract.sh \
  --network testnet --dry-run
```

After rollback completes, update `BRIDGE_CONTRACT_ID` in your API server environment and redeploy the API.

The GitHub Actions workflow (`deploy-contract.yml`) automatically attempts rollback if the deploy step fails.

### Contract Verification

The deployment pipeline verifies the contract is correctly deployed after every run. You can also verify manually:

```bash
# Check the on-chain version
stellar contract invoke \
  --id <contract-id> \
  --rpc-url https://soroban-rpc.testnet.stellar.org \
  --network-passphrase "Test SDF Network ; September 2015" \
  --source <your-secret> \
  -- version

# Check the configured fee
stellar contract invoke \
  --id <contract-id> \
  --rpc-url https://soroban-rpc.testnet.stellar.org \
  --network-passphrase "Test SDF Network ; September 2015" \
  --source <your-secret> \
  -- fee_bps

# Verify WASM hash matches artifact
sha256sum target/wasm32v1-none/release/onboarding_bridge.wasm
# Compare with deployments/deployment-testnet.json .wasmHash
```

### Deployment Reports

A Markdown report is generated after every deployment and attached as a GitHub Release asset. Generate one manually from an existing artifact:

```bash
NETWORK=testnet bash scripts/generate-deployment-report.sh
# Output: reports/deployment-report-testnet-<timestamp>.md
#         reports/deployment-report-latest.md
```

### API Server

```bash
# Set environment variables
export SOROBAN_RPC_URL=https://soroban-rpc.testnet.stellar.org
export BRIDGE_CONTRACT_ID=<deployed-contract-id>
export BRIDGE_FEE_BPS=30
export MOONPAY_API_KEY=your-key
export TRANSAK_API_KEY=your-key
export PORT=3001

# Start
npm start -w api

# Or using Docker
docker build -t c-address-bridge-api .
docker run -p 3001:3001 --env-file .env c-address-bridge-api
```

### Blue-Green Deployment

`deploy.yml` runs blue/green deploys for staging and production automatically —
see [scripts/blue-green-deploy.sh](scripts/blue-green-deploy.sh) and
[scripts/deploy-api.sh](scripts/deploy-api.sh) (the latter ships the API Docker
image to a single host over SSH; the former orchestrates it across both
colors). To run it manually:

```bash
export BLUE_URL=https://blue.example.com
export GREEN_URL=https://green.example.com
export BLUE_DEPLOY_HOST=blue.internal.example.com
export GREEN_DEPLOY_HOST=green.internal.example.com
export DEPLOY_USER=deploy
export DEPLOY_KEY="$(cat ~/.ssh/deploy_key)"
export IMAGE_TAG=sha-abc1234
export DEPLOY_BLUE_COMMAND='DEPLOY_HOST="$BLUE_DEPLOY_HOST" bash scripts/deploy-api.sh'
export DEPLOY_GREEN_COMMAND='DEPLOY_HOST="$GREEN_DEPLOY_HOST" bash scripts/deploy-api.sh'
export SWITCH_TRAFFIC_COMMAND='echo "switch traffic to {{color}}"'
export POST_SWITCH_CHECK_COMMAND='bash ./scripts/smoke-test.sh'

npm run deploy:blue-green
```

The blue-green flow deploys to the inactive environment, runs smoke tests, switches traffic, keeps the previous environment warm for rollback, drains old connections, and records the active color for the next release.

In CI, `SWITCH_TRAFFIC_COMMAND` should point at your load balancer / DNS
integration (set it as the `SWITCH_TRAFFIC_COMMAND` repository or environment
variable); until it's configured, the workflow only records the active color
and logs that no traffic switch was performed.

#### Required GitHub secrets/variables for `deploy.yml` / `rollback.yml`

| Name | Kind | Used by | Description |
|------|------|---------|-------------|
| `DEPLOY_HOST` | secret | dev | SSH host for the single-target dev deploy |
| `DEPLOY_USER` | secret | dev, staging, production | SSH user for `scripts/deploy-api.sh` |
| `DEPLOY_KEY` | secret | dev, staging, production | SSH private key (PEM content) |
| `BLUE_DEPLOY_HOST` / `GREEN_DEPLOY_HOST` | secret | staging, production | SSH hosts for each blue/green color |
| `DATABASE_URL` | secret | all | Used for `npm run migrate` |
| `SMOKE_API_KEY` | secret | all | Optional — authenticated smoke test check |
| `APP_URL` | variable | all | Public URL used for the GitHub Environment link and smoke tests |
| `BLUE_APP_URL` / `GREEN_APP_URL` | variable | staging, production | Per-color URLs used for deploy + smoke tests before the traffic switch |
| `SWITCH_TRAFFIC_COMMAND` | variable | production | Shell command that flips your load balancer / DNS to `{{color}}` |

---

## Security

Security documentation lives in [`docs/security/`](docs/security/):

- [**Threat Model**](docs/security/threat-model.md) — STRIDE analysis covering all six threat categories, trust boundaries, security assumptions, and known risks
- [**Incident Response Plan**](docs/security/incident-response.md) — detection, containment, and recovery playbooks for API key compromise, webhook forgery, contract admin key loss, and supply-chain attacks
- [**SECURITY.md**](SECURITY.md) — responsible disclosure policy, bug reporting instructions, scope, and past audit findings

To report a vulnerability, see [SECURITY.md](SECURITY.md). Do not open a public issue.

## Architecture Decision Records

Architectural decisions are documented in [docs/adr/README.md](docs/adr/README.md). Use the ADR template at [docs/adr/template.md](docs/adr/template.md) for new proposals.

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `SOROBAN_RPC_URL` | Yes | `https://soroban-rpc.testnet.stellar.org` | Soroban RPC endpoint |
| `SOROBAN_NETWORK_PASSPHRASE` | Yes | `Test SDF Network ; September 2015` | Network passphrase |
| `BRIDGE_CONTRACT_ID` | Yes | — | Deployed contract ID |
| `BRIDGE_FEE_BPS` | No | `30` | Fee in basis points |
| `MOONPAY_API_KEY` | For Moonpay | — | Moonpay API key |
| `MOONPAY_SECRET_KEY` | For webhooks | — | Moonpay webhook secret |
| `TRANSAK_API_KEY` | For Transak | — | Transak API key |
| `TRANSAK_ENVIRONMENT` | No | `STAGING` | `STAGING` or `PRODUCTION` |
| `BINANCE_API_KEY` / `BINANCE_API_SECRET` | For Binance withdrawals | — | Binance API credentials |
| `COINBASE_API_KEY` / `COINBASE_API_SECRET` | For Coinbase withdrawals | — | Coinbase API credentials |
| `KRAKEN_API_KEY` / `KRAKEN_API_SECRET` | For Kraken withdrawals | — | Kraken API credentials |
| `OKX_API_KEY` / `OKX_API_SECRET` / `OKX_API_PASSPHRASE` | For OKX withdrawals | — | OKX v5 API credentials |
| `OKX_API_BASE_URL` | No | `https://www.okx.com` | OKX v5 API base URL |
| `BYBIT_API_KEY` / `BYBIT_API_SECRET` | For Bybit withdrawals | — | Bybit v5 API credentials |
| `BYBIT_API_BASE_URL` | No | `https://api.bybit.com` | Bybit v5 API base URL |
| `JOB_CEX_RECONCILIATION_INTERVAL_MS` | No | `60000` | Interval between ambiguous-withdrawal reconciliation passes |
| `CEX_RECONCILIATION_ALERT_ATTEMPTS` | No | `5` | Inconclusive reconciliation attempts before an unresolved-withdrawal alert |
| `JOB_CONCURRENCY_CEX_RECONCILIATION` | No | `1` | Worker concurrency for the reconciliation job |
| `CORS_ORIGINS` | No | — (all origins) | Comma-separated list of allowed CORS origins; leave empty to allow all (development only) |
| `PORT` | No | `3001` | API server port |
| `HOST` | No | `0.0.0.0` | API server host |
| `LOG_LEVEL` | No | `info` | Pino log level |

---

## Test Results

```
┌─────────────────────────────┬────────────┬──────────┬─────────┐
│ Component                   │   Tests    │  Passed  │  Build  │
├─────────────────────────────┼────────────┼──────────┼─────────┤
│ Soroban Contract (Rust)     │     4      │    4     │   ✓     │
│ API Server (TypeScript)     │     7      │    7     │   ✓     │
│ TypeScript SDK              │     6      │    6     │   ✓     │
└─────────────────────────────┴────────────┴──────────┴─────────┘
```

---

## Contributing

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

---

## License

MIT — see [LICENSE](LICENSE) for details.

---

## Related Projects

- [Soroban Smart Accounts by OpenZeppelin](https://github.com/OpenZeppelin/soroban-accounts)
- [Stellar Soroban SDK](https://github.com/stellar/soroban-sdk)
- [EIP-4337 Account Abstraction](https://eips.ethereum.org/EIPS/eip-4337)

## Handsoff notes

<!-- handsoff-issue-594 -->
- #594: bug(contract): prune_proposals only accepts admins[0] and stalls behind any long-lived proposal

<!-- handsoff-issue-595 -->
- #595: design(contract): route_from_exchange accepts any address as an 'exchange'

<!-- handsoff-issue-596 -->
- #596: test(contract): fix and un-ignore test_full_scenario

<!-- handsoff-issue-802 -->
- #802: bug(contract): route_from_exchange checks the reentrancy guard but never sets it

<!-- handsoff-issue-805 -->
- #805: bug(contract): approvals from removed admins still count after RotateAdmins (#580 closed)
<!-- handsoff-issue-790 -->
- #790: bug(contract): WithdrawFees with amount = 0 transfers the cross-token AccumulatedFees total in a single token

<!-- handsoff-issue-792 -->
- #792: bug(sdk): request() throws ServerError without importing it, so a non-JSON 2xx body becomes a ReferenceError and gets retried

<!-- handsoff-issue-793 -->
- #793: security(contract): fund_c_address still never calls source.require_auth() (#577 closed)
<!-- handsoff-issue-799 -->
- #799: bug(contract): batch_fund_c_address still ignores the paused flag (#579 closed)
<!-- handsoff-issue-787 -->
- #787: bug(contract): get_proposal reads proposals from instance storage, but they are written to persistent storage
<!-- handsoff-issue-808 -->
- #808: bug(contract): prune_proposals still requires admins[0] and stops behind the first active proposal (#594 closed)
<!-- handsoff-issue-811 -->
- #811: bug(contract): rebate tier and fee-token config entries are never TTL-extended after they are set
<!-- handsoff-issue-784 -->
- #784: bug(contract): onboarding-bridge no longer compiles — 35 errors from a half-finished #[contracterror] migration
<!-- handsoff-issue-826 -->
- #826: docs(contract): crate-level docs describe fee recipients, auto-withdraw and a single Admin key that don't exist (#233 closed)

<!-- handsoff-issue-829 -->
- #829: ci: Deploy Contract and deploy-contract.sh look for the WASM in a root target/ directory that the build never creates
<!-- handsoff-issue-820 -->
- #820: test(contract): test_full_scenario is still #[ignore]d (#596 closed)
<!-- handsoff-issue-693 -->
- #693: feat(contract): validate proposal parameters at propose() time

<!-- handsoff-issue-694 -->
- #694: feat(contract): get_stats returns mixed-unit totals — add per-token statistics
