import { Request, Response, NextFunction } from 'express';
import { integrityAuditLog } from './auditLog';

export interface ScreeningDecision { allowed: boolean; reason?: string; provider: string; }
export interface ScreeningProvider { screen(address: string, signal: AbortSignal): Promise<ScreeningDecision>; }

export class StaticListScreeningProvider implements ScreeningProvider {
  private readonly blocked = new Set((process.env.SCREENING_BLOCKLIST ?? '').split(',').map((item) => item.trim()).filter(Boolean));
  async screen(address: string): Promise<ScreeningDecision> {
    return this.blocked.has(address)
      ? { allowed: false, reason: 'address_blocklisted', provider: 'static-list' }
      : { allowed: true, provider: 'static-list' };
  }
}

export class NoopScreeningProvider implements ScreeningProvider {
  async screen(_address: string): Promise<ScreeningDecision> { return { allowed: true, provider: 'noop' }; }
}

const provider: ScreeningProvider = process.env.SCREENING_BLOCKLIST ? new StaticListScreeningProvider() : new NoopScreeningProvider();

export async function screeningMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  const address = req.body?.targetAddress ?? req.body?.targetCAddress ?? req.body?.target;
  if (typeof address !== 'string') { next(); return; }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.SCREENING_TIMEOUT_MS ?? 1500));
  try {
    const decision = await provider.screen(address, controller.signal);
    await integrityAuditLog.append('address_screening', { address, ...decision }, req.apiKeyRecord?.id ?? 'api-key');
    if (!decision.allowed) { res.status(403).json({ error: 'address_screening_rejected', reason: decision.reason }); return; }
    next();
  } catch (error) {
    await integrityAuditLog.append('address_screening', { address, decision: 'error' }, req.apiKeyRecord?.id ?? 'api-key');
    if (process.env.SCREENING_FAIL_OPEN === 'true') { next(); return; }
    res.status(503).json({ error: 'address_screening_unavailable' });
  } finally { clearTimeout(timeout); }
}
