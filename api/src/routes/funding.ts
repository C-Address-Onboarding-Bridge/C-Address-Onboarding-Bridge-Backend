import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { STELLAR_ADDRESS_REGEX, C_ADDRESS_REGEX, isValidStellarAddress, isValidCAddress } from '../utils/constants';
import { sorobanService } from '../services/soroban';
import { explorerService } from '../services/explorer';
import { idempotencyMiddleware } from '../middleware/idempotency';
import { hashPayload, integrityAuditLog } from '../services/auditLog';
import { fundEndpointRateLimit, fundAbuseDetectionMiddleware } from '../middleware/rateLimit';
import { recordFundingMetrics } from '../services/metrics';
import { XdrValidationError, checkSize } from '../services/xdrValidator';
import { enqueueAudit, enqueueFundingMetrics } from '../services/asyncPipeline';
import { config } from '../config';
import crypto from 'crypto';

/** Express router for funding endpoints. Mounted at `/api/v1/fund`. */
export const fundingRouter = Router();

fundingRouter.use(fundAbuseDetectionMiddleware);

// ── Status mapping ────────────────────────────────────────────────────────────
//
// #845: Only `pending`/`success` submissions are a 201 Created. A rejected
// transaction (`failed`) maps to 422 and an expired one to 410 so clients that
// branch on the HTTP status do not treat a rejected transaction as created.

function submissionHttpStatus(status: string): number {
  switch (status) {
    case 'pending':
    case 'success':
      return 201;
    case 'failed':
      return 422;
    case 'expired':
      return 410;
    default:
      return 201;
  }
}

// ── Schemas ────────────────────────────────────────────────────────────────────

const fundSchema = z.object({
  // Size is checked with checkSize() so oversized XDR returns XDR_TOO_LARGE.
  signedXdr: z.string().min(1, 'signed transaction XDR is required'),
  quoteId: z.string().optional(),
});

function validQuoteId(quoteId: string, keyId: string): boolean {
  const [encoded, signature] = quoteId.split('.');
  if (!encoded || !signature) return false;
  const secret = process.env.QUOTE_SIGNING_SECRET ?? process.env.REQUEST_SIGNING_SECRET ?? 'development-quote-secret';
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  if (signature !== expected) return false;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { keyId?: string; expiresAt?: number };
    return payload.keyId === keyId && typeof payload.expiresAt === 'number' && payload.expiresAt > Date.now();
  } catch { return false; }
}

const fundPrepareSchema = z.object({
  sourceAddress: z.string().regex(STELLAR_ADDRESS_REGEX).refine(isValidStellarAddress, 'invalid source Stellar address'),
  targetAddress: z.string().regex(C_ADDRESS_REGEX).refine(isValidCAddress, 'invalid target C-address'),
  tokenAddress: z.union([z.literal('native'), z.string().regex(C_ADDRESS_REGEX).refine(isValidCAddress, 'invalid token contract address')]),
  amount: z.string().regex(/^\d+$/, 'amount must be an integer string (stroops)'),
  memo: z.string().max(64).default(''),
});

const fundDirectSchema = z.object({
  sourceAddress: z.string().regex(STELLAR_ADDRESS_REGEX).refine(isValidStellarAddress, 'invalid source Stellar address'),
  targetAddress: z.string().regex(C_ADDRESS_REGEX).refine(isValidCAddress, 'invalid target C-address'),
  tokenAddress: z.string().regex(C_ADDRESS_REGEX).refine(isValidCAddress, 'invalid token contract address'),
  amount: z.string().regex(/^\d+$/, 'amount must be an integer string (stroops)'),
  memo: z.string().max(64).default(''),
});

const batchFundSchema = z.object({
  // Size is checked with checkSize() so oversized XDR returns XDR_TOO_LARGE.
  signedXdr: z.string().min(1, 'signed transaction XDR is required'),
  recipients: z.array(
    z.object({
      target: z.string().regex(C_ADDRESS_REGEX).refine(isValidCAddress, 'invalid target C-address'),
      amount: z.string().regex(/^\d+$/, 'amount must be an integer string (stroops)'),
      tokenAddress: z.string().regex(C_ADDRESS_REGEX).refine(isValidCAddress, 'invalid token contract address').optional(),
    }),
  ).min(1, 'at least one recipient is required').max(100, 'maximum 100 recipients per batch'),
});

// ── POST /prepare ─────────────────────────────────────────────────────────────
//
// #634: Simulates only — must NOT emit funding metrics or a
// `transaction_submission` audit event.  Emits `transaction_prepared` instead.

fundingRouter.post('/prepare', fundEndpointRateLimit, idempotencyMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    req.log?.info({ path: req.path }, 'fund prepare simulation started');
    const body = fundPrepareSchema.parse(req.body);

    const nativeToken = config.soroban.networkPassphrase.includes('Public')
      ? 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA'
      : 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
    const prepared = await sorobanService.prepareFundingTransaction(
      body.sourceAddress,
      body.targetAddress,
      body.tokenAddress === 'native' ? nativeToken : body.tokenAddress,
      body.amount,
      body.memo,
    );

    const actor = req.apiKeyRecord?.id ?? 'api-key';

    // #634: emit `transaction_prepared` — NOT `transaction_submission_result`.
    // No funding metrics are recorded because no transaction was submitted.
    enqueueAudit(
      'transaction_prepared',
      {
        sourceAddress: body.sourceAddress,
        targetAddress: body.targetAddress,
        tokenAddress: body.tokenAddress,
        amount: body.amount,
        fee: prepared.fee,
      },
      actor,
      () => { void integrityAuditLog.append(
        'transaction_prepared',
        {
          sourceAddress: body.sourceAddress,
          targetAddress: body.targetAddress,
          tokenAddress: body.tokenAddress,
          amount: body.amount,
          fee: prepared.fee,
        },
        actor,
      ); },
    );

    req.log?.info({ targetAddress: body.targetAddress, fee: prepared.fee }, 'fund prepare simulation completed');

    res.status(200).json({
      unsignedXdr: prepared.unsignedXdr,
      footprint: prepared.footprint,
      fee: prepared.fee,
      sourceAddress: body.sourceAddress,
      targetAddress: body.targetAddress,
      tokenAddress: body.tokenAddress,
      amount: body.amount,
      memo: body.memo,
    });
  } catch (err) {
    next(err);
  }
});

// ── POST / ────────────────────────────────────────────────────────────────────

fundingRouter.post('/', fundEndpointRateLimit, idempotencyMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    req.log?.info({ path: req.path }, 'fund transaction submission started');
    const body = fundSchema.parse(req.body);
    if (body.quoteId && !validQuoteId(body.quoteId, req.apiKeyRecord?.id ?? '')) {
      res.status(409).json({ error: 'quote_expired_or_invalid' });
      return;
    }
    checkSize(body.signedXdr);
    const result = await sorobanService.submitFundingTransaction(body.signedXdr);

    const actor = req.apiKeyRecord?.id ?? 'api-key';

    // Audit log: critical — enqueued async but falls back to sync if Redis is down.
    enqueueAudit(
      'transaction_submission_result',
      {
        txHash: result.hash,
        status: result.status,
        signedXdrHash: hashPayload(body.signedXdr),
        error: result.error,
      },
      actor,
      // Sync fallback: run inline when pipeline unavailable.
      () => { void integrityAuditLog.append(
        'transaction_submission_result',
        { txHash: result.hash, status: result.status, signedXdrHash: hashPayload(body.signedXdr), error: result.error },
        actor,
      ); },
    );

    req.log?.info({ txHash: result.hash, status: result.status }, 'fund transaction submitted');

    // Funding metrics: best-effort async, falls back to sync.
    const metricsInput = { source: 'api' as const, status: result.status, funderId: actor };
    enqueueFundingMetrics(metricsInput, () => recordFundingMetrics(metricsInput));

    // #845: map submission status to the correct HTTP status code.
    res.status(submissionHttpStatus(result.status)).json({
      ...result,
      explorerUrl: explorerService.txUrl(result.hash),
      explorerUrls: explorerService.txUrlWithFallbacks(result.hash),
    });
  } catch (err) {
    if (err instanceof XdrValidationError) {
      res.status(400).json({ error: err.code, message: err.detail });
      return;
    }
    next(err);
  }
});

// ── POST /batch ───────────────────────────────────────────────────────────────
//
// #636: Decode the actual recipients from the signed XDR and cross-check them
// against the `recipients` body array.  Reject the request when they differ.
//
// #833: `batch_fund_c_address` takes parallel vectors
// (targets, token_addresses, amounts, memos), so the decoder now returns the
// token per recipient too.  Cross-check it here when the body supplies one.

/**
 * `?dryRun=true` (#1191). Accepts true/false/1/0; anything else is a 400 so a
 * typo can never silently turn a dry run into a real submission.
 */
function parseDryRun(raw: unknown): boolean | 'invalid' {
  if (raw === undefined) return false;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return 'invalid';
}

/**
 * The batch validation path, shared by real submissions and dry runs (#1191):
 * schema, XDR size, decoding the recipients from the XDR, and cross-checking
 * them against the body. Sends the 400 and returns null on failure.
 */
function validateBatchRequest(
  req: Request,
  res: Response,
): { body: z.infer<typeof batchFundSchema>; xdrRecipients: NonNullable<ReturnType<typeof sorobanService.decodeRecipientsFromXdr>> } | null {
  const body = batchFundSchema.parse(req.body);
  checkSize(body.signedXdr);

  // #636: decode recipients from the XDR so the audit trail is honest.
  const xdrRecipients = sorobanService.decodeRecipientsFromXdr(body.signedXdr);

  if (xdrRecipients === null) {
    res.status(400).json({
      error: 'xdr_decode_failed',
      message: 'Could not decode recipients from signedXdr. Ensure the transaction encodes a batch_fund_c_address call.',
    });
    return null;
  }

  // Cross-check XDR recipients against the body to catch any mismatch.
  if (xdrRecipients.length !== body.recipients.length) {
    res.status(400).json({
      error: 'recipient_mismatch',
      message: `Recipient count mismatch: body declares ${body.recipients.length} but signedXdr encodes ${xdrRecipients.length}.`,
    });
    return null;
  }

  for (let i = 0; i < body.recipients.length; i++) {
    const bodyR = body.recipients[i];
    const xdrR = xdrRecipients[i];
    if (bodyR.target !== xdrR.target || bodyR.amount !== xdrR.amount) {
      res.status(400).json({
        error: 'recipient_mismatch',
        message: `Recipient ${i} mismatch: body declares target=${bodyR.target} amount=${bodyR.amount} but signedXdr encodes target=${xdrR.target} amount=${xdrR.amount}.`,
      });
      return null;
    }
    // #833: cross-check the token per recipient when the body supplies one.
    if (bodyR.tokenAddress !== undefined && bodyR.tokenAddress !== xdrR.tokenAddress) {
      res.status(400).json({
        error: 'recipient_mismatch',
        message: `Recipient ${i} token mismatch: body declares tokenAddress=${bodyR.tokenAddress} but signedXdr encodes tokenAddress=${xdrR.tokenAddress}.`,
      });
      return null;
    }
  }
  return { body, xdrRecipients };
}

/**
 * A dry run stores nothing, so it must not reserve or replay an idempotency
 * key either: a later real submission with the same key has to run.
 */
function idempotencyUnlessDryRun(req: Request, res: Response, next: NextFunction): void {
  if (parseDryRun(req.query.dryRun) === true) {
    next();
    return;
  }
  idempotencyMiddleware(req, res, next);
}

fundingRouter.post('/batch', fundEndpointRateLimit, idempotencyUnlessDryRun, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const dryRun = parseDryRun(req.query.dryRun);
    if (dryRun === 'invalid') {
      res.status(400).json({ error: 'invalid_dry_run', message: 'dryRun must be true or false' });
      return;
    }
    req.log?.info({ path: req.path, dryRun }, dryRun ? 'batch fund dry run started' : 'batch fund transaction submission started');

    const validated = validateBatchRequest(req, res);
    if (!validated) return;
    const { body, xdrRecipients } = validated;

    if (dryRun) {
      // #1191: validated exactly like a submission, then simulated. Nothing is
      // submitted, audited, counted in funding metrics or cached, and the
      // account's sequence number is untouched.
      const simulation = await sorobanService.simulateBatchFundingTransaction(body.signedXdr);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        dryRun: true,
        valid: true,
        recipientCount: xdrRecipients.length,
        recipients: xdrRecipients,
        signedXdrHash: hashPayload(body.signedXdr),
        simulation,
      });
      return;
    }

    const result = await sorobanService.submitFundingTransaction(body.signedXdr);

    const actor = req.apiKeyRecord?.id ?? 'api-key';

    enqueueAudit(
      'transaction_submission_result',
      {
        txHash: result.hash,
        status: result.status,
        signedXdrHash: hashPayload(body.signedXdr),
        recipients: xdrRecipients,
        error: result.error,
        recipientCount: body.recipients.length,
      },
      actor,
      () => { void integrityAuditLog.append(
        'transaction_submission_result',
        {
          txHash: result.hash,
          status: result.status,
          signedXdrHash: hashPayload(body.signedXdr),
          recipients: xdrRecipients,
          error: result.error,
        },
        actor,
      ); },
    );

    req.log?.info({ txHash: result.hash, status: result.status }, 'batch fund transaction submitted');

    const metricsInput = { source: 'api' as const, status: result.status, funderId: actor };
    enqueueFundingMetrics(metricsInput, () => recordFundingMetrics(metricsInput));

    // #845: map submission status to the correct HTTP status code.
    res.status(submissionHttpStatus(result.status)).json({
      ...result,
      explorerUrl: explorerService.txUrl(result.hash),
      explorerUrls: explorerService.txUrlWithFallbacks(result.hash),
    });
  } catch (err) {
    if (err instanceof XdrValidationError) {
      res.status(400).json({ error: err.code, message: err.detail });
      return;
    }
    next(err);
  }
});

// ── POST /direct ──────────────────────────────────────────────────────────────

fundingRouter.post('/direct', fundEndpointRateLimit, idempotencyMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    req.log?.info({ path: req.path }, 'direct fund transaction submission started');
    const body = fundDirectSchema.parse(req.body);

    const result = await sorobanService.submitDirectFunding(
      body.sourceAddress,
      body.targetAddress,
      body.tokenAddress,
      body.amount,
      body.memo,
    );

    const actor = req.apiKeyRecord?.id ?? 'api-key';

    enqueueAudit(
      'transaction_submission_result',
      {
        txHash: result.hash,
        status: result.status,
        sourceAddress: body.sourceAddress,
        targetAddress: body.targetAddress,
        tokenAddress: body.tokenAddress,
        amount: body.amount,
        error: result.error,
      },
      actor,
      () => { void integrityAuditLog.append(
        'transaction_submission_result',
        {
          txHash: result.hash,
          status: result.status,
          sourceAddress: body.sourceAddress,
          targetAddress: body.targetAddress,
          tokenAddress: body.tokenAddress,
          amount: body.amount,
          error: result.error,
        },
        actor,
      ); },
    );

    req.log?.info({ txHash: result.hash, status: result.status }, 'direct fund transaction submitted');

    const metricsInput = { source: 'api' as const, status: result.status, funderId: actor };
    enqueueFundingMetrics(metricsInput, () => recordFundingMetrics(metricsInput));

    // #845: map submission status to the correct HTTP status code.
    res.status(submissionHttpStatus(result.status)).json({
      ...result,
      explorerUrl: explorerService.txUrl(result.hash),
      explorerUrls: explorerService.txUrlWithFallbacks(result.hash),
    });
  } catch (err) {
    if (err instanceof XdrValidationError) {
      res.status(400).json({ error: err.code, message: err.detail });
      return;
    }
    next(err);
  }
});
