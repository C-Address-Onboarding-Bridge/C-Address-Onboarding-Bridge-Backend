import type { Pool, PoolClient } from 'pg';
import crypto from 'crypto';
import { withSystemAccess, withTenant } from './tenantDb';
import type { DLQEntry, DeliveryAttempt, WebhookRegistration, WebhookStore } from './webhookDelivery';

interface RegistrationRow {
  id: string;
  api_key_id: string | null;
  url: string;
  secret: string | null;
  events: string | string[] | null;
  created_at: number | string;
}

interface DeliveryAttemptRow {
  id: string;
  registration_id: string;
  webhook_url: string;
  event: string;
  status_code: number | null;
  error: string | null;
  delivered_at: number | string;
  attempt_number: number;
}

interface DLQRow {
  id: string;
  registration_id: string;
  event: string;
  payload: unknown;
  attempts: unknown;
  failed_at: number | string;
  registration_url: string;
  registration_secret: string | null;
  registration_api_key_id: string | null;
  registration_events: string | string[] | null;
  registration_created_at: number | string;
}

function parseEvents(events: RegistrationRow['events']): string[] {
  if (Array.isArray(events)) return events;
  if (!events) return [];
  try {
    const parsed: unknown = JSON.parse(events);
    if (Array.isArray(parsed) && parsed.every((event) => typeof event === 'string')) return parsed;
  } catch {
    return events.split(',').filter(Boolean);
  }
  return [];
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * Postgres-backed persistence for webhook registrations, DLQ entries and the
 * delivery log, shared across API instances.
 *
 * Row-level security (#1198): `webhook_registrations` is tenant-isolated.
 * Writes and per-tenant reads run as the owning API key; dispatch, retries
 * and the DLQ span tenants and use `withSystemAccess`.
 */
export class WebhookDeliveryRepository implements WebhookStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async saveRegistration(registration: WebhookRegistration): Promise<void> {
    const secretHash = crypto.createHash('sha256').update(registration.secret).digest('hex');
    // Written as its owner, so RLS's WITH CHECK rejects a registration filed
    // under another tenant (#1198). One with no owner is system data.
    const write = (client: PoolClient) => client.query(
      `INSERT INTO webhook_registrations
         (id, api_key, secret_hash, api_key_id, url, secret, events, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET
         api_key = EXCLUDED.api_key,
         secret_hash = EXCLUDED.secret_hash,
         api_key_id = EXCLUDED.api_key_id,
         url = EXCLUDED.url,
         secret = EXCLUDED.secret,
         events = EXCLUDED.events`,
      [
        registration.id,
        registration.apiKeyId,
        secretHash,
        registration.apiKeyId,
        registration.url,
        registration.secret,
        JSON.stringify(registration.events),
        registration.createdAt,
      ],
    );
    if (registration.apiKeyId) await withTenant(this.pool, registration.apiKeyId, write);
    else await withSystemAccess(this.pool, write);
  }

  async deleteRegistration(id: string): Promise<boolean> {
    // By id: callers check ownership first. One transaction for all three tables.
    return withSystemAccess(this.pool, async (client) => {
      await client.query('DELETE FROM webhook_delivery_log WHERE registration_id = $1', [id]);
      await client.query('DELETE FROM webhook_dlq WHERE registration_id = $1', [id]);
      const result = await client.query('DELETE FROM webhook_registrations WHERE id = $1 RETURNING id', [id]);
      return (result.rowCount ?? 0) > 0;
    });
  }

  async getRegistration(id: string): Promise<WebhookRegistration | undefined> {
    // Looked up by id for delivery and retries, across tenants.
    const { rows } = await withSystemAccess(this.pool, (client) =>
      client.query<RegistrationRow>(
        `SELECT id, api_key_id, url, secret, events, created_at
         FROM webhook_registrations WHERE id = $1`,
        [id],
      ),
    );
    return rows[0] ? this.mapRegistration(rows[0]) : undefined;
  }

  async listRegistrations(): Promise<WebhookRegistration[]> {
    // Event dispatch fans out to every tenant's registrations.
    const { rows } = await withSystemAccess(this.pool, (client) =>
      client.query<RegistrationRow>(
        `SELECT id, api_key_id, url, secret, events, created_at
         FROM webhook_registrations ORDER BY created_at ASC`,
      ),
    );
    return rows.map((row) => this.mapRegistration(row));
  }

  async getRegistrationsByApiKeyId(apiKeyId: string): Promise<WebhookRegistration[]> {
    const { rows } = await withTenant(this.pool, apiKeyId, (client) =>
      client.query<RegistrationRow>(
        `SELECT id, api_key_id, url, secret, events, created_at
         FROM webhook_registrations WHERE api_key_id = $1 ORDER BY created_at ASC`,
        [apiKeyId],
      ),
    );
    return rows.map((row) => this.mapRegistration(row));
  }

  async appendDeliveryAttempt(attempt: DeliveryAttempt): Promise<void> {
    await this.pool.query(
      `INSERT INTO webhook_delivery_log
         (id, registration_id, webhook_url, event, attempt_number, status_code, error, delivered_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        attempt.id,
        attempt.registrationId,
        attempt.webhookUrl,
        attempt.event,
        attempt.attemptNumber,
        attempt.statusCode ?? null,
        attempt.error ?? null,
        attempt.timestamp,
      ],
    );
  }

  async listDeliveryAttempts(): Promise<DeliveryAttempt[]> {
    const { rows } = await this.pool.query<DeliveryAttemptRow>(
      `SELECT id, registration_id, webhook_url, event, status_code, error, delivered_at, attempt_number
       FROM webhook_delivery_log ORDER BY delivered_at ASC`,
    );
    return rows.map((row) => this.mapAttempt(row));
  }

  async pruneDeliveryLog(maxEntries: number): Promise<void> {
    await this.pool.query(
      `DELETE FROM webhook_delivery_log
       WHERE id IN (
         SELECT id FROM webhook_delivery_log
         ORDER BY delivered_at DESC
         OFFSET $1
       )`,
      [Math.max(0, Math.floor(maxEntries))],
    );
  }

  async saveDLQEntry(entry: DLQEntry): Promise<void> {
    await this.pool.query(
      `INSERT INTO webhook_dlq (id, registration_id, event, payload, attempts, failed_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         payload = EXCLUDED.payload,
         attempts = EXCLUDED.attempts,
         failed_at = EXCLUDED.failed_at`,
      [
        entry.id,
        entry.registration.id,
        entry.event,
        JSON.stringify(entry.payload),
        JSON.stringify(entry.attempts),
        entry.failedAt,
      ],
    );
  }

  async listDLQEntries(): Promise<DLQEntry[]> {
    // The DLQ joins registrations of every tenant (operator view).
    const { rows } = await withSystemAccess(this.pool, (client) => client.query<DLQRow>(
      `SELECT d.id, d.registration_id, d.event, d.payload, d.attempts, d.failed_at,
              r.url AS registration_url, r.secret AS registration_secret,
              r.api_key_id AS registration_api_key_id, r.events AS registration_events,
              r.created_at AS registration_created_at
       FROM webhook_dlq d
       JOIN webhook_registrations r ON r.id = d.registration_id
       ORDER BY d.failed_at ASC`,
    ));
    return rows.map((row) => this.mapDLQEntry(row));
  }

  async getDLQEntry(id: string): Promise<DLQEntry | undefined> {
    const { rows } = await withSystemAccess(this.pool, (client) => client.query<DLQRow>(
      `SELECT d.id, d.registration_id, d.event, d.payload, d.attempts, d.failed_at,
              r.url AS registration_url, r.secret AS registration_secret,
              r.api_key_id AS registration_api_key_id, r.events AS registration_events,
              r.created_at AS registration_created_at
       FROM webhook_dlq d
       JOIN webhook_registrations r ON r.id = d.registration_id
       WHERE d.id = $1`,
      [id],
    ));
    return rows[0] ? this.mapDLQEntry(rows[0]) : undefined;
  }

  async deleteDLQEntry(id: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM webhook_dlq WHERE id = $1 RETURNING id', [id]);
    return (result.rowCount ?? 0) > 0;
  }

  private mapRegistration(row: RegistrationRow): WebhookRegistration {
    return {
      id: row.id,
      url: row.url,
      secret: row.secret ?? '',
      apiKeyId: row.api_key_id ?? '',
      events: parseEvents(row.events),
      createdAt: Number(row.created_at),
    };
  }

  private mapAttempt(row: DeliveryAttemptRow): DeliveryAttempt {
    return {
      id: row.id,
      registrationId: row.registration_id,
      webhookUrl: row.webhook_url,
      event: row.event,
      statusCode: row.status_code ?? undefined,
      error: row.error ?? undefined,
      timestamp: Number(row.delivered_at),
      attemptNumber: row.attempt_number,
    };
  }

  private mapDLQEntry(row: DLQRow): DLQEntry {
    const attempts = parseJson(row.attempts);
    return {
      id: row.id,
      registration: {
        id: row.registration_id,
        url: row.registration_url,
        secret: row.registration_secret ?? '',
        apiKeyId: row.registration_api_key_id ?? '',
        events: parseEvents(row.registration_events),
        createdAt: Number(row.registration_created_at),
      },
      payload: parseJson(row.payload),
      event: row.event,
      attempts: Array.isArray(attempts) ? attempts as DeliveryAttempt[] : [],
      failedAt: Number(row.failed_at),
    };
  }
}
