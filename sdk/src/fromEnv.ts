/** BridgeClient.fromEnv for 12-factor configuration (#1215). */
export interface EnvLike { [key: string]: string | undefined }

export interface FromEnvResult {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  retry?: { maxRetries?: number };
}

export class ConfigurationError extends Error {}

export function configFromEnv(env: EnvLike): FromEnvResult {
  const baseUrl = env.BRIDGE_API_URL;
  const apiKey = env.BRIDGE_API_KEY;
  const missing: string[] = [];
  if (!baseUrl) missing.push('BRIDGE_API_URL');
  if (!apiKey) missing.push('BRIDGE_API_KEY');
  if (missing.length) {
    // Names only — never include values (secrets) in the error.
    throw new ConfigurationError(`Missing required environment variables: ${missing.join(', ')}`);
  }
  const timeoutMs = env.BRIDGE_TIMEOUT_MS ? Number(env.BRIDGE_TIMEOUT_MS) : undefined;
  const maxRetries = env.BRIDGE_MAX_RETRIES ? Number(env.BRIDGE_MAX_RETRIES) : undefined;
  return { baseUrl: baseUrl!, apiKey: apiKey!, ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(maxRetries !== undefined ? { retry: { maxRetries } } : {}) };
}
