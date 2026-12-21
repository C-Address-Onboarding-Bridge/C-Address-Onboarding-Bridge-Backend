# Address deny list (#1182)

Admins can deny Stellar addresses. Requests to `/api/{v1,v2}/fund` (all variants:
`/`, `/prepare`, `/batch`, `/direct`) and `/api/{v1,v2}/cex/route` that involve a
denied address are refused with `403 address_denied` **before** the handler
runs, so before any RPC simulation, submission or exchange call.

## What is checked

- Body fields: `targetAddress`, `sourceAddress`, `tokenAddress`, `targetCAddress`,
  `address`, `destination`, `target`, and the same inside `recipients[]`.
- The signed XDR, decoded locally: fee-bump source, transaction and operation
  sources, payment destinations, the invoked contract, and every address inside
  contract-call arguments, however deeply nested.
- Addresses are compared in canonical form. Muxed `M…` accounts match their `G…`
  base account.

The check is one indexed query per request against Postgres, so a new entry
applies on every replica at once. If the lookup fails, the request is refused
(`503 deny_list_unavailable`).

## Admin API (scope `admin:keys`)

```
GET    /api/v1/admin/deny-list
POST   /api/v1/admin/deny-list            { "address": "G…|M…|C…", "reason": "3-500 chars" }
DELETE /api/v1/admin/deny-list/{address}  { "reason": "optional" }
```

Each entry records `reason`, `addedBy` (the admin key id) and `addedAt`. Adding,
removing, and every blocked request are written to the integrity audit log
(`admin_operation` with `event` `deny_list.added` / `deny_list.removed` /
`deny_list.blocked`). The caller of a blocked request sees which address was
refused, not why.
