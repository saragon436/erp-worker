import { Queues, type AnyJob, type ApprovalResolvedJob, type NotifyUserJob, type QueueName } from '@tuempresa/erp-contracts';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import pg from 'pg';
import { loadEnv } from './env.js';
import { NotificationHandler } from './handlers/notifications.js';
import { createMailer } from './mail.js';
import { OutboxRelay, type Publisher } from './outbox/relay.js';

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

async function main() {
  const env = loadEnv();
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10, application_name: 'erp-worker' });
  // BullMQ exige maxRetriesPerRequest = null en las conexiones de los workers.
  const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const redis = new Redis(env.REDIS_URL);
  const mailer = createMailer(env.SMTP_URL, env.MAIL_FROM, log);

  const queues = new Map<QueueName, Queue>(
    Object.values(Queues).map((name) => [name, new Queue(name, { connection })]),
  );
  const publisher: Publisher = {
    async publish(queue, job) {
      await queues.get(queue)!.add(job.type, job, {
        jobId: job.eventId,
        attempts: 8,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: { age: 7 * 24 * 3600 },
        removeOnFail: false,
      });
    },
  };

  const notifications = new NotificationHandler(pool, redis, mailer);
  const workers = [
    new Worker<AnyJob>(
      Queues.Notifications,
      async (job) => notifications.handle(job.data as NotifyUserJob | ApprovalResolvedJob),
      { connection, concurrency: 10 },
    ),
    // La cola fiscal se activa en la Fase 2 junto con las tablas de comprobantes;
    // la política (src/fiscal/policy.ts) y el simulador ya están probados.
  ];
  for (const w of workers) {
    w.on('failed', (job, err) => log(`trabajo fallido ${w.name}/${job?.id} intento ${job?.attemptsMade}: ${err.message}`));
  }

  const relay = new OutboxRelay(pool, publisher, { pollMs: env.OUTBOX_POLL_MS, batch: env.OUTBOX_BATCH, log });
  relay.start();
  log(`erp-worker iniciado (${env.NODE_ENV}, SUNAT: ${env.FISCAL_GATEWAY})`);

  const shutdown = async (signal: string) => {
    log(`${signal}: cerrando ordenadamente`);
    await relay.stop();
    await Promise.all(workers.map((w) => w.close()));
    await Promise.all([...queues.values()].map((q) => q.close()));
    await redis.quit().catch(() => undefined);
    await connection.quit().catch(() => undefined);
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
