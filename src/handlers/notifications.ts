import { notifyChannel, type ApprovalResolvedJob, type NotificationDto, type NotifyUserJob } from '@tuempresa/erp-contracts';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { Mailer } from '../mail.js';

const OPERATION_NAMES: Record<string, string> = {
  'sales.discount': 'descuento',
  'prices.change': 'cambio de precio',
  'credit.override': 'venta sobre la línea de crédito',
};

function toDto(r: any): NotificationDto {
  return {
    id: r.id, kind: r.kind, title: r.title, body: r.body, link: r.link, priority: r.priority,
    createdAt: new Date(r.created_at).toISOString(), readAt: null, resolvedAt: null,
  };
}

/**
 * Crea avisos de forma idempotente: (usuario, evento de origen) es único, así un reintento
 * del trabajo no duplica el aviso ni el correo.
 */
export class NotificationHandler {
  constructor(private readonly pool: Pool, private readonly redis: Redis, private readonly mailer: Mailer) {}

  async handle(job: NotifyUserJob | ApprovalResolvedJob): Promise<number> {
    if (job.type === 'approval.resolved') return this.approvalResolved(job);
    return this.create(job.eventId, job.data);
  }

  private async approvalResolved(job: ApprovalResolvedJob): Promise<number> {
    const d = job.data;
    const what = OPERATION_NAMES[d.operation] ?? d.operation;
    const ok = d.status === 'APPROVED';
    return this.create(job.eventId, {
      userIds: [d.requestedBy],
      kind: `approval.${ok ? 'approved' : 'rejected'}`,
      title: ok ? `Aprobaron tu solicitud de ${what}` : `Rechazaron tu solicitud de ${what}`,
      body: `${d.entityType} ${d.entityId}`,
      link: `/aprobaciones/${d.requestId}`,
      priority: ok ? 'NORMAL' : 'HIGH',
      email: !ok,
    });
  }

  private async create(eventId: string, d: NotifyUserJob['data']): Promise<number> {
    let created = 0;
    for (const userId of d.userIds) {
      const { rows } = await this.pool.query(
        `INSERT INTO notify.notifications (user_id, kind, title, body, link, priority, source_event)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (user_id, source_event) DO NOTHING RETURNING *`,
        [userId, d.kind, d.title, d.body ?? null, d.link ?? null, d.priority, eventId],
      );
      if (!rows[0]) continue; // ya existía: reintento
      created++;
      await this.redis.publish(notifyChannel(userId), JSON.stringify(toDto(rows[0]))).catch(() => undefined);
      if (d.email) {
        const { rows: u } = await this.pool.query(`SELECT email FROM core.users WHERE id = $1 AND status = 'ACTIVE'`, [userId]);
        // El correo avisa y lleva al sistema; nunca permite aprobar ni rechazar desde el correo.
        if (u[0]) await this.mailer.send(u[0].email, d.title, `${d.body ?? ''}\n\nRevísalo en el sistema.`);
      }
    }
    return created;
  }
}
