import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { MAINTENANCE_TASKS, MaintenanceHandler } from './maintenance.js';
import { NotificationHandler } from './notifications.js';

function fakes(rows: object[], users: object[] = []) {
  const queries: string[] = [];
  const pool = {
    query: async (sql: string) => {
      queries.push(sql);
      if (sql.includes('escalate_due')) return { rows };
      if (sql.includes('core.users')) return { rows: users };
      return { rows: [] };
    },
  } as unknown as Pool;
  const published: Array<[string, string]> = [];
  const redis = { publish: async (c: string, m: string) => { published.push([c, m]); return 1; } };
  const mails: Array<[string, string]> = [];
  const mailer = { send: async (to: string, subject: string) => { mails.push([to, subject]); } };
  return { pool, redis, mailer, queries, published, mails };
}

describe('Mantenimiento · escalamiento de aprobaciones', () => {
  it('empuja cada aviso al canal del usuario y envía correo solo si la política lo pide', async () => {
    const f = fakes(
      [
        { notification_id: 'n1', user_id: 'u-ana', title: 'Vence pronto: OC-000340', link: '/aprobaciones/r1', email: true },
        { notification_id: 'n2', user_id: 'u-raul', title: 'Aprobación escalada: OC-000341', link: '/aprobaciones/r2', email: false },
      ],
      [{ id: 'u-ana', email: 'ana.castro@ejemplo.pe' }],
    );
    const h = new MaintenanceHandler(f.pool, f.redis as never, f.mailer, () => undefined);
    expect(await h.handle('approvals.escalate')).toBe(2);
    expect(f.queries[0]).toBe('SELECT * FROM approvals.escalate_due()');
    expect(f.published.map(([c]) => c)).toEqual(['notify:user:u-ana', 'notify:user:u-raul']);
    expect(JSON.parse(f.published[0][1])).toMatchObject({ id: 'n1', kind: 'approval.reminder', link: '/aprobaciones/r1' });
    expect(JSON.parse(f.published[1][1]).kind).toBe('approval.pending');
    expect(f.mails).toEqual([['ana.castro@ejemplo.pe', 'Vence pronto: OC-000340']]);
  });

  it('sin nada que escalar no envía nada', async () => {
    const f = fakes([]);
    const h = new MaintenanceHandler(f.pool, f.redis as never, f.mailer, () => undefined);
    expect(await h.handle('approvals.escalate')).toBe(0);
    expect(f.published).toEqual([]);
  });

  it('una tarea desconocida falla en lugar de ignorarse', async () => {
    const f = fakes([]);
    await expect(new MaintenanceHandler(f.pool, f.redis as never, f.mailer, () => undefined).handle('otra')).rejects.toThrow(/desconocida/);
  });
});

describe('Mantenimiento · limpieza y particiones', () => {
  const pool = (rows: object[], seen: string[]) => ({ query: async (sql: string) => { seen.push(sql); return { rows }; } }) as unknown as Pool;

  it('las tareas diarias corren a hora fija de Lima; el escalamiento cada minuto', () => {
    expect(MAINTENANCE_TASKS['maintenance.purge']).toEqual({ pattern: '0 3 * * *', tz: 'America/Lima' });
    expect(MAINTENANCE_TASKS['usage.partitions']).toEqual({ pattern: '10 3 * * *', tz: 'America/Lima' });
    expect(MAINTENANCE_TASKS['approvals.escalate']).toEqual({ every: 60_000 });
    expect(MAINTENANCE_TASKS['inventory.alerts']).toEqual({ pattern: '0 6 * * *', tz: 'America/Lima' });
    expect(MAINTENANCE_TASKS['sales.expire_orders']).toEqual({ every: 600_000 });
  });

  it('el vencimiento de reservas llama a sales.expire_orders y registra los pedidos liberados', async () => {
    const seen: string[] = [];
    const logs: string[] = [];
    const h = new MaintenanceHandler(pool([{ order_id: 'o1', code: 'PED-001270' }], seen), { publish: async () => 1 } as never, { send: async () => undefined },
      (m) => logs.push(m));
    expect(await h.handle('sales.expire_orders')).toBe(1);
    expect(seen).toEqual(['SELECT * FROM sales.expire_orders()']);
    expect(logs).toEqual(['ventas: 1 reserva(s) vencida(s) liberada(s): PED-001270']);
  });

  it('las alertas de inventario llaman a inventory.daily_alerts y empujan cada aviso', async () => {
    const seen: string[] = [];
    const published: Array<[string, string]> = [];
    const h = new MaintenanceHandler(pool([{ notification_id: 'n9', user_id: 'u-pedro', title: 'Inventario: 1 bajo mínimo', link: '/inventario?vista=alertas' }], seen),
      { publish: async (c: string, m: string) => { published.push([c, m]); return 1; } } as never, { send: async () => undefined }, () => undefined);
    expect(await h.handle('inventory.alerts')).toBe(1);
    expect(seen).toEqual(['SELECT * FROM inventory.daily_alerts()']);
    expect(published[0][0]).toBe('notify:user:u-pedro');
    expect(JSON.parse(published[0][1])).toMatchObject({ id: 'n9', kind: 'inventory.alerts', title: 'Inventario: 1 bajo mínimo' });
  });

  it('la limpieza llama a core.purge_expired y suma lo borrado', async () => {
    const seen: string[] = [];
    const logs: string[] = [];
    const h = new MaintenanceHandler(pool([{ what: 'idempotency_keys', removed: 3 }, { what: 'notifications', removed: 2 }, { what: 'sessions', removed: 0 }], seen),
      { publish: async () => 1 } as never, { send: async () => undefined }, (m) => logs.push(m));
    expect(await h.handle('maintenance.purge')).toBe(5);
    expect(seen).toEqual(['SELECT * FROM core.purge_expired()']);
    expect(logs).toEqual(['limpieza: idempotency_keys 3, notifications 2, sessions 0']);
  });

  it('las particiones llaman a audit.maintain_usage_partitions', async () => {
    const seen: string[] = [];
    const logs: string[] = [];
    const h = new MaintenanceHandler(pool([{ change: 'CREATED', part_name: 'usage_events_202703' }], seen),
      { publish: async () => 1 } as never, { send: async () => undefined }, (m) => logs.push(m));
    expect(await h.handle('usage.partitions')).toBe(1);
    expect(seen).toEqual(['SELECT * FROM audit.maintain_usage_partitions()']);
    expect(logs).toEqual(['uso: partición usage_events_202703 creada']);
  });
});

describe('Avisos de aprobaciones', () => {
  const job = (status: string, comment: string | null = null) => ({
    v: 1, type: 'approval.resolved' as const, eventId: 'e1', occurredAt: '2026-12-11T15:00:00Z',
    data: { requestId: 'r1', operation: 'purchasing.order', status: status as never, requestedBy: 'u-jorge', entityType: 'purchase_order', entityId: 'OC-000318', comment },
  });

  it('pedir cambio avisa al solicitante con el motivo y por correo', async () => {
    const inserted: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.startsWith('INSERT')) { inserted.push(params); return { rows: [{ id: 'n1', created_at: new Date() }] }; }
        return { rows: [{ email: 'jorge.salas@ejemplo.pe' }] };
      },
    } as unknown as Pool;
    const mails: string[] = [];
    const h = new NotificationHandler(pool, { publish: async () => 1 } as never, { send: async (_to, subject) => { mails.push(subject); } });
    await h.handle(job('CHANGES_REQUESTED', 'Adjunta la cotización'));
    expect(inserted[0]).toEqual(expect.arrayContaining([
      'approval.changes_requested', 'Piden un cambio en tu solicitud de orden de compra', 'purchase_order OC-000318 · Motivo: Adjunta la cotización',
    ]));
    expect(mails).toEqual(['Piden un cambio en tu solicitud de orden de compra']);
  });

  it('una cancelación no genera aviso', async () => {
    const pool = { query: async () => { throw new Error('no debería consultar'); } } as unknown as Pool;
    const h = new NotificationHandler(pool, { publish: async () => 1 } as never, { send: async () => undefined });
    expect(await h.handle(job('CANCELLED'))).toBe(0);
  });
});
