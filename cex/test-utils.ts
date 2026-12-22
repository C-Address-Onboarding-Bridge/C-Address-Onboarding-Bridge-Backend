import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const moduleDir = dirname(fileURLToPath(import.meta.url));

/** Shape of the recorded fixtures under `fixtures/<exchange>/*.json`. */
interface RecordedFixture {
  http: { status: number; url_suffix: string };
  body: unknown;
}

export function loadFixture(exchange: string, name: string): RecordedFixture {
  return JSON.parse(
    readFileSync(join(moduleDir, 'fixtures', exchange, `${name}.json`), 'utf8'),
  ) as RecordedFixture;
}

/**
 * Replays recorded exchange fixtures through a stubbed `global.fetch`.
 * Each entry matches on the recorded URL suffix; unmatched requests fail the
 * test so new endpoints must be recorded rather than silently passing.
 */
export function stubFetchWithFixtures(
  fixtures: Array<{ exchange: string; name: string }>,
): { requests: Array<{ url: string; init: RequestInit }> } {
  const recorded = fixtures.map(({ exchange, name }) => loadFixture(exchange, name));
  const requests: Array<{ url: string; init: RequestInit }> = [];

  const fetchStub = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const target = String(url);
    requests.push({ url: target, init: init ?? {} });
    const match = recorded.find((entry) => target.includes(entry.http.url_suffix));
    if (!match) {
      throw new Error(`no recorded fixture for request to ${target}`);
    }
    return new Response(JSON.stringify(match.body), {
      status: match.http.status,
      headers: { 'content-type': 'application/json' },
    });
  };

  (globalThis as { fetch: unknown }).fetch = fetchStub;
  return { requests };
}
