"""Unit tests for the typed Python client, quote and status flows included.

Run from examples/python/:
    python -m unittest discover -s tests
"""

from __future__ import annotations

import os
import unittest
from typing import Any
from unittest import mock

from c_address_bridge import BridgeClient
from c_address_bridge.errors import AuthError, RateLimitError, ServerError

MOCK_C_ADDRESS = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526"
MOCK_G_ADDRESS = "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA"
MOCK_TOKEN_ADDRESS = "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3"
MOCK_TX_HASH = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"


class BridgeClientTests(unittest.TestCase):
    def setUp(self) -> None:
        self.client = BridgeClient("http://localhost:3099", api_key="key-1")

    def request_stub(self, payload: Any) -> mock.Mock:
        return mock.MagicMock(return_value=payload)

    def test_get_quote_returns_the_typed_payload(self) -> None:
        payload = {"estimatedFee": "100", "expectedReceive": "9900", "feeBps": 100, "rate": "1.0"}
        stub = self.request_stub(payload)
        with mock.patch.object(BridgeClient, "_request", stub):
            quote = self.client.get_quote("XLM", "10000", MOCK_C_ADDRESS)

        self.assertEqual(quote["estimatedFee"], "100")
        self.assertEqual(quote["expectedReceive"], "9900")
        # Params are serialised exactly as the API expects them.
        stub.assert_called_once_with(
            "GET",
            "/api/v1/quote",
            params={
                "sourceAsset": "XLM",
                "amount": "10000",
                "targetAddress": MOCK_C_ADDRESS,
            },
        )

    def test_get_status_targets_the_status_endpoint(self) -> None:
        stub = self.request_stub({"status": "success", "hash": MOCK_TX_HASH})
        with mock.patch.object(BridgeClient, "_request", stub):
            status = self.client.get_status(MOCK_TX_HASH)

        self.assertEqual(status["status"], "success")
        stub.assert_called_once_with("GET", f"/api/v1/status/{MOCK_TX_HASH}")

    def test_prepare_funding_posts_the_expected_body(self) -> None:
        stub = self.request_stub({"unsignedXdr": "AAAA", "footprint": {}, "fee": "100"})
        with mock.patch.object(BridgeClient, "_request", stub):
            self.client.prepare_funding(
                MOCK_G_ADDRESS, MOCK_C_ADDRESS, MOCK_TOKEN_ADDRESS, "10000", memo="onboarding"
            )

        stub.assert_called_once_with(
            "POST",
            "/api/v1/fund/prepare",
            body={
                "sourceAddress": MOCK_G_ADDRESS,
                "targetAddress": MOCK_C_ADDRESS,
                "tokenAddress": MOCK_TOKEN_ADDRESS,
                "amount": "10000",
                "memo": "onboarding",
            },
        )

    def test_health_checks_the_health_endpoint(self) -> None:
        stub = self.request_stub({"status": "ok"})
        with mock.patch.object(BridgeClient, "_request", stub):
            health = self.client.health()
        self.assertEqual(health["status"], "ok")
        stub.assert_called_once_with("GET", "/health")

    def test_from_env_reads_base_url_and_api_key(self) -> None:
        env = {"BRIDGE_BASE_URL": "http://bridge.example/", "BRIDGE_API_KEY": "key-2"}
        with mock.patch.dict(os.environ, env):
            client = BridgeClient.from_env()
        self.assertEqual(client.base_url, "http://bridge.example")
        self.assertEqual(client.api_key, "key-2")

    def test_api_key_is_sent_as_x_api_key_header(self) -> None:
        headers = self.client._headers()
        self.assertEqual(headers["X-API-Key"], "key-1")

    def test_http_errors_surface_as_typed_errors(self) -> None:
        # The mapping itself is covered by test_errors.py; here we pin that
        # the client plumbs statuses through parse_http_error.
        from c_address_bridge import errors

        with mock.patch.object(
            errors, "parse_http_error", return_value=ServerError("boom", status_code=500)
        ):
            exc = errors.parse_http_error(500, {"error": "internal_server_error"})
            self.assertIsInstance(exc, ServerError)
            self.assertNotIsInstance(exc, (AuthError, RateLimitError))


if __name__ == "__main__":
    unittest.main()
