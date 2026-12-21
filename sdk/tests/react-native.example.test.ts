import { describe, expect, it } from 'vitest';
import { BridgeClient } from '../src/bridge';

// Example snippet for React Native integrators (#1209).
describe('React Native example snippet (#1209)', () => {
  it('constructs a client using only Web APIs', () => {
    const client = new BridgeClient({ baseUrl: 'https://api.example.com' });
    expect(client).toBeDefined();
    client.destroy();
  });
});
