import { CURRENT_JOB_VERSION, EventRouting, type AnyJob, type QueueName } from '@saragon436/erp-contracts';
import type { Pool } from 'pg';

export interface Publisher {
  /** Debe ser idempotente por jobId: publicar dos veces el mismo evento no crea dos trabajos. */
  publish(queue: QueueName, job: AnyJob): Promise<void>;
}

/** Reintentos del relay cuando la cola no responde: 2 s, 4 s, 8 s… hasta 5 min. */
export function retryDelayMs(attempts: number): number {
  return Math.min(2_000 * 2 ** Math.max(0, attempts), 300_000);
}

/** El worker acepta la versión actual del contrato y la anterior (transición expand/contract). */
export function isSupportedVersion(v: number): boolean {
  return v === CURRENT_JOB_VERSION || v === CURRENT_JOB_VERSION - 1;
}

/**
 * Lee el outbox con FOR UPDATE SKIP LOCKED (varias réplicas del worker no se pisan),
 * publica cada evento en su cola y lo marca publicado en la misma transacción.
 * Si la publicación falla, el evento queda pendiente con reintento diferido.
 * Garantía: al menos una vez; el jobId = id del evento evita duplicados en la cola.
 */
export class OutboxRelay {
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  constructor(
    private readonly pool: Pool,
    private readonly publisher: Publisher,
    private readonly opts: { pollMs: number; batch: number; log?: (msg: string) => void },
  ) {}

  start() {
    const loop = async () => {
      if (this.stopped) return;
      const n = await this.tick().catch((e) => {
        this.opts.log?.(`outbox: error ${e instanceof Error ? e.message : e}`);
        return 0;
      });
      // Si el lote vino lleno, sigue de inmediato; si no, espera el intervalo.
      this.timer = setTimeout(loop, n >= this.opts.batch ? 0 : this.opts.pollMs);
    };
    void loop();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    while (this.running) await new Promise((r) => setTimeout(r, 50));
  }

  /** Procesa un lote. Devuelve cuántos eventos leyó. */
  async tick(): Promise<number> {
    this.running = true;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT id, event_type, version, payload, occurred_at, attempts
         FROM messaging.outbox
         WHERE published_at IS NULL AND available_at <= now()
         ORDER BY occurred_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [this.opts.batch],
      );
      for (const r of rows) {
        const queue = EventRouting[r.event_type as AnyJob['type']];
        if (!queue || !isSupportedVersion(r.version)) {
          // No se reintenta: es un error de contrato que requiere intervención (queda visible en last_error).
          await client.query(
            `UPDATE messaging.outbox SET attempts = attempts + 1, last_error = $2, available_at = now() + interval '1 day' WHERE id = $1`,
            [r.id, `Evento no soportado: ${r.event_type} v${r.version}`],
          );
          this.opts.log?.(`outbox: evento no soportado ${r.event_type} v${r.version} (${r.id})`);
          continue;
        }
        const job = { v: r.version, type: r.event_type, eventId: r.id, occurredAt: new Date(r.occurred_at).toISOString(), data: r.payload } as AnyJob;
        try {
          await this.publisher.publish(queue, job);
          await client.query(`UPDATE messaging.outbox SET published_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1`, [r.id]);
        } catch (e) {
          await client.query(
            `UPDATE messaging.outbox SET attempts = attempts + 1, last_error = $2, available_at = now() + make_interval(secs => $3::float8) WHERE id = $1`,
            [r.id, String(e instanceof Error ? e.message : e).slice(0, 500), retryDelayMs(r.attempts) / 1000],
          );
        }
      }
      await client.query('COMMIT');
      return rows.length;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
      this.running = false;
    }
  }
}
