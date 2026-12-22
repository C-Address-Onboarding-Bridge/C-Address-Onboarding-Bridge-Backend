//! Integration tests for the promoted `c-address-bridge` crate.
//!
//! They pin the wire types the crate deserialises for the quote and status
//! endpoints, so a serde rename or a field-type change fails CI here instead of
//! at an integrator's build.

use c_address_bridge::types::{Quote, TransactionStatus};
use serde_json::json;

#[test]
fn deserialises_a_quote_response() {
    let value = json!({
        "estimatedFee": "100",
        "expectedReceive": "9900",
        "feeBps": 100,
        "rate": "1.0",
    });

    let quote: Quote = serde_json::from_value(value).expect("quote payload should parse");
    assert_eq!(quote.estimated_fee, "100");
    assert_eq!(quote.expected_receive, "9900");
    assert_eq!(quote.fee_bps, 100);
    assert_eq!(quote.rate, "1.0");
}

#[test]
fn rejects_a_quote_payload_missing_required_fields() {
    let value = json!({ "estimatedFee": "100" });
    let parsed = serde_json::from_value::<Quote>(value);
    assert!(parsed.is_err(), "quotes without fee/rate fields must not parse");
}

#[test]
fn deserialises_a_transaction_status() {
    let value = json!({
        "status": "success",
        "hash": "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
    });

    let status: TransactionStatus =
        serde_json::from_value(value).expect("status payload should parse");
    assert_eq!(status.status, "success");
    assert_eq!(
        status.hash,
        "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"
    );
}

#[test]
fn deserialises_a_failed_transaction_status() {
    let value = json!({ "status": "failed", "hash": "deadbeef" });
    let status: TransactionStatus = serde_json::from_value(value).expect("status should parse");
    assert_eq!(status.status, "failed");
}

#[test]
fn serialises_a_fund_prepare_body_with_camel_case_keys() {
    use c_address_bridge::types::FundPrepareBody;

    let body = FundPrepareBody {
        source_address: "G_SOURCE",
        target_address: "C_TARGET",
        token_address: "C_TOKEN",
        amount: "10000",
        memo: "",
    };

    let value = serde_json::to_value(&body).expect("body should serialise");
    assert_eq!(value["sourceAddress"], "G_SOURCE");
    assert_eq!(value["targetAddress"], "C_TARGET");
    assert_eq!(value["tokenAddress"], "C_TOKEN");
    assert_eq!(value["amount"], "10000");
    assert_eq!(value["memo"], "");
}
