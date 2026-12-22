import { getRampQuote, createRampWidgetUrl, type RampConfig } from '../../../../offramp/ramp.js';

/** Ramp Network service for the API server. Reads env vars set in `.env` / Secrets Manager. */
export class RampService {
  private config: RampConfig;

  constructor() {
    this.config = {
      apiSecret:   process.env.RAMP_API_SECRET ?? '',
      hostAppName: process.env.RAMP_HOST_APP_NAME ?? 'C-Address Bridge',
      hostLogoUrl: process.env.RAMP_HOST_LOGO_URL,
      environment: (process.env.RAMP_ENVIRONMENT ?? 'staging') as RampConfig['environment'],
    };
  }

  /** Builds a Ramp widget URL for the given parameters. */
  generateWidgetUrl(params: { walletAddress: string; swapAsset?: string; fiatCurrency?: string; fiatValue?: number; email?: string }): string {
    return createRampWidgetUrl(this.config, {
      walletAddress:      params.walletAddress,
      swapAsset:          params.swapAsset,
      fiatCurrency:       params.fiatCurrency,
      fiatValue:          params.fiatValue,
      userEmailAddress:   params.email,
    });
  }

  /**
   * Fetches a real-time buy quote from Ramp.
   *
   * @param params - Fiat currency, fiat amount, and optional swap asset.
   * @returns Normalized quote from Ramp.
   */
  async getBuyQuote(params: {
    fiatCurrency: string;
    fiatAmount: number;
    cryptoCurrency?: string;
  }): Promise<{ cryptoAmount: number; feeAmount: number }> {
    const swapAsset = params.cryptoCurrency
      ? `STELLAR_${params.cryptoCurrency.toUpperCase()}`
      : 'STELLAR_XLM';

    const quote = await getRampQuote(this.config, {
      fiatCurrency: params.fiatCurrency,
      fiatValue:    params.fiatAmount,
      swapAsset,
    });

    return {
      cryptoAmount: quote.cryptoAmount,
      feeAmount:    quote.feeAmount,
    };
  }
}

export const rampService = new RampService();
