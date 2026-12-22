import {
  Transaction,
  FeeBumpTransaction,
  xdr,
  Contract,
  Address,
  Keypair,
  Account,
  TransactionBuilder,
  BASE_FEE,
  nativeToScVal,
  scValToNative,
  rpc,
} from '@stellar/stellar-sdk';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { config } from '../config';
import { isRetryableRpcError, rpcPool } from './rpcPool';
import { externalCallDuration } from './metrics';
import { validateXdr, XdrValidationError, recordSeenHash, checkFee } from './xdrValidator';
import { logger } from '../logger';

const tracer = trace.getTracer('soroban-service');

/** Shape of a Soroban transaction response returned by the API. */
export interface SorobanTxResponse {
  status: 'pending' | 'success' | 'failed' | 'expired';
  hash: string;
  error?: string;
}

/**
 * Error thrown when the Soroban RPC asks the caller to retry later
 * (`TRY_AGAIN_LATER`). The transaction was NOT accepted, so callers must
 * surface this as a retryable failure (HTTP 503) rather than a success.
 */
export class SorobanRetryableError extends Error {
  readonly code = 'TRY_AGAIN_LATER';
  readonly hash?: string;

  constructor(message = 'Soroban RPC is congested; retry later', hash?: string) {
    super(message);
    this.name = 'SorobanRetryableError';
    this.hash = hash;
  }
}

/**
 * Error thrown when the Soroban RPC cannot be reached or returns an
 * unexpected failure. Callers must surface this as a retryable failure
 * (HTTP 503) instead of silently reporting `pending`.
 */
export class SorobanRpcError extends Error {
  readonly code = 'RPC_ERROR';

  constructor(message = 'Soroban RPC request failed', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SorobanRpcError';
  }
}

/**
 * Error thrown when a `/fund/prepare` simulation fails. Callers must surface
 * this as a non-2xx response (HTTP 400) instead of returning a 200 with a
 * `simulation_failed` footprint.
 */
export class SorobanSimulationError extends Error {
  readonly code: string = 'SIMULATION_FAILED';

  constructor(message = 'Soroban simulation failed', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SorobanSimulationError';
  }
}

export class TokenMetadataNotFoundError extends Error {
  readonly code = 'TOKEN_NOT_FOUND';
  constructor(message = 'Contract is not a token') { super(message); this.name = 'TokenMetadataNotFoundError'; }
}

/** A simulation requiring archived ledger entries to be restored before retry. */
export class SorobanRestoreRequiredError extends SorobanSimulationError {
  readonly code = 'RESTORE_REQUIRED';
  readonly restorePreamble: unknown;

  constructor(restorePreamble: unknown) {
    super('Funding simulation requires ledger entries to be restored');
    this.name = 'SorobanRestoreRequiredError';
    this.restorePreamble = restorePreamble;
  }
}

/** Result of preparing an unsigned funding transaction for the client to sign. */
/** Result of simulating a batch funding transaction without submitting it (#1191). */
export interface BatchDryRunSimulation {
  success: boolean;
  /** Archived ledger entries must be restored first. */
  restoreRequired: boolean;
  /** Resource fee the network would charge, in stroops. */
  minResourceFee?: string;
  latestLedger?: number;
  error?: string;
}

export interface PreparedFundingTx {
  /** Base64-encoded unsigned transaction envelope the client must sign. */
  unsignedXdr: string;
  /** Footprint (ledger keys) required by the simulation. */
  footprint: string;
  /** Estimated fee in stroops. */
  fee: string;
}

const BASIS_POINTS_DENOM = 10000;

/**
 * Default RPC retention window (in seconds) after which a transaction that is
 * still `NOT_FOUND` can no longer be included and is considered expired.
 * Soroban RPCs typically retain ~24h of ledger history.
 */
const DEFAULT_RPC_RETENTION_SECONDS = 24 * 60 * 60;

/**
 * Tracks the time bounds (unix seconds) of transactions we have submitted so
 * that a persistent `NOT_FOUND` can be reported as `expired` once the
 * transaction's own validity window has elapsed.
 */
const submittedTxTimeBounds = new Map<string, { maxTime: number; submittedAt: number }>();

/**
 * In-process cache for the on-chain fee_bps value.
 * Avoids a contract read on every quote while staying fresh enough that a
 * governance fee change is reflected within one cache window.
 */
interface FeeBpsCache {
  feeBps: number;
  expiresAt: number;
}

/** Cache TTL in milliseconds — 60 s keeps quotes current without over-reading. */
const CONTRACT_FEE_CACHE_TTL_MS = 60_000;
const tokenMetadataCache = new Map<string, { value: { decimals: number; name: string; symbol: string }; expiresAt: number }>();

/** Shared fee cache — reset between tests by replacing the module. */
let feeBpsCache: FeeBpsCache | null = null;

/**
 * Decoded batch recipient derived from on-chain XDR arguments.
 */
export interface DecodedRecipient {
  target: string;
  amount: string;
}

/** Wraps the Soroban RPC server and bridge contract interactions. */
export class SorobanService {
  private networkPassphrase: string;
  private contractId: string;

  constructor() {
    this.networkPassphrase = config.soroban.networkPassphrase;
    this.contractId = config.soroban.bridgeContractId;
  }

  async getTokenMetadata(contractId: string): Promise<{ decimals: number; name: string; symbol: string }> {
    const cached = tokenMetadataCache.get(contractId);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    try {
      const contract = new Contract(contractId);
      const account = new Account('GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN', '0');
      const read = async (method: string) => {
        const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.networkPassphrase })
          .addOperation(contract.call(method)).setTimeout(30).build();
        const simulation = await rpcPool.execute((server) => server.simulateTransaction(tx), 'tokenMetadata');
        if (!SorobanService.isSimulationSuccess(simulation) || !simulation.result?.retval) throw new TokenMetadataNotFoundError();
        return scValToNative(simulation.result.retval);
      };
      const [decimals, name, symbol] = await Promise.all([read('decimals'), read('name'), read('symbol')]);
      if (!Number.isInteger(Number(decimals)) || typeof name !== 'string' || typeof symbol !== 'string') {
        throw new TokenMetadataNotFoundError();
      }
      const value = { decimals: Number(decimals), name, symbol };
      tokenMetadataCache.set(contractId, { value, expiresAt: Date.now() + 86_400_000 });
      return value;
    } catch (error) {
      if (error instanceof TokenMetadataNotFoundError) throw error;
      throw new SorobanRpcError('Unable to read token metadata', { cause: error });
    }
  }

  /**
   * Reads `fee_bps()` from the on-chain contract and caches the result
   * briefly so that repeated quote calls are cheap.
   *
   * Falls back to `config.soroban.feeBps` if the contract is unavailable
   * (e.g. in tests without a live RPC).
   *
   * @param source - Optional source address for per-user rebate lookup.
   * @param tokenAddress - Optional token contract address; required alongside
   *   `source` to look up a rebate, since rebates are tracked per (user, token).
   * @returns Effective fee in basis points after any rebate.
   */
  async getContractFeeBps(
    source?: string,
    tokenAddress?: string,
  ): Promise<{ feeBps: number; rebateBps: number }> {
    return tracer.startActiveSpan('contract.getFeeBps', async (span) => {
      try {
        let feeBps: number;

        // Use cached value when still fresh.
        const now = Date.now();
        if (feeBpsCache && now < feeBpsCache.expiresAt) {
          feeBps = feeBpsCache.feeBps;
        } else {
          try {
            const contract = new Contract(this.contractId);
            // Simulate a view call to fee_bps() — no auth required.
            const tx = new TransactionBuilder(
              new Account('GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN', '0'),
              { fee: BASE_FEE, networkPassphrase: this.networkPassphrase },
            )
              .addOperation(contract.call('fee_bps'))
              .setTimeout(30)
              .build();

            const simulation = await rpcPool.execute((server) => server.simulateTransaction(tx), 'simulateTransaction');
            if (
              SorobanService.isSimulationSuccess(simulation) &&
              simulation.result?.retval
            ) {
              const raw = simulation.result.retval;
              // fee_bps() returns a u32 scval.
              if (raw.switch().name === 'scvU32') {
                feeBps = raw.u32();
              } else {
                feeBps = config.soroban.feeBps;
              }
            } else {
              feeBps = config.soroban.feeBps;
            }
            feeBpsCache = { feeBps, expiresAt: now + CONTRACT_FEE_CACHE_TTL_MS };
          } catch {
            // RPC unavailable — degrade gracefully to env-var fallback.
            feeBps = config.soroban.feeBps;
          }
        }

        // Per-user rebate via rebate_for(user, token). Best-effort; 0 on any error.
        let rebateBps = 0;
        if (source && tokenAddress && this.contractId) {
          try {
            const contract = new Contract(this.contractId);
            const tx = new TransactionBuilder(
              new Account('GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN', '0'),
              { fee: BASE_FEE, networkPassphrase: this.networkPassphrase },
            )
              .addOperation(
                contract.call(
                  'rebate_for',
                  new Address(source).toScVal(),
                  new Address(tokenAddress).toScVal(),
                ),
              )
              .setTimeout(30)
              .build();

            const simulation = await rpcPool.execute((server) => server.simulateTransaction(tx), 'simulateTransaction');
            if (
              SorobanService.isSimulationSuccess(simulation) &&
              simulation.result?.retval
            ) {
              const raw = simulation.result.retval;
              if (raw.switch().name === 'scvU32') {
                rebateBps = raw.u32();
              }
            }
          } catch (err) {
            // rebate_for may not exist on all contract versions — degrade to 0.
            logger.debug({ err }, 'rebate_for simulation failed; defaulting rebateBps to 0');
          }
        }

        span.setAttributes({ 'contract.fee_bps': feeBps, 'contract.rebate_bps': rebateBps });
        return { feeBps, rebateBps };
      } finally {
        span.end();
      }
    });
  }

  /**
   * Returns a fee quote for a prospective funding transaction.
   *
   * Reads `fee_bps()` and `rebate_for(source)` from the on-chain contract
   * (with a short in-process cache) so the quote always reflects current
   * governance settings and per-user rebates.
   *
   * @param _sourceAsset - Asset code (e.g. `XLM`, `USDC`). Reserved for future rate lookup.
   * @param amount - Amount in stroops as an integer string.
   * @param sourceAddress - Funding source address; used for rebate lookup.
   * @param _targetAddress - Funding target address. Reserved for future use.
   * @param tokenAddress - Token contract address; required alongside
   *   `sourceAddress` to look up a per-user rebate.
   */
  async getQuote(
    _sourceAsset: string,
    amount: string,
    sourceAddress?: string,
    _targetAddress?: string,
    tokenAddress?: string,
  ): Promise<{ fee: string; feeBps: number; rebateBps: number }> {
    const { feeBps, rebateBps } = await this.getContractFeeBps(sourceAddress, tokenAddress);
    // The contract applies the tier discount as a percentage of the fee, in
    // basis points of the fee (see rebate_bps / effective_fee_bps in
    // lib.rs), not as a flat bps subtraction from feeBps.
    const effectiveBps = feeBps - Math.floor((feeBps * rebateBps) / BASIS_POINTS_DENOM);
    const amountBig = BigInt(amount);
    const fee = (amountBig * BigInt(effectiveBps)) / BigInt(BASIS_POINTS_DENOM);
    return { fee: fee.toString(), feeBps, rebateBps };
  }

  /**
   * Prepares an unsigned funding transaction for the client to sign.
   *
   * Builds a `fund_c_address` invocation, simulates it to obtain the required
   * footprint and fee, and returns the unsigned envelope.
   */
  async prepareFundingTransaction(
    source: string,
    target: string,
    tokenAddress: string,
    amount: string,
    memo?: string,
  ): Promise<PreparedFundingTx> {
    return tracer.startActiveSpan('contract.prepareFunding', async (span) => {
      try {
        const contract = new Contract(this.contractId);
        const sourceAccount = await rpcPool.execute((server) =>
          server.getAccount(source), 'getAccount',
        );

        const tx = new TransactionBuilder(sourceAccount, {
          fee: BASE_FEE,
          networkPassphrase: this.networkPassphrase,
        })
          .addOperation(
            contract.call(
              'fund_c_address',
              new Address(source).toScVal(),
              new Address(target).toScVal(),
              new Address(tokenAddress).toScVal(),
              nativeToScVal(BigInt(amount), { type: 'i128' }),
              nativeToScVal(memo ?? '', { type: 'string' }),
            ),
          )
          .setTimeout(30)
          .build();

        const simulation = await rpcPool.execute((server) => server.simulateTransaction(tx), 'simulateTransaction');
        if (rpc.Api.isSimulationRestore(simulation)) {
          throw new SorobanRestoreRequiredError(simulation.restorePreamble);
        }
        if (!SorobanService.isSimulationSuccess(simulation)) {
          throw new SorobanSimulationError('Funding simulation failed');
        }

        let prepared: Transaction;
        try {
          prepared = SorobanService.assembleTransaction(tx, simulation);
        } catch (err) {
          throw new SorobanSimulationError('Funding transaction assembly failed', { cause: err });
        }
        return {
          unsignedXdr: prepared.toXDR(),
          footprint: simulation.transactionData.build().toXDR('base64'),
          fee: prepared.fee,
        };
      } finally {
        span.end();
      }
    });
  }

  /**
   * Submits a signed single funding transaction after validating its XDR.
   *
   * @param signedXdr - Base64-encoded signed transaction envelope.
   */
  async submitFundingTransaction(signedXdr: string): Promise<SorobanTxResponse> {
    validateXdr(signedXdr, { endpoint: 'fund' });
    return this.submitTransaction(signedXdr);
  }

  /**
   * Dry run of a signed batch funding transaction (#1191): the same XDR
   * validation as submitBatchFundingTransaction, then a simulation.
   *
   * Nothing is sent to the network, so the source account's sequence number
   * (its nonce) is not consumed, and nothing is recorded: the replay-protection
   * hash is only stored by submitTransaction once the network accepts a
   * transaction. Simulation ignores signatures, so an envelope that would fail
   * signature checks can still simulate successfully.
   */
  async simulateBatchFundingTransaction(signedXdr: string): Promise<BatchDryRunSimulation> {
    validateXdr(signedXdr, { endpoint: 'batch' });
    return tracer.startActiveSpan('contract.simulateBatchFunding', async (span) => {
      try {
        const envelope = xdr.TransactionEnvelope.fromXDR(signedXdr, 'base64');
        const parsed = TransactionBuilder.fromXDR(envelope, this.networkPassphrase);
        const tx: Transaction = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
        const simulation = await rpcPool.execute((server) => server.simulateTransaction(tx), 'simulateTransaction');
        if (rpc.Api.isSimulationRestore(simulation)) {
          return { success: false, restoreRequired: true, error: 'ledger entries must be restored before this transaction can run' };
        }
        if (!SorobanService.isSimulationSuccess(simulation)) {
          const error = (simulation as { error?: unknown }).error;
          return { success: false, restoreRequired: false, error: typeof error === 'string' ? error : 'simulation failed' };
        }
        const ok = simulation as unknown as { minResourceFee?: string; latestLedger?: number };
        return {
          success: true,
          restoreRequired: false,
          minResourceFee: ok.minResourceFee,
          latestLedger: ok.latestLedger,
        };
      } finally {
        span.end();
      }
    });
  }

  /**
   * Submits a signed batch funding transaction after validating its XDR.
   *
   * @param signedXdr - Base64-encoded signed transaction envelope.
   */
  async submitBatchFundingTransaction(signedXdr: string): Promise<SorobanTxResponse> {
    validateXdr(signedXdr, { endpoint: 'batch' });
    return this.submitTransaction(signedXdr);
  }

  /**
   * Submits a signed transaction to the Soroban RPC and records its time
   * bounds so a later `NOT_FOUND` can be classified as `expired`.
   */
  async submitTransaction(signedXdr: string): Promise<SorobanTxResponse> {
    return tracer.startActiveSpan('contract.submitTransaction', async (span) => {
      const start = Date.now();
      let hash = '';
      try {
        const envelope = xdr.TransactionEnvelope.fromXDR(signedXdr, 'base64');
        const parsed = TransactionBuilder.fromXDR(envelope, this.networkPassphrase);
        const isFeeBump = parsed instanceof FeeBumpTransaction;
        const tx: Transaction = isFeeBump ? (parsed as FeeBumpTransaction).innerTransaction : parsed;

        // Range-check the outer fee-bump fee too: that is what the fee
        // source actually pays, and it is distinct from the inner fee that
        // the validator's checkFee already covers for non-fee-bump cases.
        if (isFeeBump) {
          checkFee(parsed as FeeBumpTransaction);
        }

        // Use the outer hash for RPC status polling (that is what
        // sendTransaction/getTransaction key on), but the inner hash for
        // duplicate detection, matching what validateXdr checked.
        const outerHash = parsed.hash().toString('hex');
        hash = outerHash;
        const innerHash = tx.hash().toString('hex');
        submittedTxTimeBounds.set(outerHash, {
          maxTime: tx.timeBounds?.maxTime ? Number(tx.timeBounds.maxTime) : 0,
          submittedAt: Math.floor(Date.now() / 1000),
        });

        const response = await rpcPool.execute(
          (server) => server.sendTransaction(parsed),
          { failover: false, method: 'sendTransaction' },
        );
        if (response.status === 'TRY_AGAIN_LATER') {
          throw new SorobanRetryableError(undefined, hash);
        }
        if (response.status === 'ERROR') {
          return { status: 'failed', hash: outerHash, error: response.errorResult?.toXDR('base64') };
        }
        if (response.status === 'PENDING' || response.status === 'DUPLICATE') {
          recordSeenHash(innerHash);
        }
        return { status: 'pending', hash: outerHash };
      } catch (err) {
        if (err instanceof SorobanRetryableError) throw err;
        if (isRetryableRpcError(err)) {
          throw new SorobanRetryableError(
            'Soroban submission may have reached the network; poll transaction status by hash',
            hash,
          );
        }
        throw new SorobanRpcError('Soroban submitTransaction failed', { cause: err });
      } finally {
        externalCallDuration.observe({ service: 'soroban' }, (Date.now() - start) / 1000);
        span.end();
      }
    });
  }

  /**
   * Polls the RPC for the final status of a submitted transaction.
   */
  async getTransactionStatus(hash: string): Promise<SorobanTxResponse> {
    return tracer.startActiveSpan('contract.getTransactionStatus', async (span) => {
      try {
        const response = await rpcPool.execute((server) => server.getTransaction(hash), 'getTransaction');
        if (response.status === 'SUCCESS') {
          submittedTxTimeBounds.delete(hash);
          return { status: 'success' as const, hash };
        }
        if (response.status === 'FAILED') {
          submittedTxTimeBounds.delete(hash);
          return { status: 'failed' as const, hash };
        }

        // NOT_FOUND — decide whether the tx's validity window has elapsed.
        const tracked = submittedTxTimeBounds.get(hash);
        const nowSec = Math.floor(Date.now() / 1000);
        if (tracked) {
          const expiry = tracked.maxTime || tracked.submittedAt + DEFAULT_RPC_RETENTION_SECONDS;
          if (nowSec >= expiry) {
            submittedTxTimeBounds.delete(hash);
            return { status: 'expired' as const, hash };
          }
        }
        return { status: 'pending' as const, hash };
      } catch (err) {
        throw new SorobanRpcError('Soroban getTransaction failed', { cause: err });
      } finally {
        span.end();
      }
    });
  }

  /** Type guard for a successful Soroban simulation response. */
  static isSimulationSuccess(simulation: unknown): simulation is {
    result?: { retval?: xdr.ScVal };
    transactionData: { build(): xdr.SorobanTransactionData };
  } {
    return (
      typeof simulation === 'object' && simulation !== null &&
      rpc.Api.isSimulationSuccess(simulation as Parameters<typeof rpc.Api.isSimulationSuccess>[0])
    );
  }

  /** Assembles a simulated transaction into a prepared envelope. */
  static assembleTransaction(
    tx: Transaction,
    simulation: Parameters<typeof rpc.assembleTransaction>[1],
  ): Transaction {
    try {
      return rpc.assembleTransaction(tx, simulation).build();
    } catch (err) {
      throw new SorobanSimulationError('Funding transaction assembly failed', { cause: err });
    }
  }
}

export const sorobanService = new SorobanService();
