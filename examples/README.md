# Multi-Language SDK Examples

Runnable integration examples for the C-Address Bridge API in **Python**, **Rust**, **Go**, and **Java**. Each language ships a thin HTTP client library and a `main` program that exercises the core flows:

| Flow | Endpoint |
|------|----------|
| Client setup | `BRIDGE_BASE_URL`, optional `BRIDGE_API_KEY` |
| Get quote | `GET /api/v1/quote` |
| Fund C-address | `POST /api/v1/fund/prepare` → sign → `POST /api/v1/fund` |
| Transaction status | `GET /api/v1/status/:hash` |
| MoonPay URL | `POST /api/v1/offramp/moonpay` |
| Transak URL | `POST /api/v1/offramp/transak` |
| CEX withdrawal routing | `POST /api/v1/cex/route` |
| Error handling | Typed errors per language |

Examples run against a lightweight mock server by default — no live API or secrets required.

### React (Vite) UI example

A minimal React + Vite app that drives the published hooks (`useQuote`, `useFund`, `useBridgeHealth`) against the same mock server, importing the `sdk` and `react-hooks` workspaces from their TypeScript sources:

```bash
cd examples/react-vite
npm install
npm run dev   # starts the mock server and the Vite dev server together
```

CI lints and builds it via the `React (Vite) Example` job whenever `examples/`, `sdk/src/`, or `hooks/src/` changes. See [react-vite/README.md](react-vite/README.md).

### Client libraries

Use these maintained clients. They are the only ones built and run by CI. Each sends the key as `X-API-Key`, and `/fund` takes `{ signedXdr }`:

The Python and Rust clients are promoted to typed, testable packages rather than copy-paste examples:

| Language | Package | Tests & checks | Install / build |
|----------|---------|----------------|-----------------|
| Python | [`python/c_address_bridge/`](python/c_address_bridge/) — typed client with `py.typed` marker | `python -m unittest discover -s tests` + `mypy` (both run in CI) | `pip install -e .`, published to TestPyPI via [`.github/workflows/publish-python.yml`](../.github/workflows/publish-python.yml) |
| Rust | [`rust/`](rust/) — the `c-address-bridge` crate | `cargo test` (quote/status wire types) + `cargo doc --no-deps`, both run in CI | `cargo build --example bridge` |
| Java | [`sdk/java`](../sdk/java) — Maven artifact `com.caddressbridge:c-address-bridge-sdk` with signing helpers (`Signing`) and retry policies (`RetryPolicy`), extracted from this example (#1220) | `mvn -B test` in the dedicated [Java SDK workflow](../.github/workflows/java-sdk.yml), plus the example wire tests run in the `examples` workflow | `mvn -f sdk/java package` |

The remaining clients are maintained examples:

| Language | Client | Example program |
|----------|--------|-----------------|
| Go | [`go/caddressbridge/`](go/caddressbridge/) | [`go/main.go`](go/main.go) |

The Java example now consumes the extracted SDK artifact instead of shipping its own client; its `pom.xml` depends on `com.caddressbridge:c-address-bridge-sdk`, and CI installs that artifact into the local Maven repository before building the example.

The old single-file clients (`python/client.py`, `go/client.go`, `java/BridgeClient.java`) were removed. They sent `Authorization: Bearer`, used port 8080, and posted an `{address, amount, asset}` body, so the API rejected every request they made.

---

## Quick start (local)

```bash
# Terminal 1 — mock API
node examples/mock-server/server.mjs

# Terminal 2 — pick a language
export BRIDGE_BASE_URL=http://localhost:3099

# Python
cd examples/python && python main.py

# Rust
cd examples/rust && cargo run --example bridge

# Go
cd examples/go && go run .

# Java SDK (builds and tests on LTS Java 21)
cd sdk/java && mvn install

# Java example (needs the SDK artifact installed first)
cd examples/java && mvn -q exec:java
```

---

## Docker (all languages)

```bash
cd examples
docker compose up --build
```

This starts the mock server and runs each language example in sequence.

---

## Package managers

| Language | Install / build |
|----------|-----------------|
| Python | `pip install -e .` (stdlib only at runtime); also on TestPyPI |
| Rust | `cargo build --example bridge`; the crate itself is `c-address-bridge` |
| Go | `go build .` |
| Java | consumes `com.caddressbridge:c-address-bridge-sdk` from [`sdk/java`](../sdk/java); build it first with `mvn -f sdk/java install` | `mvn package` |

---

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `BRIDGE_BASE_URL` | `http://localhost:3099` | Bridge API base URL |
| `BRIDGE_API_KEY` | *(none)* | Optional `X-API-Key` header |
| `MOCK_PORT` | `3099` | Mock server listen port |

Point `BRIDGE_BASE_URL` at a running local API (`http://localhost:3001`) or production endpoint when you are ready to integrate against a real backend.

---

## CI

The `examples` workflow in `.github/workflows/examples.yml` compiles and runs every example against the mock server on each PR.

---

## TypeScript SDK

For JavaScript/TypeScript projects, use the official [`@c-address-bridge/sdk`](../sdk) package, plus the [`@c-address-bridge/react-hooks`](../hooks) package with its optional TanStack Query adapter. These multi-language examples mirror its REST surface for wallets and dApps built in other ecosystems.

## Go module (#1217)

`examples/go` is a versioned Go module (`github.com/C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge-Backend/examples/go`). Tag releases as `examples/go/vX.Y.Z`. It covers quote, fund prepare and status and is tested by the `go-example` CI job.
