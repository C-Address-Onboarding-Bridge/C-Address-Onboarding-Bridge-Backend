// POST /fund/batch?dryRun=true (#1191): same validation, simulated, nothing consumed.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { StrKey } from '@stellar/stellar-sdk';

process.env.NODE_ENV = 'test';

const mocks = vi.hoisted(() => ({
  pass: (_req: unknown, _res: unknown, next: () => void) => next(),
  idempotency: vi.fn((_req: unknown, _res: unknown, next: () => void) => next()),
  submit: vi.fn(),
  simulate: vi.fn(),
  decode: vi.fn(),
  enqueueAudit: vi.fn(),
  enqueueFundingMetrics: vi.fn(),
  append: vi.fn(),
}));

vi.mock('../services/soroban', () => ({
  sorobanService: {
    submitFundingTransaction: mocks.submit,
    submitBatchFundingTransaction: mocks.submit,
    simulateBatchFundingTransaction: mocks.simulate,
    decodeRecipientsFromXdr: mocks.decode,
  },
}));
vi.mock('../middleware/rateLimit', () => ({ fundEndpointRateLimit: mocks.pass, fundAbuseDetectionMiddleware: mocks.pass }));
vi.mock('../middleware/idempotency', () => ({ idempotencyMiddleware: mocks.idempotency }));
vi.mock('../services/asyncPipeline', () => ({ enqueueAudit: mocks.enqueueAudit, enqueueFundingMetrics: mocks.enqueueFundingMetrics }));
vi.mock('../services/auditLog', () => ({ hashPayload: () => 'payload-hash', integrityAuditLog: { append: mocks.append } }));
vi.mock('../services/metrics', () => ({ recordFundingMetrics: vi.fn() }));
vi.mock('../services/explorer', () => ({ explorerService: { txUrl: () => 'u', txUrlWithFallbacks: () => ['u'] } }));

import { fundingRouter } from '../routes/funding';
import { XdrValidationError } from '../services/xdrValidator';

const C1 = StrKey.encodeContract(Buffer.alloc(32, 1));
const C2 = StrKey.encodeContract(Buffer.alloc(32, 2));
const recipients = [{ target: C1, amount: '100' }, { target: C2, amount: '250' }];
const body = { signedXdr: 'AAAA', recipients };

const app = express()
  .use(express.json())
  .use('/fund', fundingRouter)
  .use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.name === 'ZodError' ? 400 : 500).json({ error: err.name });
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decode.mockReturnValue(recipients.map((r) => ({ ...r, tokenAddress: C2 })));
  mocks.simulate.mockResolvedValue({ success: true, restoreRequired: false, minResourceFee: '12345', latestLedger: 99 });
  mocks.submit.mockResolvedValue({ hash: 'h', status: 'SUCCESS' });
});

describe('POST /fund/batch?dryRun=true', () => {
  it('simulates and reports, submitting nothing', async () => {
    const res = await request(app).post('/fund/batch?dryRun=true').send(body);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      dryRun: true,
      valid: true,
      recipientCount: 2,
      recipients: recipients.map((r) => ({ ...r, tokenAddress: C2 })),
      signedXdrHash: 'payload-hash',
      simulation: { success: true, restoreRequired: false, minResourceFee: '12345', latestLedger: 99 },
    });
    expect(mocks.simulate).toHaveBeenCalledWith('AAAA');
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('consumes no state: no audit event, no funding metrics, no idempotency key', async () => {
    await request(app).post('/fund/batch?dryRun=true').set('X-Idempotency-Key', crypto.randomUUID()).send(body);
    expect(mocks.enqueueAudit).not.toHaveBeenCalled();
    expect(mocks.append).not.toHaveBeenCalled();
    expect(mocks.enqueueFundingMetrics).not.toHaveBeenCalled();
    expect(mocks.idempotency).not.toHaveBeenCalled();
  });

  it('runs the same validation as a submission', async () => {
    // Schema
    const bad = await request(app).post('/fund/batch?dryRun=true').send({ signedXdr: 'AAAA', recipients: [] });
    expect(bad.status).toBe(400);
    // XDR decode
    mocks.decode.mockReturnValueOnce(null);
    expect((await request(app).post('/fund/batch?dryRun=true').send(body)).body.error).toBe('xdr_decode_failed');
    // Cross-check against the XDR
    mocks.decode.mockReturnValueOnce([{ target: C1, amount: '999', tokenAddress: C2 }, recipients[1]]);
    const mismatch = await request(app).post('/fund/batch?dryRun=true').send(body);
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error).toBe('recipient_mismatch');
    // XDR validation inside the service
    mocks.simulate.mockRejectedValueOnce(new XdrValidationError('WRONG_CONTRACT', 'wrong contract'));
    const invalid = await request(app).post('/fund/batch?dryRun=true').send(body);
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toBe('WRONG_CONTRACT');
    expect(mocks.simulate).toHaveBeenCalledTimes(1);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('a failing simulation is a 200 report, not an error', async () => {
    mocks.simulate.mockResolvedValueOnce({ success: false, restoreRequired: false, error: 'HostError: insufficient balance' });
    const res = await request(app).post('/fund/batch?dryRun=true').send(body);
    expect(res.status).toBe(200);
    expect(res.body.simulation).toEqual({ success: false, restoreRequired: false, error: 'HostError: insufficient balance' });
  });

  it('rejects an unrecognised dryRun value instead of submitting', async () => {
    const res = await request(app).post('/fund/batch?dryRun=yes').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_dry_run');
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.simulate).not.toHaveBeenCalled();
  });

  it('dryRun=false and no flag submit as before, through idempotency', async () => {
    for (const path of ['/fund/batch', '/fund/batch?dryRun=false']) {
      const res = await request(app).post(path).send(body);
      expect(res.status).toBe(201); // SUCCESS -> 201 (#845)
    }
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(mocks.simulate).not.toHaveBeenCalled();
    expect(mocks.idempotency).toHaveBeenCalledTimes(2);
    expect(mocks.enqueueAudit).toHaveBeenCalledTimes(2);
  });
});
