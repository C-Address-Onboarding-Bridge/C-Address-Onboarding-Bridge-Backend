// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { useQuote } from '../useQuote.js';
import { useTransactionStatus } from '../useTransactionStatus.js';

// #1223: opt-in Suspense mode. Tests use React's test renderer (no DOM) and a
// Suspense boundary, because @testing-library/react's renderHook cannot wrap a
// hook in a boundary that catches thrown promises.

const config = { baseUrl: 'http://mock' };
const params = {
  sourceAsset: 'XLM',
  amount: '1000000',
  targetAddress: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
};

let deferred: { resolve: (value: unknown) => void; reject: (err: Error) => void };

function pendingQuote() {
  return new Promise((resolve, reject) => {
    deferred = { resolve, reject };
  });
}

vi.mock('../useCAddressBridge.js', () => ({
  useCAddressBridge: () => ({
    getQuote: () => pendingQuote(),
    getStatus: () => pendingQuote(),
    invalidateQuoteCache: () => {},
  }),
}));

function Quote({ suspense }: { suspense: boolean }) {
  const { data, loading, error } = useQuote(config, params, { suspense });
  return <p>{error ? `error:${error.message}` : loading ? 'loading' : `data:${data}`}</p>;
}

function Status({ suspense }: { suspense: boolean }) {
  const { data, loading } = useTransactionStatus(config, 'abc', { suspense });
  return <p>{loading ? 'loading' : `data:${data}`}</p>;
}

class Boundary extends React.Component<{ children: React.ReactNode }, { message: string | null }> {
  state = { message: null };
  static getDerivedStateFromError(error: Error) {
    return { message: error.message };
  }
  render() {
    return this.state.message ? <p>boundary:{this.state.message}</p> : this.props.children;
  }
}

describe('opt-in Suspense mode (#1223)', () => {
  it('keeps the default (non-Suspense) behaviour when suspense is not set', async () => {
    const renderer = TestRenderer.create(
      <React.Suspense fallback={<p>fallback</p>}>
        <Quote suspense={false} />
      </React.Suspense>,
    );
    expect(renderer.toJSON()).toMatchObject({ children: ['loading'] });

    await act(async () => {
      deferred.resolve({ estimatedFee: '100' });
    });
    expect(renderer.toJSON()).toMatchObject({ children: ['data:[object Object]'] });
  });

  it('suspends the component with the in-flight promise and renders data once it settles', async () => {
    const renderer = TestRenderer.create(
      <React.Suspense fallback={<p>fallback</p>}>
        <Quote suspense={true} />
      </React.Suspense>,
    );
    expect(renderer.toJSON()).toMatchObject({ children: ['fallback'] });

    await act(async () => {
      deferred.resolve({ estimatedFee: '100' });
    });
    expect(renderer.toJSON()).toMatchObject({ children: ['data:[object Object]'] });
  });

  it('reaches an error boundary when the request fails', async () => {
    const renderer = TestRenderer.create(
      <Boundary>
        <React.Suspense fallback={<p>fallback</p>}>
          <Quote suspense={true} />
        </React.Suspense>
      </Boundary>,
    );

    await act(async () => {
      deferred.reject(new Error('boom'));
    });
    expect(renderer.toJSON()).toMatchObject({ children: ['boundary:boom'] });
  });

  it('suspends the status hook while the first status request is in flight', async () => {
    const renderer = TestRenderer.create(
      <React.Suspense fallback={<p>fallback</p>}>
        <Status suspense={true} />
      </React.Suspense>,
    );
    expect(renderer.toJSON()).toMatchObject({ children: ['fallback'] });

    await act(async () => {
      deferred.resolve({ status: 'pending' });
    });
    expect(renderer.toJSON()).toMatchObject({ children: ['data:[object Object]'] });
  });
});
