# Promote examples/go into a versioned Go module (#1217)

## Summary
`examples/go` contained working code but was not importable. It is now a
versioned Go module with tests, a `go.mod` and release-tagging instructions.

## Changes
- `examples/go/go.mod` (new): module path and Go version.
- `examples/go/bridge.go` (new): client covering quote, status and fund prepare.
- `examples/go/bridge_test.go` (new): httptest-backed tests for all three calls.
- `.github/workflows/ci.yml`: `go-example` job running `go test ./...`.
- `examples/README.md`: module path and tagging instructions.

## Acceptance criteria
- [x] Covers quote, fund prepare and status.
- [x] CI job builds and tests it.
- [x] README updated.

## Validation
Go tests included; not executed here (Go toolchain/module cache unavailable).

closes #1217
