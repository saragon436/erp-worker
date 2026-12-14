import { notifyChannel, type NotificationDto } from '@saragon436/erp-contracts';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { Mailer } from '../mail.js';

/** Cada cuánto corre una tarea: un intervalo, o una hora fija en hora de Lima (cron). */
export type MaintenanceRepeat = { every: number } | { pattern: string; tz: string };

/** Tareas periódicas. Cada una es una función SQL creada por una migración de erp-api: la regla vive en la base. */
export const MAINTENANCE_TASKS = {
  /** Recordatorios, escalamiento por plazo y reasignación de aprobaciones (RN-APR-005 y 007). */
  'approvals.escalate': { every: 60_000 },
  /** Claves de idempotencia vencidas, avisos resueltos de más de 90 días (configurable) y sesiones viejas. */
  'maintenance.purge': { pattern: '0 3 * * *', tz: 'America/Lima' },
  /** Particiones mensuales del registro de uso: crea las que vienen y borra las que pasan la retención (13 meses). */
  'usage.partitions': { pattern: '10 3 * * *', tz: 'America/Lima' },
  /** Alertas de inventario (stock bajo mínimo, lotes por vencer y vencidos): un aviso por usuario al empezar el día. */
  'inventory.alerts': { pattern: '0 6 * * *', tz: 'America/Lima' },
  /** Libera las reservas de pedidos vencidas sin despacho (stock y promoción), en el orden global de bloqueos. */
  'sales.expire_orders': { every: 600_000 },
} as const satisfies Record<string, MaintenanceRepeat>;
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
    if (task === 'maintenance.purge') return this.purge();
    if (task === 'usage.partitions') return this.partitions();
    if (task === 'inventory.alerts') return this.inventoryAlerts();
    if (task === 'sales.expire_orders') return this.expireOrders();
    throw new Error(`Tarea de mantenimiento desconocida: ${task}`);
  }

  /** Devuelve cuántas filas borró en total; el detalle queda en la auditoría (maintenance.purged). */
  private async purge(): Promise<number> {
    const { rows } = await this.pool.query<{ what: string; removed: number }>(`SELECT * FROM core.purge_expired()`);
    const total = rows.reduce((a, r) => a + r.removed, 0);
    if (total) this.log(`limpieza: ${rows.map((r) => `${r.what} ${r.removed}`).join(', ')}`);
    return total;
  }

  private async partitions(): Promise<number> {
    const { rows } = await this.pool.query<{ change: string; part_name: string }>(`SELECT * FROM audit.maintain_usage_partitions()`);
    for (const r of rows) this.log(`uso: partición ${r.part_name} ${r.change === 'CREATED' ? 'creada' : 'borrada por retención'}`);
    return rows.length;
  }

  /** La regla vive en sales.expire_orders() (migración de erp-api): aquí solo se llama y se registra cuántos venció. */
  private async expireOrders(): Promise<number> {
    const { rows } = await this.pool.query<{ order_id: string; code: string }>(`SELECT * FROM sales.expire_orders()`);
    if (rows.length) this.log(`ventas: ${rows.length} reserva(s) vencida(s) liberada(s): ${rows.map((r) => r.code).join(', ')}`);
    return rows.length;
  }

  /**
   * La función crea un aviso por usuario con existencias a la vista (una sola vez al día); aquí se empujan en
   * tiempo real. Sin correo: es un resumen diario, no una acción pendiente.
   */
  private async inventoryAlerts(): Promise<number> {
    const { rows } = await this.pool.query<{ notification_id: string; user_id: string; title: string; link: string }>(
      `SELECT * FROM inventory.daily_alerts()`);
    for (const r of rows) {
      const dto: NotificationDto = {
        id: r.notification_id, kind: 'inventory.alerts', title: r.title, body: null, link: r.link, priority: 'NORMAL',
        createdAt: new Date().toISOString(), readAt: null, resolvedAt: null,
      };
      await this.redis.publish(notifyChannel(r.user_id), JSON.stringify(dto)).catch(() => undefined);
    }
    if (rows.length) this.log(`inventario: ${rows.length} aviso(s) de alertas`);
    return rows.length;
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
