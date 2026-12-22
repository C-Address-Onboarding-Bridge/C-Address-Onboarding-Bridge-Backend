import crypto from 'crypto';

/**
 * Ramp Network configuration.
 *
 * Environment variables used by the API server:
 *
 * | Variable              | Default | Description                              |
 * |-----------------------|---------|------------------------------------------|
 * | `RAMP_API_SECRET`     | —       | Webhook signing secret from Ramp dashboard |
 * | `RAMP_HOST_APP_NAME`  | —       | App name shown in the Ramp widget        |
 * | `RAMP_HOST_LOGO_URL`  | —       | App logo URL shown in the Ramp widget    |
 * | `RAMP_ENVIRONMENT`    | `staging` | `staging` or `production`             |
 */
export interface RampConfig {
  /** Webhook signing secret obtained from the Ramp Network dashboard. */
  apiSecret: string;
  /** Human-readable name of the host application displayed in the widget. */
  hostAppName?: string;
  /** URL of the host application logo displayed in the widget. */
  hostLogoUrl?: string;
  environment: 'staging' | 'production';
}

/** Parameters for building a Ramp widget URL. */
export interface RampWidgetParams {
  /** Destination Stellar G-address. */
  walletAddress: string;
  /**
   * Asset to purchase. Ramp uses a `CHAIN_ASSET` format.
   * For XLM on Stellar pass `STELLAR_XLM`.
   */
  swapAsset?: string;
  /** Fiat currency code (e.g. `USD`, `EUR`). */
  fiatCurrency?: string;
  /** Pre-filled fiat amount. */
  fiatValue?: number;
  /** User email pre-fill. */
  userEmailAddress?: string;
  /** URL to redirect to on success. */
  finalUrl?: string;
  /** Unique reference your server can correlate with Ramp webhook events. */
  userAddress?: string;
}

/** Normalized quote returned by `getRampQuote`. */
export interface RampQuote {
  /** Amount of crypto the user will receive. */
  cryptoAmount: number;
  /** Ramp fee in fiat. */
  feeAmount: number;
  /** Fiat currency (e.g. `USD`). */
  fiatCurrency: string;
  /** Ramp asset symbol (e.g. `STELLAR_XLM`). */
  asset: string;
}

const WIDGET_URLS: Record<RampConfig['environment'], string> = {
  staging:    'https://app.demo.ramp.network',
  production: 'https://app.ramp.network',
};

const API_URLS: Record<RampConfig['environment'], string> = {
  staging:    'https://api.demo.ramp.network',
  production: 'https://api.ramp.network',
};

/**
 * Builds a Ramp Network widget URL for purchasing crypto directly to a Stellar address.
 *
 * @param config - Ramp credentials and environment.
 * @param params - Widget configuration.
 * @returns Fully-formed URL to open in a browser or WebView.
 */
export function createRampWidgetUrl(config: RampConfig, params: RampWidgetParams): string {
  const baseUrl = WIDGET_URLS[config.environment];
  const query = new URLSearchParams();

  if (params.swapAsset)        query.set('swapAsset',        params.swapAsset);
  if (params.walletAddress)    query.set('userAddress',       params.walletAddress);
  if (params.fiatCurrency)     query.set('fiatCurrency',      params.fiatCurrency);
  if (params.fiatValue != null) query.set('fiatValue',        String(params.fiatValue));
  if (config.hostAppName)      query.set('hostAppName',       config.hostAppName);
  if (config.hostLogoUrl)      query.set('hostLogoUrl',       config.hostLogoUrl);
  if (params.userEmailAddress) query.set('userEmailAddress',  params.userEmailAddress);
  if (params.finalUrl)         query.set('finalUrl',          params.finalUrl);

  return `${baseUrl}?${query.toString()}`;
}

/**
 * Fetches a real-time quote from the Ramp Network API.
 *
 * @param config - Ramp credentials and environment.
 * @param params - Fiat currency, amount, and asset.
 * @returns Normalized quote or throws on failure.
 */
export async function getRampQuote(
  config: RampConfig,
  params: {
    fiatCurrency: string;
    fiatValue: number;
    /** Ramp asset symbol, e.g. `STELLAR_XLM`. Defaults to `STELLAR_XLM`. */
    swapAsset?: string;
  },
): Promise<RampQuote> {
  const asset = params.swapAsset ?? 'STELLAR_XLM';
  const url = `${API_URLS[config.environment]}/api/host-api/quotes`;
  const query = new URLSearchParams({
    hostApiKey: config.apiSecret,
    fiatCurrency: params.fiatCurrency,
    fiatValue: String(params.fiatValue),
    swapAsset: asset,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  let res: Response;
  try {
    res = await fetch(`${url}?${query.toString()}`, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) throw new Error(`ramp quote failed: ${res.statusText}`);

  const data = (await res.json()) as {
    quotes?: Array<{
      asset?: { symbol?: string };
      cryptoAmount?: string;
      feeAmount?: { amount?: string };
    }>;
  } | null;

  const quote = data?.quotes?.[0];
  if (!quote) throw new Error('ramp quote response returned no quotes');

  const cryptoAmount = Number(quote.cryptoAmount ?? 0);
  const feeAmount    = Number(quote.feeAmount?.amount ?? 0);

  if (!Number.isFinite(cryptoAmount)) {
    throw new Error('ramp quote response missing expected numeric fields');
  }

  return {
    cryptoAmount,
    feeAmount,
    fiatCurrency: params.fiatCurrency,
    asset,
  };
}

/**
 * Verifies a Ramp Network webhook signature.
 *
 * Ramp signs webhooks with the `X-Body-Signature` header containing a
 * base64-encoded RSA-SHA256 signature. When only an HMAC secret is available
 * (as configured by this adapter), the header carries a hex-encoded
 * HMAC-SHA256 over the raw body, prefixed with `sha256=`.
 *
 * @param rawBody - Raw request body string exactly as received.
 * @param signature - Value of the `X-Body-Signature` header.
 * @param apiSecret - Ramp webhook signing secret.
 * @returns `true` when the HMAC signature matches.
 */
export function verifyRampWebhook(rawBody: string, signature: string, apiSecret: string): boolean {
  if (typeof signature !== 'string') return false;

  const prefix = 'sha256=';
  const sigHex = signature.startsWith(prefix)
    ? signature.slice(prefix.length)
    : signature;

  const expected = crypto
    .createHmac('sha256', apiSecret)
    .update(rawBody)
    .digest('hex');

  if (expected.length !== sigHex.length) return false;
  try {
    return crypto.timingSafeEqual(
      Buffer.from(expected, 'hex'),
      Buffer.from(sigHex, 'hex'),
    );
  } catch {
    return false;
  }
}
