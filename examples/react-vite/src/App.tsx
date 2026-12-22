import { useBridgeHealth, useFund, useQuote } from '@c-address-bridge/react-hooks';
import { MOCK_FUND_PARAMS, MOCK_QUOTE_PARAMS } from '@c-address-bridge/sdk/testing';

// Requests go to the Vite dev server, which proxies /api and /health to the
// mock API server started by `npm run dev`.
const CONFIG = { baseUrl: 'http://localhost:5173' };

export function App() {
  const health = useBridgeHealth(CONFIG, { pollIntervalMs: 5_000 });
  const quote = useQuote(CONFIG, MOCK_QUOTE_PARAMS);
  const fund = useFund(CONFIG, { pollIntervalMs: 2_000 });

  const handleFund = async () => {
    const prepared = await fund.prepare(MOCK_FUND_PARAMS);
    // Demo stand-in for wallet signing: the mock server only requires a
    // base64 envelope, so re-submitting the unsigned XDR is enough. Real
    // apps sign `prepared.unsignedXdr` with the user's wallet first.
    await fund.submit(prepared.unsignedXdr);
  };

  return (
    <main style={{ fontFamily: 'sans-serif', maxWidth: 640, margin: '2rem auto' }}>
      <h1>C-Address Onboarding Bridge — hooks demo</h1>

      {health.healthy === false && (
        <p role="alert" style={{ background: '#fde8e8', padding: '0.5rem 1rem' }}>
          Bridge API is degraded — showing stale data and retrying.
          {health.error ? ` (${health.error.message})` : ''}
        </p>
      )}

      <section>
        <h2>Health</h2>
        <p>{health.loading ? 'Checking…' : `API status: ${health.data?.status ?? 'unknown'}`}</p>
        {health.lastCheckedAt !== undefined && (
          <p>Last checked: {new Date(health.lastCheckedAt).toLocaleTimeString()}</p>
        )}
      </section>

      <section>
        <h2>Quote</h2>
        {quote.loading && <p>Loading quote…</p>}
        {quote.error && <p role="alert">Quote failed: {quote.error.message}</p>}
        {quote.data && (
          <ul>
            <li>Estimated fee: {quote.data.estimatedFee} stroops ({quote.data.feeBps} bps)</li>
            <li>You receive: {quote.data.expectedReceive} stroops</li>
          </ul>
        )}
        <button onClick={() => quote.refetch()}>Refresh quote</button>
      </section>

      <section>
        <h2>Fund</h2>
        <p>Step: {fund.step}</p>
        {fund.error && (
          <p role="alert">
            Funding failed: {fund.error.message} <button onClick={fund.reset}>Reset</button>
          </p>
        )}
        {fund.status && (
          <p>
            Transaction {fund.status.hash}: {fund.status.status}
          </p>
        )}
        <button onClick={handleFund} disabled={fund.step !== 'idle' && fund.step !== 'error'}>
          Fund the mock C-address
        </button>
      </section>
    </main>
  );
}
