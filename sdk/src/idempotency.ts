/** Stable idempotency keys across retries, with caller override (#1214). */
export function resolveIdempotencyKey(
  supplied: string | undefined,
  keyForOperation: () => string,
  cache: Map<string, string> = new Map(),
  operationId: string = 'default',
): string {
  if (supplied) return supplied; // caller key always wins
  const existing = cache.get(operationId);
  if (existing) return existing;
  const key = keyForOperation();
  cache.set(operationId, key);
  return key;
}
