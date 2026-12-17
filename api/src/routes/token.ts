import { Router, Request, Response } from 'express';
import { logger } from '../logger';
import { StrKey } from '@stellar/stellar-sdk';
import { sorobanService, SorobanRpcError, TokenMetadataNotFoundError } from '../services/soroban';

const router = Router();
let assetsCache: { value: unknown; expiresAt: number } | undefined;

router.get('/assets', (_req: Request, res: Response) => {
  if (assetsCache && assetsCache.expiresAt > Date.now()) return res.json(assetsCache.value);
  let configured: unknown[] = [];
  try { configured = JSON.parse(process.env.SUPPORTED_ASSETS_JSON ?? '[]') as unknown[]; } catch { configured = []; }
  const value = { data: [{ symbol: 'XLM', decimals: 7, minimumAmount: '1', status: 'active', contractId: 'native' }, ...configured] };
  assetsCache = { value, expiresAt: Date.now() + 30_000 };
  return res.json(value);
});

/**
 * Issue #672: GET /api/v1/token/:contractId/metadata
 * Returns token metadata (decimals, name, symbol) for a given contract ID.
 * For native XLM returns hardcoded values; for SAC tokens queries contract via RPC.
 *
 * Issue #804: returns the bare TokenMetadata object (no {success, data}
 * envelope) so the SDK can consume it directly.
 */
router.get(
  '/:contractId/metadata',
  async (req: Request, res: Response) => {
    const { contractId } = req.params;

    try {
      // Native XLM
      if (contractId === 'native') {
        return res.json({
          decimals: 7,
          name: 'Stellar Lumens',
          symbol: 'XLM',
        });
      }

      if (!StrKey.isValidContract(contractId)) return res.status(400).json({ error: 'invalid_contract_id' });
      return res.json(await sorobanService.getTokenMetadata(contractId));
    } catch (error) {
      if (error instanceof TokenMetadataNotFoundError) return res.status(404).json({ error: 'token_not_found' });
      if (error instanceof SorobanRpcError) return res.status(503).json({ error: 'rpc_unavailable' });
      logger.error('Failed to fetch token metadata', { contractId, error });
      res.status(500).json({ error: 'internal_server_error' });
    }
  }
);

export const tokenRouter = router;
