# ADR-011: OAuth2 client credentials alongside API keys

**Status**: Accepted
**Date**: 2026-12-21
**Amends**: [ADR-009](adr-009-security-architecture.md) ("OAuth 2.0 / JWT: rejected for initial launch")

## Context

ADR-009 rejected OAuth for launch because it needed an external authorization
server. Partners now ask for the client-credentials grant: their platforms
rotate short-lived tokens rather than holding a long-lived key on every host.

## Decision

The API is its own authorization server for one grant only: **client
credentials** (RFC 6749 §4.4). API keys stay exactly as they are.

- An admin creates an OAuth client **for an existing API key** (its tenant),
  with a subset of that key's scopes. The client secret is shown once and
  stored as SHA-256.
- `POST /api/v1/oauth/token` (form-encoded, client authentication by HTTP Basic or
  body) returns an **opaque** bearer token, valid `OAUTH_TOKEN_TTL_SECONDS`
  (900 by default, 60–3600).
- Tokens are stored hashed and checked on every request against the store **and**
  the tenant key: effective scopes = token ∩ key's current scopes. Revoking the
  token (`POST /api/v1/oauth/revoke`, RFC 7009), the client, or the key ends
  access at once.
- `Authorization: Bearer` is accepted wherever `X-Api-Key` is. Both produce the
  same `req.apiKeyRecord` and `req.resolvedScopes`, so `requireScopes()` and
  tenant scoping are unchanged. A request with an `X-Api-Key` is handled by the
  unchanged API-key path.
- Request signing (#1026) is per API key; bearer-authenticated requests have no
  signing secret and are exempt. The bearer token is the credential.

## Why opaque tokens, not JWTs

Revocation is a row update with no deny-list cache, a token can't outlive a
revoked key, and there is no signing key to rotate or leak. The cost is one indexed
lookup per request, which the API already pays for keys.

## Consequences

- New tables `oauth_clients`, `oauth_tokens` (migration 018); in-memory fallback
  without a database (single process only).
- Issuance, denial, revocation and client changes are audited.
- Not supported: authorization code, refresh tokens, JWT access tokens, external IdPs.
