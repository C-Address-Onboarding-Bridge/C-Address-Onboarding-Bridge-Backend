// @vitest-environment node
// #1224: server-side rendering. Runs in the `node` environment so `window`,
// `document` and every other browser global is absent, exactly like the
// Next.js App Router rendering a server component.
import { describe, it, expect } from 'vitest';
import TestRenderer, { act } from 'react-test-renderer';

vi.mock('../useCAddressBridge.js', () => ({
  useCAddressBridge: () => ({
    // Never settles: on the server no request response ever arrives during
    // the render pass, so the initial state is all that can be observed.
    getQuote: () => new Promise(() => {}),
    getStatus: () => new Promise(() => {}),
    invalidateQuoteCache: () => {},
  }),
}));

async function importHooks() {
  // Import through the package entry so any module-scope window access fails
  // here rather than only in the user's Next.js build.
  return await import('../index.js');
}

describe('server-side rendering (#1224)', () => {
  it('imports the package without touching window or document', async () => {
    expect((globalThis as Record<string, unknown>).window).toBeUndefined();
    expect((globalThis as Record<string, unknown>).document).toBeUndefined();

    const hooks = await importHooks();
    expect(typeof hooks.useQuote).toBe('function');
    expect(typeof hooks.useTransactionStatus).toBe('function');
  });

  it('renders a quote hook server-side with hydration-safe initial state', async () => {
    const { useQuote } = await importHooks();

    function ServerComponent() {
      const { data, error, loading } = useQuote({ baseUrl: 'http://mock' }, undefined);
      return <p>{`${loading}|${data === undefined}|${error === undefined}`}</p>;
    }

    let rendered: unknown;
    await act(async () => {
      rendered = TestRenderer.create(<ServerComponent />).toJSON();
    });

    // Initial state is loading=false and no data/error, so the server markup
    // matches what the client renders on its first pass before any effect
    // fires: hydration does not mismatch.
    expect(rendered).toMatchObject({ children: ['false|true|true'] });
  });
});
