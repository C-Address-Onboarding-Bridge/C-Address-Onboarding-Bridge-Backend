/**
 * Testcontainers harness (#1199): real Postgres and Redis for the repository
 * and queue tests, started once per run and removed afterwards.
 *
 *   npm run test:containers -w api
 *
 * Needs Docker (or any Docker-compatible runtime testcontainers supports).
 * Already have a server? Set TEST_DATABASE_URL and/or TEST_REDIS_URL and that
 * container is not started: the same tests then run against yours.
 *
 * Containers are stopped in teardown. If the run is killed before that,
 * testcontainers' reaper (Ryuk) removes them when this process's connection
 * to it drops, so nothing is left behind either way.
 */
import type { StartedTestContainer } from 'testcontainers';

const POSTGRES_IMAGE = process.env.TEST_POSTGRES_IMAGE || 'postgres:16-alpine';
const REDIS_IMAGE = process.env.TEST_REDIS_IMAGE || 'redis:7-alpine';

const started: StartedTestContainer[] = [];

export async function setup(): Promise<void> {
  const tasks: Promise<void>[] = [];

  if (!process.env.TEST_DATABASE_URL) {
    tasks.push(
      (async () => {
        const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
        const pg = await new PostgreSqlContainer(POSTGRES_IMAGE)
          .withDatabase('bridge_test')
          .withUsername('bridge')
          .withPassword('bridge')
          // fsync off: these databases are thrown away, and it halves DDL time.
          .withCommand(['postgres', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off'])
          .start();
        started.push(pg);
        process.env.TEST_DATABASE_URL = pg.getConnectionUri();
      })(),
    );
  }

  if (!process.env.TEST_REDIS_URL) {
    tasks.push(
      (async () => {
        const { RedisContainer } = await import('@testcontainers/redis');
        const redis = await new RedisContainer(REDIS_IMAGE).start();
        started.push(redis);
        process.env.TEST_REDIS_URL = redis.getConnectionUrl();
      })(),
    );
  }

  // Start both at once; if either fails, stop whichever came up.
  const results = await Promise.allSettled(tasks);
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) {
    await teardown();
    throw failure.reason;
  }
}

export async function teardown(): Promise<void> {
  await Promise.allSettled(started.splice(0).map((c) => c.stop({ remove: true, removeVolumes: true })));
}
