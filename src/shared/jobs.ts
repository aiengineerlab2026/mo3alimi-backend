import { PgBoss } from 'pg-boss';

export type JobHandler = (data: { id: string }) => Promise<void>;

/** Background execution. Production/dev: pg-boss on the same Postgres. Tests inject `inlineJobs`. */
export interface JobQueue {
  register(name: string, handler: JobHandler): Promise<void>;
  send(name: string, data: { id: string }): Promise<void>;
  stop(): Promise<void>;
}

/** Local and hosted backends must not share a queue: a worker without this model's keys would fail jobs the other enqueued. */
export function jobsSchema(nodeEnv: string) {
  return nodeEnv === 'development' ? 'pgboss_dev' : 'pgboss';
}

export function pgBossJobs(connectionString: string, log: { error: (o: object, m: string) => void }, schema = 'pgboss'): JobQueue {
  const boss = new PgBoss({ connectionString, schema, max: 3 }); // see the pool note in db/client.ts
  boss.on('error', (err) => {
    log.error({ err }, 'pg-boss error');
  });
  let started: Promise<unknown> | null = null;
  // A failed start is not cached: the next send or register tries again instead of failing until a restart.
  const start = () =>
    (started ??= boss.start().catch((e: unknown) => {
      started = null;
      throw e;
    }));

  return {
    async register(name, handler) {
      await start();
      await boss.createQueue(name, { retryLimit: 1, retryDelay: 10, retryBackoff: true, expireInSeconds: 600 });
      await boss.work<{ id: string }>(name, async (batch) => {
        for (const job of batch) await handler(job.data);
      });
    },
    async send(name, data) {
      await start();
      // singletonKey: the same app job is never queued twice.
      await boss.send(name, data, { singletonKey: data.id });
    },
    async stop() {
      if (started) await boss.stop({ graceful: true, timeout: 10_000 });
    },
  };
}

/** Runs jobs in-process right after the request. Test-only: no persistence, no retries. */
export function inlineJobs(): JobQueue & { idle(): Promise<void> } {
  const handlers = new Map<string, JobHandler>();
  const pending = new Set<Promise<void>>();
  return {
    register: async (name, handler) => {
      handlers.set(name, handler);
    },
    send: async (name, data) => {
      const h = handlers.get(name);
      if (!h) throw new Error(`No handler for ${name}`);
      const p = Promise.resolve()
        .then(() => h(data))
        .finally(() => pending.delete(p));
      pending.add(p);
    },
    stop: async () => {},
    async idle() {
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
}
