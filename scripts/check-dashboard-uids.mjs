#!/usr/bin/env node
// Fails when two Grafana dashboards share a uid, a title or a file name, or
// when a dashboard file is not valid JSON (#1256). The file-name rule catches
// a copied dashboard whose uid and title were edited. Grafana silently keeps only one
// of two dashboards with the same uid, which is how a duplicate went unnoticed.
//
//   node scripts/check-dashboard-uids.mjs [dir ...]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const roots = process.argv.slice(2).length ? process.argv.slice(2) : ['monitoring', 'infrastructure'];

function* jsonFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'node_modules') yield* jsonFiles(p);
    } else if (name.endsWith('.json') && p.includes('dashboards')) {
      yield p;
    }
  }
}

const byUid = new Map();
const byTitle = new Map();
const byName = new Map();
let failed = false;

for (const root of roots) {
  for (const file of jsonFiles(root)) {
    let dash;
    try {
      dash = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      console.error(`${file}: invalid JSON (${err.message})`);
      failed = true;
      continue;
    }
    if (!dash.uid) {
      console.error(`${file}: dashboard has no uid`);
      failed = true;
      continue;
    }
    for (const [map, key] of [[byUid, dash.uid], [byTitle, dash.title], [byName, basename(file)]]) {
      if (!key) continue;
      map.set(key, [...(map.get(key) ?? []), file]);
    }
  }
}

for (const [label, map] of [['uid', byUid], ['title', byTitle], ['file name', byName]]) {
  for (const [key, files] of map) {
    if (files.length > 1) {
      console.error(`duplicate dashboard ${label} "${key}":\n  ${files.join('\n  ')}`);
      failed = true;
    }
  }
}

if (failed) process.exit(1);
console.log(`${byUid.size} dashboards, all uids, titles and file names unique`);
