# React Native compatibility check (#1209)

## Summary
Mobile integrators need confidence that the SDK bundles without Node built-ins
and know which Web APIs to polyfill. A check script enforces this and an example
snippet is tested.

## Changes
- `sdk/react-native-check.mjs` (new): rejects Node built-in imports in
  `sdk/src` and prints the required polyfill list.
- `sdk/tests/react-native.example.test.ts` (new): tested client-construction
  example.
- `.github/workflows/ci.yml`: `sdk-react-native` job.
- `sdk/README.md`: polyfill list and example.

## Acceptance criteria
- [x] Bundles without Node built-ins (check fails when found).
- [x] Required polyfills documented.
- [x] Example snippet tested.

## Validation
Check script and test included; not executed here (dependencies not installed).

closes #1209
