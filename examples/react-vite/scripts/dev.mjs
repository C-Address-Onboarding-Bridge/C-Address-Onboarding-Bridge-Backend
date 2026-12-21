#!/usr/bin/env node
/**
 * One-command dev loop (#1229): starts the repo's mock bridge API and the Vite
 * dev server together, and tears both down on Ctrl-C.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mockServer = path.resolve(appRoot, '../mock-server/server.mjs');
const viteBin = path.resolve(appRoot, 'node_modules/vite/bin/vite.js');

const children = [
  spawn(process.execPath, [mockServer], { stdio: 'inherit' }),
  spawn(process.execPath, [viteBin], { stdio: 'inherit', cwd: appRoot }),
];

let shuttingDown = false;
const shutdown = (code = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) child.kill('SIGTERM');
  process.exit(code);
};

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
for (const child of children) child.on('exit', (code) => shutdown(code ?? 0));
