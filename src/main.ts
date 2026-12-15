import { Queues, type AnyJob, type ApprovalResolvedJob, type NotifyUserJob, type PurchaseOrderEmailJob, type QueueName } from '@saragon436/erp-contracts';
import type { FiscalGateway } from './fiscal/gateway.js';
import { FiscalHandler, type FiscalJob } from './fiscal/handler.js';
import { SimulatedFiscalGateway } from './fiscal/simulator.js';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import pg from 'pg';
import { loadEnv } from './env.js';
import { MAINTENANCE_TASKS, MaintenanceHandler } from './handlers/maintenance.js';
import { NotificationHandler } from './handlers/notifications.js';
import { PurchaseOrderMailHandler } from './handlers/purchase-orders.js';
import { createMailer } from './mail.js';
import { OutboxRelay, type Publisher } from './outbox/relay.js';

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

/** Envío real a SUNAT: requiere el certificado digital y la clave SOL de la empresa (homologación). Nunca en el repo. */
function fiscalGateway(kind: 'simulator' | 'sunat'): FiscalGateway {
  if (kind === 'sunat') {
    throw new Error(
      'FISCAL_GATEWAY=sunat aún no está disponible: el envío real necesita el certificado digital y la clave SOL, que se configuran en la '
      + 'homologación (nunca en el repositorio). Use FISCAL_GATEWAY=simulator.',
    );
  }
  return new SimulatedFiscalGateway();
}

async function main() {
  const env = loadEnv();
  const gateway = fiscalGateway(env.FISCAL_GATEWAY);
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
  const fiscalQueue = queues.get(Queues.Fiscal)!;
  const fiscal = new FiscalHandler(pool, gateway, {
    async add(job, delayMs) {
      await fiscalQueue.add(job.type, job, {
        jobId: job.eventId, delay: delayMs, attempts: 8, backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: { age: 7 * 24 * 3600 }, removeOnFail: false,
      });
    },
  }, (job) => notifications.handle(job), { timeoutMs: env.FISCAL_TIMEOUT_MS, log });
  // Barrido de la cola fiscal: recupera lo que se perdió entre el commit y la cola.
  await fiscalQueue.upsertJobScheduler('cpe.sweep', { every: 60_000 }, {
    name: 'cpe.sweep', opts: { removeOnComplete: { count: 100 }, removeOnFail: { count: 500 } },
  });
  const maintenance = new MaintenanceHandler(pool, redis, mailer, log);
  const purchaseOrders = new PurchaseOrderMailHandler(pool, mailer, log);
  // Un programador por tarea: con varias réplicas del worker, BullMQ crea un solo trabajo por intervalo.
  for (const [task, repeat] of Object.entries(MAINTENANCE_TASKS)) {
    await queues.get(Queues.Maintenance)!.upsertJobScheduler(task, repeat, {
      name: task, opts: { removeOnComplete: { count: 100 }, removeOnFail: { count: 500 } },
    });
  }
  const workers = [
    new Worker(Queues.Maintenance, async (job) => maintenance.handle(job.name), { connection, concurrency: 1 }),
    new Worker<AnyJob>(
      Queues.Notifications,
      async (job) => notifications.handle(job.data as NotifyUserJob | ApprovalResolvedJob),
      { connection, concurrency: 10 },
    ),
    // Correo a terceros (proveedores): pocos a la vez para no saturar el SMTP.
    new Worker<AnyJob>(
      Queues.Messaging,
      async (job) => {
        const data = job.data;
        if (data.type === 'purchase-order.email') return purchaseOrders.handle(data as PurchaseOrderEmailJob);
        throw new Error(`Trabajo no soportado en ${Queues.Messaging}: ${data.type}`);
      },
      { connection, concurrency: 2 },
    ),
    // Comprobantes: envío, consulta de estado y barrido. Pocos a la vez, como pide SUNAT.
    new Worker(
      Queues.Fiscal,
      async (job) => (job.name === 'cpe.sweep' ? fiscal.sweep() : fiscal.handle(job.data as FiscalJob)),
      { connection, concurrency: 4 },
    ),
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
