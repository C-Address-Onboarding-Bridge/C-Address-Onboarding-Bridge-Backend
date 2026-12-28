import { describe, it, expect } from 'vitest';
import crypto from 'crypto';
import {
  createRampWidgetUrl,
  verifyRampWebhook,
  type RampConfig,
} from './ramp.js';

const config: RampConfig = {
  apiSecret: 'test-ramp-secret',
  hostAppName: 'C-Address Bridge',
  hostLogoUrl: 'https://example.com/logo.png',
  environment: 'staging',
};

function makeSignature(rawBody: string, secret: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

describe('createRampWidgetUrl', () => {
  it('includes walletAddress as userAddress param', () => {
    const url = createRampWidgetUrl(config, {
      walletAddress: 'GABC1234',
      swapAsset: 'STELLAR_XLM',
      fiatCurrency: 'USD',
      fiatValue: 100,
    });
    expect(url).toContain('userAddress=GABC1234');
    expect(url).toContain('swapAsset=STELLAR_XLM');
    expect(url).toContain('fiatCurrency=USD');
    expect(url).toContain('fiatValue=100');
  });

  it('uses the staging base URL in staging environment', () => {
    const url = createRampWidgetUrl(config, { walletAddress: 'G123' });
    expect(url).toContain('app.demo.ramp.network');
  });

  it('uses the production base URL in production environment', () => {
    const url = createRampWidgetUrl({ ...config, environment: 'production' }, { walletAddress: 'G123' });
    expect(url).toContain('app.ramp.network');
    expect(url).not.toContain('demo');
  });

  it('injects hostAppName and hostLogoUrl', () => {
    const url = createRampWidgetUrl(config, { walletAddress: 'G123' });
    expect(url).toContain('hostAppName=C-Address+Bridge');
    expect(url).toContain('hostLogoUrl=');
  });

  it('omits optional params when not provided', () => {
    const url = createRampWidgetUrl({ ...config, hostAppName: undefined, hostLogoUrl: undefined }, {
      walletAddress: 'G123',
    });
    expect(url).not.toContain('fiatCurrency');
    expect(url).not.toContain('hostAppName');
  });
});

describe('verifyRampWebhook', () => {
  it('returns true for a valid sha256= prefixed signature', () => {
    const body = JSON.stringify({ type: 'PURCHASE_CREATED' });
    const sig  = makeSignature(body, config.apiSecret);
    expect(verifyRampWebhook(body, sig, config.apiSecret)).toBe(true);
  });

  it('returns true for a raw hex signature without prefix', () => {
    const body = '{"type":"PURCHASE_CREATED"}';
    const hex  = crypto.createHmac('sha256', config.apiSecret).update(body).digest('hex');
    expect(verifyRampWebhook(body, hex, config.apiSecret)).toBe(true);
  });

  it('returns false when the body is tampered', () => {
    const body = '{"type":"PURCHASE_CREATED"}';
    const sig  = makeSignature(body, config.apiSecret);
    expect(verifyRampWebhook(body + 'x', sig, config.apiSecret)).toBe(false);
  });

  it('returns false for the wrong secret', () => {
    const body = '{"type":"PURCHASE_CREATED"}';
    const sig  = makeSignature(body, 'wrong-secret');
    expect(verifyRampWebhook(body, sig, config.apiSecret)).toBe(false);
  });

  it('returns false for a non-string signature', () => {
    expect(verifyRampWebhook('{}', undefined as unknown as string, 'secret')).toBe(false);
  });
});
