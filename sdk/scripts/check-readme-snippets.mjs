/** Type-check fenced TypeScript snippets from sdk/README.md (#1212). */
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const readme = readFileSync('sdk/README.md', 'utf8');
const blocks = [...readme.matchAll(/```(ts|typescript)\n([\s\S]*?)```/g)]
  .filter((m) => !m[2].includes('// sdk-no-check'))
  .map((m) => m[2]);

if (!blocks.length) { console.log('No README snippets to check.'); process.exit(0); }
const dir = mkdtempSync(join(tmpdir(), 'sdk-readme-'));
blocks.forEach((code, i) => writeFileSync(join(dir, `snippet-${i}.ts`), code));
execFileSync('npx', ['tsc', '--noEmit', '--skipLibCheck', '--moduleResolution', 'node', ...blocks.map((_, i) => join(dir, `snippet-${i}.ts`))], { stdio: 'inherit' });
console.log(`Checked ${blocks.length} README snippet(s).`);
