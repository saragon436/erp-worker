import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Mailer } from '../mail.js';
import { PurchaseOrderMailHandler } from './purchase-orders.js';

const ORDER = {
  number: 'OC-000001', currency: 'PEN', rate: '1.0000', promised_on: '2026-12-17', notes: null, status: 'APPROVED', subtotal: '6780.00', igv: '1220.40',
  total: '8000.40', igv_percent: '18.0000', approved_at: new Date('2026-12-14T15:00:00Z'), email_to: 'ventas@alimentosdelsur.ejemplo.pe', email_event_id: null,
  s_name: 'Distribuidora Alimentos del Sur S.A.C.', s_ruc: '20554433221', s_address: null, contact_name: null, payment_terms_days: 30,
  w_name: 'Principal', w_address: null, c_name: 'Comercial Andina S.A.C. (ejemplo)', c_ruc: '20000000001', c_address: null, by: 'Jorge Salas',
};
const LINES = [{ sku: 'ACE-1L', name: 'Aceite vegetal 1 L', presentation: 'Caja x12', quantity: '30.0000', unit_price: '66.0000', subtotal: '1980.00' }];

function fakePool(order: Record<string, unknown> | undefined) {
  const updates: unknown[][] = [];
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM purchasing.orders o')) return { rows: order ? [order] : [] };
      if (sql.includes('FROM purchasing.order_lines')) return { rows: LINES };
      if (sql.startsWith('UPDATE purchasing.orders')) {
        updates.push(params);
        return { rows: [] };
      }
      throw new Error(`consulta inesperada: ${sql}`);
    }),
  };
  return { pool: pool as unknown as Pool, updates };
}

const job = (eventId = 'evt-1') => ({ v: 1, type: 'purchase-order.email' as const, eventId, occurredAt: '2026-12-14T15:00:00Z', data: { orderId: 'o-1' } });

describe('Correo de la orden de compra al proveedor', () => {
  it('envía el PDF adjunto y marca el envío con el evento', async () => {
    const { pool, updates } = fakePool(ORDER);
    const send = vi.fn<Mailer['send']>(async () => undefined);
    const r = await new PurchaseOrderMailHandler(pool, { send }).handle(job());
    expect(r).toBe('sent');
    const [to, subject, text, attachments] = send.mock.calls[0];
    expect(to).toBe('ventas@alimentosdelsur.ejemplo.pe');
    expect(subject).toBe('Orden de compra OC-000001 · Comercial Andina S.A.C. (ejemplo)');
    expect(text).toContain('Total: S/ 8,000.40 con IGV · 1 producto.');
    expect(text).toContain('el 17/12/2026');
    expect(attachments).toEqual([expect.objectContaining({ filename: 'OC-000001.pdf', contentType: 'application/pdf' })]);
    expect(Buffer.from(attachments![0].content.slice(0, 5)).toString()).toBe('%PDF-');
    expect(updates).toEqual([['o-1', 'evt-1']]);
  });

  it('un reintento del mismo evento no vuelve a enviar; sin correo del proveedor no se envía', async () => {
    const send = vi.fn<Mailer['send']>(async () => undefined);
    expect(await new PurchaseOrderMailHandler(fakePool({ ...ORDER, email_event_id: 'evt-1' }).pool, { send }).handle(job('evt-1'))).toBe('skipped');
    expect(await new PurchaseOrderMailHandler(fakePool({ ...ORDER, email_to: null }).pool, { send }).handle(job('evt-2'))).toBe('skipped');
    expect(await new PurchaseOrderMailHandler(fakePool(undefined).pool, { send }).handle(job('evt-3'))).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
    // Un reenvío pedido desde la orden es otro evento: sí se envía.
    expect(await new PurchaseOrderMailHandler(fakePool({ ...ORDER, email_event_id: 'evt-1' }).pool, { send }).handle(job('evt-4'))).toBe('sent');
  });
});
