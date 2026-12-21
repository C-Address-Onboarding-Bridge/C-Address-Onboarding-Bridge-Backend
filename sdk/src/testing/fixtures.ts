import type {
  Quote,
  FundingResult,
  TransactionStatus,
  FundingPrepareResult,
  CexWithdrawalResult,
  MoonpayWidgetResult,
  TransakWidgetResult,
  BridgeStatus,
  QuoteParams,
  FundParams,
  Token,
  TokenMetadata,
  Transaction,
  PaginatedResponse,
} from '../types.js';

/** Valid 56-char Stellar C-address (Soroban contract) for use in tests. */
export const MOCK_C_ADDRESS = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';
/** Valid 56-char Stellar G-address (classic account) for use in tests. */
export const MOCK_G_ADDRESS = 'GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA';
/** Valid 56-char token contract address for use in tests. */
export const MOCK_TOKEN_ADDRESS = 'CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3';
/** Deterministic mock transaction hash for use in test assertions. */
export const MOCK_TX_HASH = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

/** Ready-to-use QuoteParams fixture. */
export const MOCK_QUOTE_PARAMS: QuoteParams = {
  sourceAsset: 'XLM',
  amount: '10000',
  targetAddress: MOCK_C_ADDRESS,
};

/** Ready-to-use FundParams fixture. */
export const MOCK_FUND_PARAMS: FundParams = {
  sourceAddress: MOCK_G_ADDRESS,
  targetAddress: MOCK_C_ADDRESS,
  tokenAddress: MOCK_TOKEN_ADDRESS,
  amount: '10000',
  memo: 'test',
};

/** Ready-to-use native Token fixture. */
export const MOCK_NATIVE_TOKEN: Token = { type: 'native' };

/** Ready-to-use SAC Token fixture. */
export const MOCK_SAC_TOKEN: Token = { type: 'sac', contractId: MOCK_TOKEN_ADDRESS };

/** Ready-to-use TransactionFilters fixture for listing tests. */
export const MOCK_TRANSACTION_FILTERS = {
  status: 'pending' as const,
  fromDate: '2024-01-01',
  toDate: '2024-12-31',
};

/** Ready-to-use TokenMetadata fixture for a SAC token. */
export const MOCK_TOKEN_METADATA: TokenMetadata = {
  decimals: 6,
  name: 'USD Coin',
  symbol: 'USDC',
  issuer: MOCK_G_ADDRESS,
};

/**
 * Type-safe fixture factories that return realistic mock response objects.
 * Every factory accepts an optional overrides argument for targeted customisation.
 *
 * @example
 * const quote = fixtures.quote({ rate: '2.0' });
 * const failed = fixtures.transactionStatus('failed');
 */
export const fixtures = {
  quote(overrides?: Partial<Quote>): Quote {
    return {
      estimatedFee: '100',
      expectedReceive: '9900',
      feeBps: 100,
      rate: '1.0',
      ...overrides,
    };
  },

  fundingResult(overrides?: Partial<FundingResult>): FundingResult {
    return {
      status: 'pending',
      hash: MOCK_TX_HASH,
      ...overrides,
    };
  },

  transactionStatus(status: BridgeStatus = 'pending', overrides?: Partial<TransactionStatus>): TransactionStatus {
    return {
      status,
      hash: MOCK_TX_HASH,
      ...(status === 'failed' && { error: 'Transaction reverted' }),
      ...overrides,
    };
  },

  /** A single transaction record as returned by GET /api/v1/transactions. */
  transaction(overrides?: Partial<Transaction>): Transaction {
    return {
      id: 'tx-mock-0001',
      status: 'pending',
      hash: MOCK_TX_HASH,
      sourceAsset: 'XLM',
      amount: '10000',
      fee: '100',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
      ...overrides,
    };
  },

  /** A cursor-paginated page of transactions, as returned by GET /api/v1/transactions. */
  transactionsPage(
    overrides?: Partial<PaginatedResponse<Transaction>>,
    count = 2,
  ): PaginatedResponse<Transaction> {
    const data = Array.from({ length: count }, (_, i) =>
      fixtures.transaction({ id: `tx-mock-${String(i).padStart(4, '0')}` }),
    );
    return {
      data,
      nextCursor: 'mock-next-cursor',
      hasMore: true,
      ...overrides,
    };
  },

  fundingPrepareResult(overrides?: Partial<FundingPrepareResult>): FundingPrepareResult {
    return {
      unsignedXdr: 'AAAAAgAAAAB...mock-unsigned-xdr...',
      footprint: 'AAAAAgAAAAB...mock-footprint...',
      fee: '100',
      sourceAddress: MOCK_FUND_PARAMS.sourceAddress,
      targetAddress: MOCK_FUND_PARAMS.targetAddress,
      tokenAddress: MOCK_FUND_PARAMS.tokenAddress,
      amount: MOCK_FUND_PARAMS.amount,
      memo: MOCK_FUND_PARAMS.memo,
      ...overrides,
    };
  },

  cexWithdrawalResult(overrides?: Partial<CexWithdrawalResult>): CexWithdrawalResult {
    return {
      status: 'pending',
      withdrawalId: 'wd-mock-0001',
      exchangeTxId: 'exch-0001',
      estimatedArrival: '2024-01-01T00:05:00.000Z',
      fee: '5',
      ...overrides,
    };
  },

  moonpayWidgetResult(overrides?: Partial<MoonpayWidgetResult>): MoonpayWidgetResult {
    return {
      url: `https://buy.moonpay.com?apiKey=mock&walletAddress=${MOCK_C_ADDRESS}`,
      ...overrides,
    };
  },

  transakWidgetResult(overrides?: Partial<TransakWidgetResult>): TransakWidgetResult {
    return {
      url: `https://global.transak.com?apiKey=mock&walletAddress=${MOCK_C_ADDRESS}`,
      ...overrides,
    };
  },

  /** Standard API error body shape, matching what the real API returns. */
  apiError(message: string, code?: string): { message: string; code?: string } {
    return code !== undefined ? { message, code } : { message };
  },

    token(overrides?: Partial<Token>): Token {
    return { type: 'sac', contractId: MOCK_TOKEN_ADDRESS, ...overrides };
  },

  tokenMetadata(overrides?: Partial<TokenMetadata>): TokenMetadata {
    return {
      decimals: 6,
      name: 'USD Coin',
      symbol: 'USDC',
      issuer: MOCK_G_ADDRESS,
      ...overrides,
    };
  },
};
