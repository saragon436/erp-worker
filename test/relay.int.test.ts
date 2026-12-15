import type { AnyJob, QueueName } from '@saragon436/erp-contracts';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NotificationHandler } from '../src/handlers/notifications.js';
import { OutboxRelay, type Publisher } from '../src/outbox/relay.js';

/**
 * Usa una base con el esquema de erp-api ya migrado (en CI: la imagen de erp-api corre las migraciones).
 * TEST_DATABASE_URL=postgres://erp:erp@localhost:5432/erp_test
 */
const url = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';

describe('Outbox → cola → aviso (integración)', () => {
  const pool = new pg.Pool({ connectionString: url });
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  const published: Array<{ queue: QueueName; job: AnyJob }> = [];
  const mails: string[] = [];
  let userId: string;

  beforeAll(async () => {
    await pool.query(`DELETE FROM notify.notifications WHERE kind LIKE 'prueba.%' OR source_event IS NOT NULL`);
    // Repetible: borra lo que dejó una corrida anterior de esta misma prueba.
    await pool.query(`DELETE FROM messaging.outbox WHERE aggregate_id IN ('r1','x')`);
    await pool.query(`UPDATE messaging.outbox SET published_at = now() WHERE published_at IS NULL`);
    const { rows } = await pool.query(
      `INSERT INTO core.users (email, full_name, password_hash) VALUES ('worker.prueba@ejemplo.pe', 'Prueba Worker', 'x')
       ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id`,
    );
    userId = rows[0].id;
  });

  afterAll(async () => {
    await pool.end();
    await redis.quit();
  });

  it('publica los eventos pendientes una sola vez y los marca publicados', async () => {
    await pool.query(
      `INSERT INTO messaging.outbox (event_type, aggregate_type, aggregate_id, payload) VALUES
       ('approval.resolved', 'approval_request', 'r1', $1),
       ('evento.desconocido', 'x', 'x', '{}')`,
      [JSON.stringify({ requestId: 'r1', operation: 'sales.discount', status: 'REJECTED', requestedBy: userId, entityType: 'quote', entityId: 'COT-1' })],
    );
    const publisher: Publisher = { publish: async (queue, job) => void published.push({ queue, job }) };
    const relay = new OutboxRelay(pool, publisher, { pollMs: 100, batch: 50 });

    await relay.tick();
    await relay.tick(); // un segundo ciclo no vuelve a publicar

    expect(published).toHaveLength(1);
    expect(published[0].queue).toBe('notifications');
    const { rows } = await pool.query(`SELECT event_type, published_at, last_error FROM messaging.outbox WHERE aggregate_id IN ('r1','x') ORDER BY event_type`);
    expect(rows.find((r) => r.event_type === 'approval.resolved').published_at).not.toBeNull();
    // El evento desconocido no se publica y queda con el error visible.
    expect(rows.find((r) => r.event_type === 'evento.desconocido')).toMatchObject({ published_at: null, last_error: expect.stringMatching(/no soportado/) });
  });

  it('el aviso se crea una sola vez aunque el trabajo se procese dos veces, y llega por Redis', async () => {
    const sub = redis.duplicate();
    const received: string[] = [];
    await sub.subscribe(`notify:user:${userId}`);
    sub.on('message', (_c, m) => received.push(m));

    const handler = new NotificationHandler(pool, redis, { send: async (to, subject) => void mails.push(`${to}|${subject}`) });
    const job = published[0].job as Parameters<NotificationHandler['handle']>[0];
    expect(await handler.handle(job)).toBe(1);
    expect(await handler.handle(job)).toBe(0); // reintento: no duplica

    const { rows } = await pool.query(`SELECT title FROM notify.notifications WHERE user_id = $1`, [userId]);
    expect(rows).toEqual([{ title: 'Rechazaron tu solicitud de descuento en venta' }]);
    expect(mails).toEqual(['worker.prueba@ejemplo.pe|Rechazaron tu solicitud de descuento en venta']);
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toHaveLength(1);
    await sub.quit();
  });
});
