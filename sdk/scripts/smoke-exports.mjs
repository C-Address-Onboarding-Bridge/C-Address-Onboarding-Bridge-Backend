#!/usr/bin/env node
/**
 * CI smoke test for the SDK's dual ESM/CJS builds (#1228).
 *
 * Node resolves this package by self-reference through the `exports` map, so
 * both `require('@c-address-bridge/sdk')` and
 * `import('@c-address-bridge/sdk')` prove the map itself — not a path — works
 * for real consumers. Run it after `npm run build`.
 */
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));

const SUBPATHS = ['.', './core', './offline', './events', './telemetry', './pagination', './errors', './testing'];
const DECLARATIONS = [
  'dist/index.d.ts',
  'dist/esm/index.d.ts',
  'dist/testing/index.d.ts',
  'dist/esm/testing/index.d.ts',
];

const failures = [];

async function check(label, fn) {
  try {
    await fn();
    console.log(`ok   ${label}`);
  } catch (err) {
    failures.push(`${label}: ${err?.message ?? err}`);
  }
}

const specifier = (sub) => (sub === '.' ? '@c-address-bridge/sdk' : `@c-address-bridge/sdk${sub}`);

await check('CJS root entry exports BridgeClient and utils', () => {
  const sdk = require('@c-address-bridge/sdk');
  if (typeof sdk.BridgeClient !== 'function') throw new Error('BridgeClient missing from the CJS build');
  if (typeof sdk.utils.generateIdempotencyKey !== 'function') throw new Error('utils missing from the CJS build');
});

for (const sub of SUBPATHS) {
  await check(`CJS require resolves '${sub}'`, () => {
    require(specifier(sub));
  });
  await check(`ESM import resolves '${sub}'`, async () => {
    await import(specifier(sub));
  });
}

for (const decl of DECLARATIONS) {
  await check(`types resolve: ${decl}`, async () => {
    await access(path.join(root, decl));
  });
}

if (failures.length > 0) {
  console.error(`exports smoke test failed (${failures.length}):`);
  for (const f of failures) console.error(` - ${f}`);
  process.exit(1);
}
console.log('exports smoke test passed for ESM and CJS consumers');
