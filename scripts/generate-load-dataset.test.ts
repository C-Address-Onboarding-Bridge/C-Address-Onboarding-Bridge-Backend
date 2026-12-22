import { describe, expect, it } from 'vitest';
import { generateDataset } from './generate-load-dataset';

describe('load dataset generator (#1202)', () => {
  it('is deterministic for a seed and configurable in size', () => {
    const a = generateDataset({ tenants: 5, transactions: 20, seed: 42 });
    const b = generateDataset({ tenants: 5, transactions: 20, seed: 42 });
    expect(a).toEqual(b);
    expect(a.tenants).toHaveLength(5);
    expect(a.transactions).toHaveLength(20);
    expect(generateDataset({ tenants: 2, transactions: 3, seed: 1 }).transactions).toHaveLength(3);
  });
});
