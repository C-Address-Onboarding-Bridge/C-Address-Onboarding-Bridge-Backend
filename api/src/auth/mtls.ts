import crypto from 'node:crypto';
import net from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import { logger } from '../logger';

/**
 * Optional mTLS client-certificate → tenant mapping (#1184). Off by default.
 *
 * TLS terminates at a proxy (AWS ALB with mutual TLS, or Nginx with
 * ssl_verify_client) that verifies the client certificate against the trust
 * store and forwards it in a header. This middleware:
 *
 *   - trusts that header ONLY when the TCP peer (req.socket.remoteAddress,
 *     never X-Forwarded-For) is in MTLS_TRUSTED_PROXIES; from anyone else the
 *     header is removed and ignored;
 *   - accepts the certificate as URL-encoded PEM (ALB's
 *     X-Amzn-Mtls-Clientcert-Leaf, Nginx's $ssl_client_escaped_cert) or as a
 *     SHA-256 fingerprint, and rejects certificates outside their validity window;
 *   - maps the certificate's SHA-256 fingerprint to an API key id through
 *     MTLS_CERT_BINDINGS, and records it as req.mtlsTenantKeyId.
 *
 * authenticate() then uses it: alone, the certificate authenticates as that
 * tenant's key (same scopes and checks); with an API key or bearer token, the
 * certificate must belong to the same tenant.
 */

declare module 'express-serve-static-core' {
  interface Request {
    mtlsTenantKeyId?: string;
    mtlsFingerprint?: string;
  }
}

export interface MtlsConfig {
  enabled: boolean;
  header: string;
  trustedProxies: net.BlockList;
  trustedProxyList: string[];
  bindings: Map<string, string>;
}

export const normalizeFingerprint = (fp: string) => fp.replace(/[^0-9a-f]/gi, '').toLowerCase();

export function parseMtlsConfig(env: NodeJS.ProcessEnv = process.env): MtlsConfig {
  const list = (env.MTLS_TRUSTED_PROXIES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const blocks = new net.BlockList();
  for (const entry of list) {
    const [addr, bits] = entry.split('/');
    const type = net.isIPv6(addr!) ? 'ipv6' : 'ipv4';
    if (!net.isIP(addr!)) throw new Error(`MTLS_TRUSTED_PROXIES: not an IP or CIDR: ${entry}`);
    if (bits !== undefined) blocks.addSubnet(addr!, Number(bits), type);
    else blocks.addAddress(addr!, type);
  }
  const bindings = new Map<string, string>();
  if (env.MTLS_CERT_BINDINGS) {
    const parsed = JSON.parse(env.MTLS_CERT_BINDINGS) as Record<string, string>;
    for (const [fp, keyId] of Object.entries(parsed)) {
      const n = normalizeFingerprint(fp);
      if (n.length !== 64) throw new Error(`MTLS_CERT_BINDINGS: ${fp} is not a SHA-256 fingerprint`);
      bindings.set(n, keyId);
    }
  }
  const enabled = env.MTLS_ENABLED === 'true';
  if (enabled && list.length === 0) throw new Error('MTLS_ENABLED=true requires MTLS_TRUSTED_PROXIES');
  return { enabled, header: (env.MTLS_CERT_HEADER ?? 'x-client-cert').toLowerCase(), trustedProxies: blocks, trustedProxyList: list, bindings };
}

export function isTrustedPeer(cfg: MtlsConfig, remote: string | undefined): boolean {
  if (!remote) return false;
  const addr = remote.startsWith('::ffff:') && net.isIPv4(remote.slice(7)) ? remote.slice(7) : remote;
  return cfg.trustedProxies.check(addr, net.isIPv6(addr) ? 'ipv6' : 'ipv4');
}

/** SHA-256 fingerprint (lowercase hex) of the forwarded certificate, or null if unusable. */
export function fingerprintFromHeader(value: string, now = new Date()): string | null {
  const v = value.trim();
  const hex = normalizeFingerprint(v);
  if (!v.includes('-----') && !v.includes('%2D') && hex.length === 64) return hex;
  let pem: string;
  try {
    pem = decodeURIComponent(v.replace(/\+/g, ' '));
  } catch {
    return null;
  }
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) return null;
  try {
    const cert = new crypto.X509Certificate(pem);
    if (now < new Date(cert.validFrom) || now > new Date(cert.validTo)) return null;
    return normalizeFingerprint(cert.fingerprint256);
  } catch {
    return null;
  }
}

/** Mount on /api before request signing and auth. A no-op unless MTLS_ENABLED=true. */
export function createMtlsMiddleware(cfg: MtlsConfig) {
  return function mtlsIdentify(req: Request, _res: Response, next: NextFunction): void {
    const raw = req.headers[cfg.header];
    if (raw === undefined) {
      next();
      return;
    }
    // Never let anything downstream read a header we did not vouch for.
    delete req.headers[cfg.header];
    if (!cfg.enabled) {
      next();
      return;
    }
    if (!isTrustedPeer(cfg, req.socket.remoteAddress)) {
      logger.warn({ peer: req.socket.remoteAddress }, 'mTLS: certificate header from an untrusted peer ignored');
      next();
      return;
    }
    const fp = fingerprintFromHeader(Array.isArray(raw) ? raw[0]! : raw);
    if (!fp) {
      next();
      return;
    }
    req.mtlsFingerprint = fp;
    const keyId = cfg.bindings.get(fp);
    if (keyId) req.mtlsTenantKeyId = keyId;
    next();
  };
}
