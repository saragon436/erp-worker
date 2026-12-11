import { notifyChannel, type NotificationDto } from '@tuempresa/erp-contracts';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { Mailer } from '../mail.js';

/** Tareas periódicas. Cada una es una función SQL creada por una migración de erp-api: la regla vive en la base. */
export const MAINTENANCE_TASKS = {
  /** Recordatorios, escalamiento por plazo y reasignación de aprobaciones (RN-APR-005 y 007). */
  'approvals.escalate': { everyMs: 60_000 },
} as const;
export type MaintenanceTask = keyof typeof MAINTENANCE_TASKS;

interface EscalationRow {
  notification_id: string;
  user_id: string;
  title: string;
  link: string;
  email: boolean;
}

export class MaintenanceHandler {
  constructor(
    private readonly pool: Pool,
    private readonly redis: Pick<Redis, 'publish'>,
    private readonly mailer: Mailer,
    private readonly log: (m: string) => void,
  ) {}

  async handle(task: string): Promise<number> {
    if (task === 'approvals.escalate') return this.escalate();
    throw new Error(`Tarea de mantenimiento desconocida: ${task}`);
  }

  /**
   * La función crea los avisos en la misma transacción en que escala; aquí solo se empujan en tiempo real
   * y se envían los correos. Si Valkey falla, el aviso no se pierde: el usuario lo ve al reconectar.
   */
  private async escalate(): Promise<number> {
    const { rows } = await this.pool.query<EscalationRow>(`SELECT * FROM approvals.escalate_due()`);
    for (const r of rows) {
      const dto: NotificationDto = {
        id: r.notification_id, kind: r.title.startsWith('Vence pronto') ? 'approval.reminder' : 'approval.pending',
        title: r.title, body: null, link: r.link, priority: 'HIGH', createdAt: new Date().toISOString(), readAt: null, resolvedAt: null,
      };
      await this.redis.publish(notifyChannel(r.user_id), JSON.stringify(dto)).catch(() => undefined);
    }
    const mailTo = [...new Set(rows.filter((r) => r.email).map((r) => r.user_id))];
    if (mailTo.length) {
      const { rows: users } = await this.pool.query<{ id: string; email: string }>(
        `SELECT id, email FROM core.users WHERE id = ANY($1::uuid[]) AND status = 'ACTIVE'`, [mailTo]);
      for (const r of rows.filter((x) => x.email)) {
        const u = users.find((x) => x.id === r.user_id);
        // El correo lleva al sistema; nunca permite aprobar ni rechazar desde el correo.
        if (u) await this.mailer.send(u.email, r.title, `Revísalo en el sistema: ${r.link}`).catch((e) => this.log(`correo fallido: ${e.message}`));
      }
    }
    if (rows.length) this.log(`aprobaciones: ${rows.length} aviso(s) de recordatorio o escalamiento`);
    return rows.length;
  }
}
