# c-address-bridge (Python)

A typed Python client package for the C-Address Onboarding Bridge REST API, promoted from the earlier copy-paste example layout. It is stdlib-only at runtime (no third-party dependencies) and ships inline type hints plus a `py.typed` marker, so mypy sees the full public API.

## Installation

Published to TestPyPI (built by `.github/workflows/publish-python.yml`):

```bash
pip install --index-url https://test.pypi.org/simple/ c-address-bridge
```

For local development:

```bash
cd examples/python
pip install -e .
```

## Usage

```python
from c_address_bridge import BridgeClient

client = BridgeClient.from_env()  # BRIDGE_BASE_URL, optional BRIDGE_API_KEY

health = client.health()
quote = client.get_quote("XLM", "10000000", "CAAQ...C526")
print(quote["estimatedFee"], quote["expectedReceive"])

prepared = client.prepare_funding(
    "GABAEA...AEJXA", "CAAQ...C526", "CABQ...AMBQGCK3", "10000000", memo="onboarding"
)
# Sign prepared["unsignedXdr"] with the source key (e.g. stellar-sdk), then:
funded = client.submit_signed_xdr(prepared["unsignedXdr"])
status = client.get_status(funded["hash"])
print(status["status"])
```

Every method returns a typed dict (`Quote`, `TransactionStatus`, `FundingResult`, …) and every non-2xx response raises a typed error (`AuthError`, `RateLimitError`, `ServerError`, …) with `status_code` and `retryable` attributes.

## Environment

| Variable | Default | Description |
|---|---|---|
| `BRIDGE_BASE_URL` | `http://localhost:3099` | Bridge API base URL |
| `BRIDGE_API_KEY` | *(none)* | Optional `X-API-Key` header |

For local runs, start the mock server first: `node examples/mock-server/server.mjs`, then `python main.py`.

## Tests and type checks

```bash
python -m unittest discover -s tests   # unit tests (quote and status included)
mypy                                    # type-checks c_address_bridge and tests
```

Both run in CI: `.github/workflows/examples.yml` type-checks and tests the package, and the publish workflow re-runs them before uploading to TestPyPI.
