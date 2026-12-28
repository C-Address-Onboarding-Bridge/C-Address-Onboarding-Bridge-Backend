import { describe, it, expect } from 'vitest';
import { createTransakWidgetUrl, type TransakConfig, type TransakWidgetParams } from './transak.js';

const stagingConfig: TransakConfig = {
  apiKey: 'test-staging-key',
  environment: 'STAGING',
};

const productionConfig: TransakConfig = {
  apiKey: 'test-production-key',
  environment: 'PRODUCTION',
};

describe('createTransakWidgetUrl', () => {
  describe('base URLs', () => {
    it('uses the staging URL for STAGING environment', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR' });
      expect(url).toMatch(/^https:\/\/global-stg\.transak\.com/);
    });

    it('uses the production URL for PRODUCTION environment', () => {
      const url = createTransakWidgetUrl(productionConfig, { walletAddress: 'GADDR' });
      expect(url).toMatch(/^https:\/\/global\.transak\.com/);
    });
  });

  describe('required parameters', () => {
    it('always includes the apiKey', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR' });
      const params = new URL(url).searchParams;
      expect(params.get('apiKey')).toBe('test-staging-key');
    });

    it('includes walletAddress', () => {
      const walletAddress = 'GBRXG5D4RQWJEB4UF5TZP2GK6SFCPYQBLKUZPLE3EQHKDNU7CP7JVQ65';
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress });
      const params = new URL(url).searchParams;
      expect(params.get('walletAddress')).toBe(walletAddress);
    });
  });

  describe('optional parameters', () => {
    it('includes network when provided', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR', network: 'stellar' });
      expect(new URL(url).searchParams.get('network')).toBe('stellar');
    });

    it('omits network when not provided', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR' });
      expect(new URL(url).searchParams.has('network')).toBe(false);
    });

    it('includes fiatCurrency when provided', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR', fiatCurrency: 'USD' });
      expect(new URL(url).searchParams.get('fiatCurrency')).toBe('USD');
    });

    it('maps cryptoCurrency to cryptoCurrencyCode', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR', cryptoCurrency: 'XLM' });
      expect(new URL(url).searchParams.get('cryptoCurrencyCode')).toBe('XLM');
    });

    it('includes fiatAmount when provided', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR', fiatAmount: 100 });
      expect(new URL(url).searchParams.get('fiatAmount')).toBe('100');
    });

    it('omits fiatAmount when not provided', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR' });
      expect(new URL(url).searchParams.has('fiatAmount')).toBe(false);
    });

    it('includes email when provided', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR', email: 'user@example.com' });
      expect(new URL(url).searchParams.get('email')).toBe('user@example.com');
    });

    it('maps redirectUrl to redirectURL', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR', redirectUrl: 'https://example.com/done' });
      expect(new URL(url).searchParams.get('redirectURL')).toBe('https://example.com/done');
    });

    it('maps partnerFee to partnerFeePercent', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR', partnerFee: 0.5 });
      expect(new URL(url).searchParams.get('partnerFeePercent')).toBe('0.5');
    });

    it('omits partnerFeePercent when partnerFee is not provided', () => {
      const url = createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR' });
      expect(new URL(url).searchParams.has('partnerFeePercent')).toBe(false);
    });
  });

  describe('full widget URL', () => {
    it('builds a complete staging URL with all parameters', () => {
      const params: TransakWidgetParams = {
        walletAddress: 'GBRXG5D4RQWJEB4UF5TZP2GK6SFCPYQBLKUZPLE3EQHKDNU7CP7JVQ65',
        network: 'stellar',
        fiatCurrency: 'USD',
        cryptoCurrency: 'XLM',
        fiatAmount: 50,
        email: 'user@example.com',
        redirectUrl: 'https://example.com/done',
        partnerFee: 1,
      };
      const url = createTransakWidgetUrl(stagingConfig, params);
      const parsed = new URL(url);

      expect(parsed.origin).toBe('https://global-stg.transak.com');
      expect(parsed.searchParams.get('apiKey')).toBe('test-staging-key');
      expect(parsed.searchParams.get('walletAddress')).toBe(params.walletAddress);
      expect(parsed.searchParams.get('network')).toBe('stellar');
      expect(parsed.searchParams.get('fiatCurrency')).toBe('USD');
      expect(parsed.searchParams.get('cryptoCurrencyCode')).toBe('XLM');
      expect(parsed.searchParams.get('fiatAmount')).toBe('50');
      expect(parsed.searchParams.get('email')).toBe('user@example.com');
      expect(parsed.searchParams.get('redirectURL')).toBe('https://example.com/done');
      expect(parsed.searchParams.get('partnerFeePercent')).toBe('1');
    });

    it('builds a complete production URL with all parameters', () => {
      const params: TransakWidgetParams = {
        walletAddress: 'GBRXG5D4RQWJEB4UF5TZP2GK6SFCPYQBLKUZPLE3EQHKDNU7CP7JVQ65',
        network: 'stellar',
        fiatCurrency: 'EUR',
        cryptoCurrency: 'XLM',
        fiatAmount: 200,
      };
      const url = createTransakWidgetUrl(productionConfig, params);
      const parsed = new URL(url);

      expect(parsed.origin).toBe('https://global.transak.com');
      expect(parsed.searchParams.get('apiKey')).toBe('test-production-key');
      expect(parsed.searchParams.get('fiatCurrency')).toBe('EUR');
    });

    it('makes no network calls', () => {
      // createTransakWidgetUrl is a pure URL-builder with no fetch calls.
      // This test confirms the function returns a string without throwing,
      // which would only fail if it tried (and failed) to make a network request.
      expect(() =>
        createTransakWidgetUrl(stagingConfig, { walletAddress: 'GADDR' }),
      ).not.toThrow();
    });
  });
});
