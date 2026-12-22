// Address deny list (#1182).
import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { Account, Address, Keypair, MuxedAccount, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  InMemoryDenyListStore,
  addressesInRequest,
  addressesInXdr,
  createDenyListAdminRouter,
  createDenyListGuard,
  normalizeAddress,
  type DenyListStore,
} from '../security/denyList';

const contract = () => StrKey.encodeContract(Keypair.random().rawPublicKey());

function invokeXdr(opts: { source?: string; muxedId?: string; args: xdr.ScVal[]; feeBumpBy?: Keypair; bridge?: string }) {
  const sourceKp = Keypair.random();
  const base = new Account(opts.source ?? sourceKp.publicKey(), '1');
  const src = opts.muxedId ? new MuxedAccount(base, opts.muxedId) : base;
  const tx = new TransactionBuilder(src as Account, { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeContractFunction({ contract: opts.bridge ?? contract(), function: 'fund', args: opts.args }))
    .setTimeout(30)
    .build();
  if (!opts.feeBumpBy) return { xdr: tx.toXDR(), source: base.accountId() };
  const fb = TransactionBuilder.buildFeeBumpTransaction(opts.feeBumpBy, '200', tx, Networks.TESTNET);
  return { xdr: fb.toXDR(), source: base.accountId() };
}

describe('address extraction', () => {
  it('finds the source, fee source, contract and every address nested in call arguments', () => {
    const target = contract();
    const nestedG = Keypair.random().publicKey();
    const inMap = contract();
    const bridge = contract();
    const feeBumper = Keypair.random();
    const { xdr: env, source } = invokeXdr({
      bridge,
      feeBumpBy: feeBumper,
      args: [
        nativeToScVal(Address.fromString(target), { type: 'address' }),
        xdr.ScVal.scvVec([nativeToScVal(Address.fromString(nestedG), { type: 'address' }), nativeToScVal(5, { type: 'i128' })]),
        xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: nativeToScVal('to', { type: 'symbol' }), val: nativeToScVal(Address.fromString(inMap), { type: 'address' }) })]),
      ],
    });
    expect(new Set(addressesInXdr(env))).toEqual(new Set([source, feeBumper.publicKey(), bridge, target, nestedG, inMap]));
  });

  it('reduces a muxed source to its G account', () => {
    const g = Keypair.random().publicKey();
    const { xdr: env } = invokeXdr({ source: g, muxedId: '42', args: [] });
    expect(addressesInXdr(env)).toContain(g);
  });

  it('reads body fields and recipients, normalising case and muxed addresses', () => {
    const g = Keypair.random().publicKey();
    const m = new MuxedAccount(new Account(g, '0'), '7').accountId();
    const c = contract();
    const r = addressesInRequest({ targetAddress: c.toLowerCase(), sourceAddress: m, recipients: [{ target: c }], amount: '5' });
    expect(new Set(r.addresses)).toEqual(new Set([c, g]));
    expect(addressesInRequest({ signedXdr: 'not-xdr' }).undecodableXdr).toBe(true);
    expect(normalizeAddress('GABC')).toBeNull();
  });
});

describe('deny list guard', () => {
  function app(store: DenyListStore, audit = vi.fn()) {
    const handler = vi.fn((_req, res) => res.status(201).json({ submitted: true })); // stands in for the RPC call
    const a = express().use(express.json());
    a.use((req, _res, next) => {
      (req as unknown as { apiKeyRecord: { id: string } }).apiKeyRecord = { id: 'key_tenant' };
      next();
    });
    a.use('/api/v2/fund', createDenyListGuard({ store: () => store, audit }), express.Router().post('/', handler).post('/batch', handler));
    a.use('/api/v1/cex', createDenyListGuard({ store: () => store, audit }), express.Router().post('/route', handler));
    return { a, handler, audit };
  }

  it('refuses a denied target in the body before the handler (and so before any RPC), and audits it', async () => {
    const store = new InMemoryDenyListStore();
    const bad = contract();
    await store.add({ address: bad, reason: 'sanctions match', addedBy: 'key_admin' });
    const { a, handler, audit } = app(store);
    const res = await request(a).post('/api/v2/fund').send({ targetAddress: bad, amount: '1' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'address_denied', addresses: [bad] });
    expect(handler).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith('deny_list.blocked', expect.objectContaining({ addresses: [bad], path: '/api/v2/fund/' }), 'key_tenant');
    expect(JSON.stringify(res.body)).not.toContain('sanctions'); // internal reason not disclosed
  });

  it('refuses a denied address found only inside the signed XDR', async () => {
    const store = new InMemoryDenyListStore();
    const bad = Keypair.random().publicKey();
    await store.add({ address: bad, reason: 'fraud report', addedBy: 'key_admin' });
    const { a, handler } = app(store);
    const { xdr: env } = invokeXdr({ args: [nativeToScVal(Address.fromString(bad), { type: 'address' })] });
    expect((await request(a).post('/api/v2/fund').send({ signedXdr: env })).status).toBe(403);
    expect((await request(a).post('/api/v2/fund/batch').send({ signedXdr: env, recipients: [] })).status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses a denied CEX destination, and lets clean requests through', async () => {
    const store = new InMemoryDenyListStore();
    const bad = contract();
    await store.add({ address: bad, reason: 'stolen funds', addedBy: 'key_admin' });
    const { a, handler } = app(store);
    expect((await request(a).post('/api/v1/cex/route').send({ exchange: 'binance', targetCAddress: bad })).status).toBe(403);
    expect((await request(a).post('/api/v1/cex/route').send({ exchange: 'binance', targetCAddress: contract() })).status).toBe(201);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the store is unavailable', async () => {
    const mem = new InMemoryDenyListStore();
    const broken: DenyListStore = {
      add: (e) => mem.add(e),
      remove: (a) => mem.remove(a),
      list: () => mem.list(),
      findDenied: () => Promise.reject(new Error('db down')),
    };
    const { a, handler } = app(broken);
    expect((await request(a).post('/api/v2/fund').send({ targetAddress: contract() })).status).toBe(503);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('deny list admin API', () => {
  function admin() {
    const store = new InMemoryDenyListStore();
    const audit = vi.fn();
    const a = express().use(express.json());
    a.use((req, _res, next) => {
      (req as unknown as { apiKeyRecord: { id: string } }).apiKeyRecord = { id: 'key_admin' };
      next();
    });
    a.use('/deny-list', createDenyListAdminRouter({ store: () => store, audit }));
    return { a, store, audit };
  }

  it('adds with reason and added-by, lists, removes; every change is audited', async () => {
    const { a, audit } = admin();
    const g = Keypair.random().publicKey();
    const m = new MuxedAccount(new Account(g, '0'), '9').accountId();
    const added = await request(a).post('/deny-list').send({ address: m, reason: 'chargeback fraud' });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ address: g, reason: 'chargeback fraud', addedBy: 'key_admin' });
    expect((await request(a).post('/deny-list').send({ address: g, reason: 'again' })).status).toBe(200);
    expect((await request(a).get('/deny-list')).body.data).toHaveLength(1);
    expect((await request(a).delete(`/deny-list/${g}`).send({ reason: 'cleared' })).status).toBe(204);
    expect((await request(a).delete(`/deny-list/${g}`)).status).toBe(404);
    expect(audit.mock.calls.map((c) => c[0])).toEqual(['deny_list.added', 'deny_list.added', 'deny_list.removed']);
    expect(audit.mock.calls[2]![1]).toMatchObject({ address: g, removedBy: 'key_admin', reason: 'cleared', originalReason: 'chargeback fraud' });
  });

  it('rejects bad addresses and missing reasons', async () => {
    const { a } = admin();
    expect((await request(a).post('/deny-list').send({ address: 'nope', reason: 'xxxx' })).body.error).toBe('invalid_address');
    expect((await request(a).post('/deny-list').send({ address: contract() })).body.error).toBe('invalid_reason');
  });
});
