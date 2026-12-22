import { describe, expect, it } from 'vitest';
import { ConfigurationError, configFromEnv } from '../src/fromEnv';

describe('BridgeClient.fromEnv (#1215)', () => {
  it('reads required and optional settings', () => {
    const c = configFromEnv({ BRIDGE_API_URL: 'https://api.example.com', BRIDGE_API_KEY: 'k', BRIDGE_TIMEOUT_MS: '5000' });
    expect(c).toMatchObject({ baseUrl: 'https://api.example.com', apiKey: 'k', timeoutMs: 5000 });
  });
  it('throws a clear error without leaking secrets', () => {
    try {
      configFromEnv({ BRIDGE_API_KEY: 'super-secret' });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigurationError);
      expect((err as Error).message).toContain('BRIDGE_API_URL');
      expect((err as Error).message).not.toContain('super-secret');
    }
  });
});
