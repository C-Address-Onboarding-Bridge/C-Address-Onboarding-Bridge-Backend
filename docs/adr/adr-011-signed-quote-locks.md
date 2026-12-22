# ADR-011: Signed Quote Locks

## Status

Accepted

## Decision

The quote endpoint returns a short-lived, HMAC-signed `quoteId` containing the
API-key identity, asset, amount, destination, and expiry. Funding requests may
present that identifier; the API verifies the signature, caller binding, and
expiry before accepting the request. The signing secret is configured outside
the repository and the default development value must not be used in production.

## Rationale

This prevents a displayed quote from being silently replaced by a different
fee or rebate before the user submits the transaction, while keeping the API
stateless and avoiding storage for every quote.
