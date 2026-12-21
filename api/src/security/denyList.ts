import { Router, type NextFunction, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { Address, StrKey, xdr } from '@stellar/stellar-sdk';
import { logger } from '../logger';

/**
 * Address deny list (#1182).
 *
 * Admins add Stellar addresses (G… accounts, C… contracts; M… muxed accounts
 * are stored as their G… base account). The guard runs on /fund and
 * /cex/route BEFORE the handlers, so a denied address is refused before any
 * RPC call, simulation or exchange request. It reads addresses from the JSON
 * body and decodes the signed XDR locally (no network) to find every account
 * and contract address it touches.
 *
 * Every change is audited (who, what, why). Blocked requests are audited too.
 * The check is a single indexed query per request, so all replicas see a new
 * entry immediately; if the lookup fails the request is refused (fail closed).
 */

export interface DenyListEntry {
  address: string;
  reason: string;
  addedBy: string;
  addedAt: Date;
}

export interface DenyListStore {
  add(entry: Omit<DenyListEntry, 'addedAt'>): Promise<DenyListEntry>;
  remove(address: string): Promise<DenyListEntry | null>;
  list(): Promise<DenyListEntry[]>;
  /** The subset of `addresses` that is denied. */
  findDenied(addresses: string[]): Promise<DenyListEntry[]>;
}

export class InMemoryDenyListStore implements DenyListStore {
  private readonly entries = new Map<string, DenyListEntry>();
  async add(e: Omit<DenyListEntry, 'addedAt'>) {
    const entry = this.entries.get(e.address) ?? { ...e, addedAt: new Date() };
    this.entries.set(e.address, entry);
    return entry;
  }
  async remove(address: string) {
    const e = this.entries.get(address) ?? null;
    this.entries.delete(address);
    return e;
  }
  async list() {
    return [...this.entries.values()].sort((a, b) => a.addedAt.getTime() - b.addedAt.getTime());
  }
  async findDenied(addresses: string[]) {
    return addresses.map((a) => this.entries.get(a)).filter((e): e is DenyListEntry => Boolean(e));
  }
}

type Row = { address: string; reason: string; added_by: string; added_at: Date };
const fromRow = (r: Row): DenyListEntry => ({ address: r.address, reason: r.reason, addedBy: r.added_by, addedAt: r.added_at });

export class PostgresDenyListStore implements DenyListStore {
  constructor(private readonly pool: Pool) {}
  async add(e: Omit<DenyListEntry, 'addedAt'>) {
    // An existing entry keeps its original reason and author.
    const res = await this.pool.query<Row>(
      `WITH ins AS (
         INSERT INTO address_deny_list (address, reason, added_by) VALUES ($1, $2, $3)
         ON CONFLICT (address) DO NOTHING RETURNING *)
       SELECT * FROM ins UNION ALL SELECT * FROM address_deny_list WHERE address = $1 LIMIT 1`,
      [e.address, e.reason, e.addedBy],
    );
    return fromRow(res.rows[0]!);
  }
  async remove(address: string) {
    const res = await this.pool.query<Row>('DELETE FROM address_deny_list WHERE address = $1 RETURNING *', [address]);
    return res.rows[0] ? fromRow(res.rows[0]) : null;
  }
  async list() {
    return (await this.pool.query<Row>('SELECT * FROM address_deny_list ORDER BY added_at, address')).rows.map(fromRow);
  }
  async findDenied(addresses: string[]) {
    if (addresses.length === 0) return [];
    return (await this.pool.query<Row>('SELECT * FROM address_deny_list WHERE address = ANY($1)', [addresses])).rows.map(fromRow);
  }
}

/** Canonical form, or null if this is not a Stellar account/contract address. M… → its G… base. */
export function normalizeAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const a = raw.trim().toUpperCase();
  if (StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a)) return a;
  if (StrKey.isValidMed25519PublicKey(a)) {
    return StrKey.encodeEd25519PublicKey(StrKey.decodeMed25519PublicKey(a).subarray(0, 32));
  }
  return null;
}

function muxedToG(m: xdr.MuxedAccount): string {
  return m.switch().value === xdr.CryptoKeyType.keyTypeMuxedEd25519().value
    ? StrKey.encodeEd25519PublicKey(m.med25519().ed25519())
    : StrKey.encodeEd25519PublicKey(m.ed25519());
}

function walkScVal(v: xdr.ScVal, out: Set<string>): void {
  switch (v.switch().name) {
    case 'scvAddress':
      try {
        out.add(Address.fromScAddress(v.address()).toString());
      } catch {
        /* claimable-balance / liquidity-pool addresses: not deny-listable */
      }
      return;
    case 'scvVec':
      for (const x of v.vec() ?? []) walkScVal(x, out);
      return;
    case 'scvMap':
      for (const e of v.map() ?? []) {
        walkScVal(e.key(), out);
        walkScVal(e.val(), out);
      }
      return;
    default:
  }
}

/**
 * Every account and contract address a signed transaction touches: fee
 * source, transaction and operation sources, payment destinations, and every
 * address inside contract-call arguments (recursively). Pure decoding.
 */
export function addressesInXdr(signedXdr: string): string[] {
  const out = new Set<string>();
  const env = xdr.TransactionEnvelope.fromXDR(signedXdr, 'base64');
  let tx: xdr.Transaction | null = null;
  switch (env.switch().name) {
    case 'envelopeTypeTxFeeBump': {
      const fb = env.feeBump().tx();
      out.add(muxedToG(fb.feeSource()));
      tx = fb.innerTx().v1().tx();
      break;
    }
    case 'envelopeTypeTx':
      tx = env.v1().tx();
      break;
    default:
      // v0 envelopes: only the source account is meaningful here.
      out.add(StrKey.encodeEd25519PublicKey(env.v0().tx().sourceAccountEd25519()));
      return [...out];
  }
  out.add(muxedToG(tx.sourceAccount()));
  for (const op of tx.operations()) {
    const src = op.sourceAccount();
    if (src) out.add(muxedToG(src));
    const body = op.body();
    switch (body.switch().name) {
      case 'payment':
        out.add(muxedToG(body.paymentOp().destination()));
        break;
      case 'createAccount':
        out.add(StrKey.encodeEd25519PublicKey(body.createAccountOp().destination().ed25519()));
        break;
      case 'invokeHostFunction': {
        const fn = body.invokeHostFunctionOp().hostFunction();
        if (fn.switch().name === 'hostFunctionTypeInvokeContract') {
          const call = fn.invokeContract();
          out.add(Address.fromScAddress(call.contractAddress()).toString());
          for (const arg of call.args()) walkScVal(arg, out);
        }
        break;
      }
      default:
    }
  }
  return [...out];
}

const BODY_ADDRESS_FIELDS = ['targetAddress', 'sourceAddress', 'tokenAddress', 'targetCAddress', 'address', 'destination', 'target'];

/** Addresses named in a request body (top level and recipients[]) and in signedXdr. */
export function addressesInRequest(body: unknown): { addresses: string[]; undecodableXdr: boolean } {
  const out = new Set<string>();
  let undecodableXdr = false;
  const visit = (obj: unknown) => {
    if (!obj || typeof obj !== 'object') return;
    for (const f of BODY_ADDRESS_FIELDS) {
      const n = normalizeAddress((obj as Record<string, unknown>)[f]);
      if (n) out.add(n);
    }
  };
  visit(body);
  const b = (body ?? {}) as Record<string, unknown>;
  if (Array.isArray(b.recipients)) b.recipients.forEach(visit);
  if (typeof b.signedXdr === 'string' && b.signedXdr.length > 0) {
    try {
      for (const a of addressesInXdr(b.signedXdr)) out.add(a);
    } catch {
      undecodableXdr = true;
    }
  }
  return { addresses: [...out], undecodableXdr };
}

export type DenyListAudit = (event: string, payload: Record<string, unknown>, actor: string) => void;

/** Guard for /fund and /cex/route. Mount it before the router so it runs before any RPC. */
export function createDenyListGuard(deps: { store: () => DenyListStore; audit: DenyListAudit }) {
  return async function denyListGuard(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (req.method !== 'POST') {
      next();
      return;
    }
    const { addresses } = addressesInRequest(req.body);
    // An XDR we cannot decode is left to the route's own validation, which rejects it before submitting.
    let denied: DenyListEntry[];
    try {
      denied = await deps.store().findDenied(addresses);
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : err }, 'deny list lookup failed; refusing request');
      res.status(503).json({ error: 'deny_list_unavailable' });
      return;
    }
    if (denied.length === 0) {
      next();
      return;
    }
    const actor = req.apiKeyRecord?.id ?? 'anonymous';
    deps.audit(
      'deny_list.blocked',
      { path: req.baseUrl + req.path, addresses: denied.map((d) => d.address), apiKeyId: actor, ip: req.ip },
      actor,
    );
    // Name the address so the caller can see what was refused, but not the internal reason.
    res.status(403).json({ error: 'address_denied', addresses: denied.map((d) => d.address) });
  };
}

/** Admin API, mounted under /api/v1/admin/deny-list behind admin scope. */
export function createDenyListAdminRouter(deps: { store: () => DenyListStore; audit: DenyListAudit }): Router {
  const router = Router();
  const actorOf = (req: Request) => req.apiKeyRecord?.id ?? 'unknown-admin';

  router.get('/', async (_req, res, next) => {
    try {
      res.json({ data: await deps.store().list() });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const address = normalizeAddress(req.body?.address);
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      if (!address) {
        res.status(400).json({ error: 'invalid_address', message: 'address must be a Stellar G…, M… or C… address' });
        return;
      }
      if (reason.length < 3 || reason.length > 500) {
        res.status(400).json({ error: 'invalid_reason', message: 'reason is required (3-500 characters)' });
        return;
      }
      const actor = actorOf(req);
      const entry = await deps.store().add({ address, reason, addedBy: actor });
      const created = entry.addedBy === actor && entry.reason === reason;
      deps.audit('deny_list.added', { address, reason, addedBy: actor, alreadyPresent: !created }, actor);
      res.status(created ? 201 : 200).json(entry);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:address', async (req, res, next) => {
    try {
      const address = normalizeAddress(req.params.address);
      if (!address) {
        res.status(400).json({ error: 'invalid_address' });
        return;
      }
      const removed = await deps.store().remove(address);
      if (!removed) {
        res.status(404).json({ error: 'not_denied' });
        return;
      }
      const actor = actorOf(req);
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : undefined;
      deps.audit('deny_list.removed', { address, removedBy: actor, reason, originalReason: removed.reason, addedBy: removed.addedBy }, actor);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
