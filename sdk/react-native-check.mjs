/** React Native compatibility check: reject Node built-ins and list polyfills (#1209). */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const NODE_BUILTINS = /from ['"](?:node:)?(?:crypto|fs|path|buffer|stream|http|https|zlib|util|events)['"]/;
const POLYFILLS = ['crypto.getRandomValues', 'URL', 'TextEncoder', 'AbortController'];

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

const offenders = walk('sdk/src').filter((f) => NODE_BUILTINS.test(readFileSync(f, 'utf8')));
if (offenders.length) {
  console.error('React Native: Node built-ins found in:', offenders.join(', '));
  process.exit(1);
}
console.log('React Native: no Node built-ins in sdk/src.');
console.log('Required polyfills: ' + POLYFILLS.join(', '));
