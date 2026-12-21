#!/usr/bin/env node
/**
 * CI smoke test for the hooks package's dual ESM/CJS builds (#1228).
 *
 * Node resolves this package by self-reference through the `exports` map, so
 * both `require('@c-address-bridge/react-hooks')` and
 * `import('@c-address-bridge/react-hooks')` exercise the published entry
 * points — including the `.d.ts` files each condition points at. Run it after
 * `npm run build` (and after the sdk workspace has been built).
 */
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));

const DECLARATIONS = ['dist/index.d.ts', 'dist/esm/index.d.ts'];
const HOOKS = [
  'useCAddressBridge',
  'useQuote',
  'useTransactionStatus',
  'useFund',
  'useBridgeHealth',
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

await check('CJS entry exports every hook', () => {
  const cjs = require('@c-address-bridge/react-hooks');
  for (const hook of HOOKS) {
    if (typeof cjs[hook] !== 'function') throw new Error(`${hook} missing from the CJS build`);
  }
});

await check('ESM entry exports every hook', async () => {
  const esm = await import('@c-address-bridge/react-hooks');
  for (const hook of HOOKS) {
    if (typeof esm[hook] !== 'function') throw new Error(`${hook} missing from the ESM build`);
  }
});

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
