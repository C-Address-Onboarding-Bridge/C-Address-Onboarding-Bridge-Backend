# c-address-bridge (Rust)

A typed Rust client crate for the C-Address Onboarding Bridge REST API. It is promoted from the earlier single-example layout into a reusable library crate with tests and docs, so Rust integrators can depend on it instead of copying example code.

## Usage

```toml
[dependencies]
c-address-bridge = "0.1"
```

```rust
use c_address_bridge::BridgeClient;

#[tokio::main]
async fn main() -> Result<(), c_address_bridge::BridgeError> {
    let client = BridgeClient::from_env(); // BRIDGE_BASE_URL, optional BRIDGE_API_KEY

    let quote = client
        .get_quote("XLM", "10000000", "CAAQ...C526")
        .await?;
    println!("fee {} stroops, receive {}", quote.estimated_fee, quote.expected_receive);

    let funded = client.submit_signed_xdr("AAAA...").await?;
    let status = client.get_status(&funded.hash).await?;
    println!("status: {}", status.status);

    Ok(())
}
```

## Coverage

| Flow | Client method |
|---|---|
| Health | `health()` |
| Quote | `get_quote(source_asset, amount, target_address)` |
| Funding | `prepare_funding(body)` → sign → `submit_signed_xdr(signed_xdr)` |
| Transaction status | `get_status(tx_hash)` |
| Offramp widgets | `create_moonpay_url(body)`, `create_transak_url(body)` |
| CEX withdrawal routing | `route_cex_withdrawal(body)` |

Every method returns typed results (`Quote`, `TransactionStatus`, `FundingResult`, …) and errors surface as `BridgeError` with the HTTP status and server message preserved.

## Environment

| Variable | Default | Description |
|---|---|---|
| `BRIDGE_BASE_URL` | `http://localhost:3099` | Bridge API base URL |
| `BRIDGE_API_KEY` | *(none)* | Optional `X-API-Key` header |

For local runs, start the mock server first: `node examples/mock-server/server.mjs`.

## Tests and docs

```bash
cargo test          # integration tests covering quote and status wire types
cargo doc --no-deps  # renders crate documentation
cargo run --example bridge  # end-to-end flow against the mock server
```

`cargo test` and `cargo doc` both run in CI (`.github/workflows/examples.yml`). The runnable end-to-end example lives in `examples/bridge.rs` inside this crate.
