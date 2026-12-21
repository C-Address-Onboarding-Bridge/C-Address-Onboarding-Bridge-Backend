// Pure month arithmetic for monthly partitions (#1196). DB behaviour: db/partitions.db.test.ts.
import { describe, expect, it } from 'vitest';
import { monthRange, monthsToCover } from '../services/partitions';

describe('monthRange', () => {
  it('covers one UTC month in epoch ms, half-open', () => {
    const r = monthRange(Date.UTC(2026, 11, 21, 15, 30));
    expect(r).toEqual({ suffix: 'y2026m12', fromMs: Date.UTC(2026, 11, 1), toMs: Date.UTC(2027, 0, 1) });
  });

  it('shifts across year boundaries both ways', () => {
    expect(monthRange(Date.UTC(2026, 11, 5), 1).suffix).toBe('y2027m01');
    expect(monthRange(Date.UTC(2026, 0, 5), -1).suffix).toBe('y2025m12');
    expect(monthRange(Date.UTC(2026, 0, 5), -13).suffix).toBe('y2024m12');
  });

  it('uses UTC, not the local zone, at a month edge', () => {
    expect(monthRange(Date.UTC(2026, 1, 28, 23, 59, 59, 999)).suffix).toBe('y2026m02');
    expect(monthRange(Date.UTC(2026, 2, 1)).suffix).toBe('y2026m03');
  });
});

describe('monthsToCover', () => {
  const now = Date.UTC(2026, 11, 21);
  it('this month plus N ahead', () => {
    expect(monthsToCover(now, 2).map((m) => m.suffix)).toEqual(['y2026m12', 'y2027m01', 'y2027m02']);
  });
  it('reaches back to the oldest parked row', () => {
    expect(monthsToCover(now, 0, Date.UTC(2026, 8, 30)).map((m) => m.suffix)).toEqual([
      'y2026m09',
      'y2026m10',
      'y2026m11',
      'y2026m12',
    ]);
  });
  it('ignores a "from" in the future', () => {
    expect(monthsToCover(now, 0, Date.UTC(2027, 5, 1)).map((m) => m.suffix)).toEqual(['y2026m12']);
  });
});
