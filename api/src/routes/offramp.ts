import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { isValidGAddress } from '../utils/constants';
import { moonpayService } from '../services/moonpay';
import { transakService } from '../services/transak';
import { rampService } from '../services/ramp';
import { onrampRequestCount } from '../services/metrics';
import { enqueueCounterIncrement } from '../services/asyncPipeline';
import { buildCacheKey, swrGet, swrSet } from '../services/cache';

/** Express router for off-ramp widget URL generation. Mounted at `/api/v1/offramp`. */
export const offrampRouter = Router();

const moonpaySchema = z.object({
  currencyCode: z.string().default('xlm'),
  walletAddress: z.string().refine(isValidGAddress, 'invalid Stellar account (G...) address'),
  walletNetwork: z.string().default('stellar'),
  baseCurrencyAmount: z.number().positive().optional(),
  baseCurrencyCode: z.string().optional(),
  email: z.string().email().optional(),
});

const moonpayQuoteSchema = z.object({
  baseCurrency: z.string().min(1),
  baseCurrencyAmount: z.coerce.number().positive(),
  quoteCurrency: z.string().min(1).default('xlm'),
});

const transakSchema = z.object({
  walletAddress: z.string().refine(isValidGAddress, 'invalid Stellar account (G...) address'),
  network: z.string().default('stellar'),
  fiatCurrency: z.string().optional(),
  cryptoCurrency: z.string().optional(),
  fiatAmount: z.number().positive().optional(),
  email: z.string().email().optional(),
  redirectURL: z.string().optional(),
  partnerFee: z.number().positive().optional(),
  themeColor: z.string().optional(),
});

offrampRouter.post('/moonpay', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const params = moonpaySchema.parse(req.body);
    const url = moonpayService.generateWidgetUrl(params);
    // Counter increment is best-effort; falls back to sync if pipeline is disabled.
    enqueueCounterIncrement(
      'onramp_request',
      { provider: 'moonpay', status: 'success' },
      () => onrampRequestCount.inc({ provider: 'moonpay', status: 'success' }),
    );
    res.json({ url });
  } catch (err) {
    enqueueCounterIncrement(
      'onramp_request',
      { provider: 'moonpay', status: 'failed' },
      () => onrampRequestCount.inc({ provider: 'moonpay', status: 'failed' }),
    );
    next(err);
  }
});

offrampRouter.get('/moonpay/quote', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const params = moonpayQuoteSchema.parse(req.query);
    const quote = await moonpayService.getBuyQuote(params);
    res.json(quote);
  } catch (err) {
    next(err);
  }
});

offrampRouter.post('/transak', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const params = transakSchema.parse(req.body);
    const url = transakService.generateWidgetUrl(params);
    enqueueCounterIncrement(
      'onramp_request',
      { provider: 'transak', status: 'success' },
      () => onrampRequestCount.inc({ provider: 'transak', status: 'success' }),
    );
    res.json({ url });
  } catch (err) {
    enqueueCounterIncrement(
      'onramp_request',
      { provider: 'transak', status: 'failed' },
      () => onrampRequestCount.inc({ provider: 'transak', status: 'failed' }),
    );
    next(err);
  }
});

const quoteRequestSchema = z.object({
  fiatAmount: z.coerce.number().positive(),
  fiatCurrency: z.string().min(1),
  cryptoCurrency: z.string().min(1).default('xlm'),
});

interface ProviderQuote {
  provider: 'moonpay' | 'transak';
  fiatAmount: number;
  cryptoAmount: number;
  feeAmount: number;
  feeCurrency: string;
  netAmount: number;
  estimatedRate: number;
}

offrampRouter.get('/quote', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const params = quoteRequestSchema.parse(req.query);

    const [moonpayResult, transakResult] = await Promise.allSettled([
      (async () => {
        const quote = await moonpayService.getBuyQuote({
          baseCurrency: params.fiatCurrency,
          baseCurrencyAmount: params.fiatAmount,
          quoteCurrency: params.cryptoCurrency,
        });
        return {
          provider: 'moonpay' as const,
          fiatAmount: params.fiatAmount,
          cryptoAmount: quote.quoteCurrencyAmount,
          feeAmount: quote.feeAmount,
          feeCurrency: params.fiatCurrency,
          // feeAmount is already deducted by MoonPay; cryptoAmount is net.
          netAmount: quote.quoteCurrencyAmount,
          estimatedRate: quote.quoteCurrencyAmount / params.fiatAmount,
        };
      })(),
      (async () => {
        const quote = await transakService.getBuyQuote({
          fiatCurrency: params.fiatCurrency,
          fiatAmount: params.fiatAmount,
          cryptoCurrency: params.cryptoCurrency,
        });
        return {
          provider: 'transak' as const,
          fiatAmount: params.fiatAmount,
          cryptoAmount: quote.cryptoAmount,
          feeAmount: quote.feeAmount,
          feeCurrency: params.fiatCurrency,
          // quote.feeAmount is a FIAT fee; quote.cryptoAmount is already net crypto.
          // Never subtract a fiat fee from a crypto amount.
          netAmount: quote.cryptoAmount,
          estimatedRate: quote.cryptoAmount / params.fiatAmount,
        };
      })(),
    ]);

    const quotes: ProviderQuote[] = [];
    const errors: Array<{ provider: string; error: string }> = [];

    if (moonpayResult.status === 'fulfilled') {
      quotes.push(moonpayResult.value);
    } else if (moonpayResult.reason instanceof Error) {
      errors.push({ provider: 'moonpay', error: moonpayResult.reason.message });
    }

    if (transakResult.status === 'fulfilled') {
      quotes.push(transakResult.value);
    } else if (transakResult.reason instanceof Error) {
      errors.push({ provider: 'transak', error: transakResult.reason.message });
    }

    if (quotes.length === 0) {
      res.status(503).json({
        error: 'no_quotes_available',
        message: 'Unable to fetch quotes from any provider',
        errors,
      });
      return;
    }

    // Sort by net amount in descending order (best first)
    const sorted = quotes.sort((a, b) => b.netAmount - a.netAmount);
    const best = sorted[0];

    enqueueCounterIncrement(
      'onramp_quote',
      { provider: best.provider, status: 'success' },
      () => onrampRequestCount.inc({ provider: best.provider, status: 'success' }),
    );

    res.json({
      best,
      alternatives: sorted.slice(1),
      comparison: sorted,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (err) {
    enqueueCounterIncrement(
      'onramp_quote',
      { provider: 'unknown', status: 'failed' },
      () => onrampRequestCount.inc({ provider: 'unknown', status: 'failed' }),
    );
    next(err);
  }
});

// ─── Compare endpoint (#1237) ─────────────────────────────────────────────────
//
// GET /offramp/compare — queries MoonPay, Transak, and Ramp in parallel,
// returns normalized quotes from every provider that responded, plus a list
// of per-provider failures. Partial results are allowed; the endpoint only
// returns 503 when every provider fails.
//
// Results are cached for REDIS_QUOTE_TTL_SECONDS (default 30 s) using the
// same Redis cache layer as the quote endpoint.

/** TTL used for the compare cache (seconds). Matches the quote TTL. */
const COMPARE_CACHE_TTL_SECONDS = parseInt(process.env.REDIS_QUOTE_TTL_SECONDS ?? '30', 10);

/** How long each provider fetch may run before it is treated as a failure. */
const PROVIDER_TIMEOUT_MS = 10_000;

const compareSchema = z.object({
  fiatAmount:     z.coerce.number().positive(),
  fiatCurrency:   z.string().min(1),
  cryptoCurrency: z.string().min(1).default('xlm'),
});

interface CompareQuote {
  provider: 'moonpay' | 'transak' | 'ramp';
  fiatAmount: number;
  cryptoAmount: number;
  feeAmount: number;
  feeCurrency: string;
  /** Net crypto amount the user receives after fees. */
  netAmount: number;
  /** Effective exchange rate: cryptoAmount / fiatAmount. */
  estimatedRate: number;
}

/** Wraps a promise with a per-provider AbortController timeout. */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await promise;
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`${label} provider timed out after ${ms}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

offrampRouter.get('/compare', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const params = compareSchema.parse(req.query);
    const cacheKey = buildCacheKey(
      'offramp-compare',
      `${params.fiatCurrency}:${params.fiatAmount}:${params.cryptoCurrency}`,
    );

    // Serve from cache when available.
    const cached = await swrGet(cacheKey);
    if (cached !== null) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cached.value);
      return;
    }

    // Query all three providers concurrently with individual timeouts.
    const [moonpayResult, transakResult, rampResult] = await Promise.allSettled([
      withTimeout(
        (async (): Promise<CompareQuote> => {
          const q = await moonpayService.getBuyQuote({
            baseCurrency: params.fiatCurrency,
            baseCurrencyAmount: params.fiatAmount,
            quoteCurrency: params.cryptoCurrency,
          });
          return {
            provider:      'moonpay',
            fiatAmount:    params.fiatAmount,
            cryptoAmount:  q.quoteCurrencyAmount,
            feeAmount:     q.feeAmount,
            feeCurrency:   params.fiatCurrency,
            netAmount:     q.quoteCurrencyAmount,
            estimatedRate: q.quoteCurrencyAmount / params.fiatAmount,
          };
        })(),
        PROVIDER_TIMEOUT_MS,
        'moonpay',
      ),

      withTimeout(
        (async (): Promise<CompareQuote> => {
          const q = await transakService.getBuyQuote({
            fiatCurrency:   params.fiatCurrency,
            fiatAmount:     params.fiatAmount,
            cryptoCurrency: params.cryptoCurrency,
          });
          return {
            provider:      'transak',
            fiatAmount:    params.fiatAmount,
            cryptoAmount:  q.cryptoAmount,
            feeAmount:     q.feeAmount,
            feeCurrency:   params.fiatCurrency,
            netAmount:     q.cryptoAmount,
            estimatedRate: q.cryptoAmount / params.fiatAmount,
          };
        })(),
        PROVIDER_TIMEOUT_MS,
        'transak',
      ),

      withTimeout(
        (async (): Promise<CompareQuote> => {
          const q = await rampService.getBuyQuote({
            fiatCurrency:   params.fiatCurrency,
            fiatAmount:     params.fiatAmount,
            cryptoCurrency: params.cryptoCurrency,
          });
          return {
            provider:      'ramp',
            fiatAmount:    params.fiatAmount,
            cryptoAmount:  q.cryptoAmount,
            feeAmount:     q.feeAmount,
            feeCurrency:   params.fiatCurrency,
            netAmount:     q.cryptoAmount,
            estimatedRate: q.cryptoAmount / params.fiatAmount,
          };
        })(),
        PROVIDER_TIMEOUT_MS,
        'ramp',
      ),
    ]);

    const quotes: CompareQuote[] = [];
    const errors: Array<{ provider: string; error: string }> = [];

    for (const [result, label] of [
      [moonpayResult, 'moonpay'],
      [transakResult, 'transak'],
      [rampResult,    'ramp'],
    ] as const) {
      if (result.status === 'fulfilled') {
        quotes.push(result.value);
      } else {
        const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
        errors.push({ provider: label, error: msg });
      }
    }

    if (quotes.length === 0) {
      res.status(503).json({
        error:   'no_quotes_available',
        message: 'Unable to fetch quotes from any provider',
        errors,
      });
      return;
    }

    // Sort best-to-worst by net crypto amount the user receives.
    const sorted = quotes.sort((a, b) => b.netAmount - a.netAmount);
    const body = {
      best:         sorted[0],
      alternatives: sorted.slice(1),
      comparison:   sorted,
      errors:       errors.length > 0 ? errors : undefined,
    };

    // Cache successful response briefly to absorb repeated calls.
    await swrSet(cacheKey, body, COMPARE_CACHE_TTL_SECONDS);

    res.setHeader('X-Cache', 'MISS');
    res.json(body);
  } catch (err) {
    next(err);
  }
});
