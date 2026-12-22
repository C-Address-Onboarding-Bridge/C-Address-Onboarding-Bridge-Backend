import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

// Mock the services before importing the router
vi.mock('../../services/moonpay', () => ({
  moonpayService: {
    getBuyQuote: vi.fn(),
    generateWidgetUrl: vi.fn(),
  },
}));

vi.mock('../../services/transak', () => ({
  transakService: {
    getBuyQuote: vi.fn(),
    generateWidgetUrl: vi.fn(),
  },
}));

vi.mock('../../services/ramp', () => ({
  rampService: {
    getBuyQuote: vi.fn(),
    generateWidgetUrl: vi.fn(),
  },
}));

vi.mock('../../services/cache', () => ({
  buildCacheKey: (ns: string, disc: string) => `${ns}:${disc}`,
  swrGet: vi.fn().mockResolvedValue(null),
  swrSet: vi.fn().mockResolvedValue(undefined),
  CACHE_TTL: { quote: 30 },
}));

vi.mock('../../services/metrics', () => ({
  onrampRequestCount: { inc: vi.fn() },
}));

vi.mock('../../services/asyncPipeline', () => ({
  enqueueCounterIncrement: vi.fn((_name: string, _labels: unknown, fallback: () => void) => fallback()),
}));

import { offrampRouter } from '../offramp';
import { moonpayService } from '../../services/moonpay';
import { transakService } from '../../services/transak';
import { rampService } from '../../services/ramp';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/offramp', offrampRouter);
  return app;
}

describe('GET /offramp/compare', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns quotes from all three providers sorted by netAmount desc', async () => {
    vi.mocked(moonpayService.getBuyQuote).mockResolvedValue({
      quoteCurrencyAmount: 10,
      feeAmount: 1,
      totalAmount: 101,
    });
    vi.mocked(transakService.getBuyQuote).mockResolvedValue({
      cryptoAmount: 11,
      feeAmount: 0.5,
    });
    vi.mocked(rampService.getBuyQuote).mockResolvedValue({
      cryptoAmount: 9,
      feeAmount: 2,
    });

    const app = buildApp();
    const res = await request(app)
      .get('/offramp/compare')
      .query({ fiatAmount: 100, fiatCurrency: 'USD', cryptoCurrency: 'xlm' });

    expect(res.status).toBe(200);
    expect(res.body.best.provider).toBe('transak'); // highest netAmount
    expect(res.body.comparison).toHaveLength(3);
    expect(res.body.errors).toBeUndefined();
  });

  it('returns partial results and records errors when one provider fails', async () => {
    vi.mocked(moonpayService.getBuyQuote).mockRejectedValue(new Error('moonpay down'));
    vi.mocked(transakService.getBuyQuote).mockResolvedValue({ cryptoAmount: 10, feeAmount: 1 });
    vi.mocked(rampService.getBuyQuote).mockResolvedValue({ cryptoAmount: 9.5, feeAmount: 1.5 });

    const app = buildApp();
    const res = await request(app)
      .get('/offramp/compare')
      .query({ fiatAmount: 100, fiatCurrency: 'USD' });

    expect(res.status).toBe(200);
    expect(res.body.comparison).toHaveLength(2);
    expect(res.body.errors).toHaveLength(1);
    expect(res.body.errors[0].provider).toBe('moonpay');
  });

  it('returns 503 when every provider fails', async () => {
    vi.mocked(moonpayService.getBuyQuote).mockRejectedValue(new Error('down'));
    vi.mocked(transakService.getBuyQuote).mockRejectedValue(new Error('down'));
    vi.mocked(rampService.getBuyQuote).mockRejectedValue(new Error('down'));

    const app = buildApp();
    const res = await request(app)
      .get('/offramp/compare')
      .query({ fiatAmount: 100, fiatCurrency: 'USD' });

    expect(res.status).toBe(503);
    expect(res.body.error).toBe('no_quotes_available');
    expect(res.body.errors).toHaveLength(3);
  });

  it('returns 400 for missing required params', async () => {
    const app = buildApp();
    const res = await request(app).get('/offramp/compare');
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});
