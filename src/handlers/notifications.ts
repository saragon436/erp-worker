import { APPROVAL_OPERATIONS, notifyChannel, type ApprovalResolvedJob, type NotificationDto, type NotifyUserJob } from '@saragon436/erp-contracts';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { Mailer } from '../mail.js';

const OPERATION_NAMES: Record<string, string> = Object.fromEntries(
  APPROVAL_OPERATIONS.map((o) => [o.key, o.name.toLowerCase()]),
);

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
    // Quien cancela su propia solicitud no necesita aviso; el módulo dueño reacciona al evento.
    if (d.status === 'CANCELLED') return 0;
    const what = OPERATION_NAMES[d.operation] ?? d.operation;
    const text = {
      APPROVED: { kind: 'approval.approved', title: `Aprobaron tu solicitud de ${what}`, priority: 'NORMAL' as const, email: false },
      REJECTED: { kind: 'approval.rejected', title: `Rechazaron tu solicitud de ${what}`, priority: 'HIGH' as const, email: true },
      CHANGES_REQUESTED: { kind: 'approval.changes_requested', title: `Piden un cambio en tu solicitud de ${what}`, priority: 'HIGH' as const, email: true },
    }[d.status];
    return this.create(job.eventId, {
      userIds: [d.requestedBy],
      kind: text.kind,
      title: text.title,
      body: d.comment ? `${d.entityType} ${d.entityId} · Motivo: ${d.comment}` : `${d.entityType} ${d.entityId}`,
      link: `/aprobaciones/${d.requestId}`,
      priority: text.priority,
      email: text.email,
    });
  }

  private async create(eventId: string, d: NotifyUserJob['data']): Promise<number> {
    let created = 0;
    if (d.emailOnly) {
      // El aviso en la aplicación ya lo creó el API en su transacción: aquí solo va el correo.
      const { rows: users } = await this.pool.query(`SELECT email FROM core.users WHERE id = ANY($1::uuid[]) AND status = 'ACTIVE'`, [d.userIds]);
      for (const u of users) await this.mailer.send(u.email, d.title, `${d.body ?? ''}\n\nRevísalo en el sistema.`);
      return users.length;
    }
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
