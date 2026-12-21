/**
 * Deterministic load-test dataset generator (#1202).
 * Usage: npx tsx scripts/generate-load-dataset.ts --tenants 100 --transactions 10000 --seed 42
 */
import { writeFileSync } from 'node:fs';

function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface GeneratorOptions { tenants: number; transactions: number; seed: number }
export interface Dataset { tenants: Array<{ id: string; name: string }>; transactions: Array<{ id: string; tenantId: string; amount: number; kind: string }> }

export function generateDataset(options: GeneratorOptions): Dataset {
  const random = mulberry32(options.seed);
  const kinds = ['deposit', 'withdrawal', 'quote', 'fund'];
  const tenants = Array.from({ length: options.tenants }, (_, i) => ({ id: `tenant-${i}`, name: `Tenant ${i}` }));
  const transactions = Array.from({ length: options.transactions }, (_, i) => ({
    id: `tx-${i}`,
    tenantId: tenants[Math.floor(random() * tenants.length)].id,
    amount: Math.round(random() * 1_000_000) / 100,
    kind: kinds[Math.floor(random() * kinds.length)],
  }));
  return { tenants, transactions };
}

if (process.argv[1]?.endsWith('generate-load-dataset.ts')) {
  const arg = (name: string, fallback: number) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? Number(process.argv[i + 1]) : fallback;
  };
  const data = generateDataset({ tenants: arg('tenants', 100), transactions: arg('transactions', 10000), seed: arg('seed', 42) });
  writeFileSync(process.argv[arg('out', 0) + 1] ?? 'load-dataset.json', JSON.stringify(data));
  console.log(`Generated ${data.tenants.length} tenants and ${data.transactions.length} transactions.`);
}
