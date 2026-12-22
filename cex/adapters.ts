import { defaultCexHandlers, type CexConfig, type GetWithdrawalStatusHandler, type WithdrawalHandler } from './withdrawal-router';
import { bybitGetWithdrawalStatus, bybitWithdrawalHandler } from './bybit';
import { okxGetWithdrawalStatus, okxWithdrawalHandler } from './okx';

/**
 * All withdrawal adapters shipped with the reference module, keyed by the
 * exchange name accepted by `WithdrawalRouter.registerExchange`
 * (ADR-006). Binance, Coinbase, Kraken and generic come from
 * `defaultCexHandlers`; OKX (#1230) and Bybit (#1231) are added here.
 */
export const adapterWithdrawalHandlers: Record<string, WithdrawalHandler> = {
  ...defaultCexHandlers,
  okx: okxWithdrawalHandler,
  bybit: bybitWithdrawalHandler,
};

/**
 * Status lookups used by the reconciliation job (#1234) to resolve
 * `status: 'unknown'` withdrawals without re-sending them. Only exchanges
 * that expose a queryable withdrawal record are listed.
 */
export const adapterStatusHandlers: Record<string, GetWithdrawalStatusHandler> = {
  okx: okxGetWithdrawalStatus,
  bybit: bybitGetWithdrawalStatus,
};

/**
 * Registers every built-in adapter on a router.
 *
 * @param router - Router to populate.
 * @param configs - Exchange name -> credentials/base URL.
 */
export function registerDefaultAdapters(
  router: { registerExchange: (name: string, config: CexConfig, handler: WithdrawalHandler) => void },
  configs: Record<string, CexConfig>,
): void {
  for (const [name, handler] of Object.entries(adapterWithdrawalHandlers)) {
    router.registerExchange(name, configs[name] ?? { name, apiBaseUrl: '' }, handler);
  }
}
