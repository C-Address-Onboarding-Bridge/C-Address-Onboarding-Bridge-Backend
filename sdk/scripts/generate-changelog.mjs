/** Generate sdk/CHANGELOG.md from conventional commits scoped to `sdk` (#1210). */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const log = execFileSync('git', ['log', '--pretty=%s%x00%b%x00', '--grep=^.*(sdk)!:', '--grep=^feat(sdk):', '--grep=^fix(sdk):'], { encoding: 'utf8' });
const entries = log.split('\0').filter(Boolean).map((s) => s.trim()).filter((s) => s && !s.startsWith('Merge'));
const breaking = entries.filter((s) => s.includes('BREAKING CHANGE') || s.includes('(sdk)!:'));
const changes = entries.filter((s) => !breaking.includes(s));

const lines = ['# Changelog', '', 'Generated from conventional commits scoped to `sdk`.', '', '## Unreleased', ''];
if (breaking.length) lines.push('### BREAKING CHANGES', ...breaking.map((s) => `- ${s}`), '');
if (changes.length) lines.push('### Changes', ...changes.map((s) => `- ${s}`), '');
writeFileSync('sdk/CHANGELOG.md', lines.join('\n'));
console.log(`Wrote sdk/CHANGELOG.md (${entries.length} entries)`);
