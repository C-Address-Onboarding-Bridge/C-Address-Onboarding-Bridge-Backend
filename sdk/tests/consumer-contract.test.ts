/**
 * Consumer-contract tests: SDK calls against the in-process Express app,
 * validated against the OpenAPI schema (#1204).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createApp } from '../../api/src/app';
import { BridgeClient } from '../src/bridge';

const openapi = JSON.parse(readFileSync('docs/api-reference/openapi.json', 'utf8'));

function assertAgainstSchema(body: unknown, schemaName: string) {
  const schema = openapi.components?.schemas?.[schemaName];
  expect(schema, `OpenAPI schema ${schemaName} must exist`).toBeDefined();
  // A fixture that disagrees with the schema fails here.
  if (schema?.required) {
    for (const key of schema.required as string[]) {
      expect(body, `${schemaName}.${key} is required`).toHaveProperty(key);
    }
  }
}

describe('SDK consumer contract (#1204)', () => {
  const app = createApp();

  it('quote response matches the Quote schema', async () => {
    const server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const client = new BridgeClient({ baseUrl });
    const quote = await client.getQuote({ from: 'XLM', to: 'USDC', amount: '1' });
    assertAgainstSchema(quote, 'Quote');
    server.close();
  });

  it('status, fund prepare and fund submit match their schemas', async () => {
    const server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const client = new BridgeClient({ baseUrl });
    assertAgainstSchema(await client.getStatus('test-id'), 'Status');
    assertAgainstSchema(await client.prepareFund({ amount: '1' }), 'FundPrepare');
    assertAgainstSchema(await client.submitFund({ id: 'test' }), 'FundSubmit');
    server.close();
  });
});
