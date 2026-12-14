import type { PurchaseOrderEmailJob } from '@saragon436/erp-contracts';
import type { Pool } from 'pg';
import type { Mailer } from '../mail.js';
import { amountText, buildPurchaseOrderPdf, dmy, type PurchaseOrderPdfData } from '../pdf/purchase-order-pdf.js';

const limaDate = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

/**
 * Envía al proveedor la orden de compra aprobada con su PDF (pdf-lib). Idempotente: si este mismo evento ya
 * marcó el envío, no se manda de nuevo. Un reenvío pedido desde la orden es otro evento y sí se envía.
 */
export class PurchaseOrderMailHandler {
  constructor(private readonly pool: Pool, private readonly mailer: Mailer, private readonly log: (m: string) => void = () => undefined) {}

  async load(orderId: string): Promise<{ data: PurchaseOrderPdfData; emailTo: string | null; sentBy: string | null } | null> {
    const { rows: [o] } = await this.pool.query(
      `SELECT o.number, o.currency, o.exchange_rate::text AS rate, to_char(o.promised_on, 'YYYY-MM-DD') AS promised_on, o.notes, o.status,
              o.subtotal::text AS subtotal, o.igv::text AS igv, o.total::text AS total, o.igv_percent::text AS igv_percent, o.approved_at, o.email_to,
              o.email_event_id, s.legal_name AS s_name, s.ruc AS s_ruc, s.address AS s_address, s.contact_name, s.payment_terms_days,
              w.name AS w_name, b.address AS w_address, c.legal_name AS c_name, c.ruc AS c_ruc, c.fiscal_address AS c_address, u.full_name AS by
         FROM purchasing.orders o JOIN purchasing.suppliers s ON s.id = o.supplier_id JOIN core.warehouses w ON w.id = o.warehouse_id
         LEFT JOIN core.branches b ON b.id = w.branch_id JOIN core.companies c ON c.id = w.company_id JOIN core.users u ON u.id = o.created_by
        WHERE o.id = $1`, [orderId]);
    if (!o) return null;
    const { rows: lines } = await this.pool.query(
      `SELECT p.sku, p.name, x.name AS presentation, ol.quantity::text AS quantity, ol.unit_price::text AS unit_price, ol.subtotal::text AS subtotal
         FROM purchasing.order_lines ol JOIN catalog.products p ON p.id = ol.product_id JOIN catalog.presentations x ON x.id = ol.presentation_id
        WHERE ol.order_id = $1 ORDER BY ol.line_no`, [orderId]);
    return {
      emailTo: o.email_to,
      sentBy: o.email_event_id,
      data: {
        number: o.number, issuedOn: limaDate(new Date(o.approved_at ?? Date.now())),
        company: { legalName: o.c_name, ruc: o.c_ruc, address: o.c_address },
        supplier: { legalName: o.s_name, ruc: o.s_ruc, address: o.s_address, contactName: o.contact_name, paymentTermsDays: o.payment_terms_days },
        warehouse: { name: o.w_name, address: o.w_address }, promisedOn: o.promised_on, currency: o.currency, exchangeRate: o.rate,
        igvPercent: o.igv_percent, notes: o.notes, createdBy: o.by,
        lines: lines.map((l) => ({ sku: l.sku, name: l.name, presentation: l.presentation, quantity: l.quantity, unitPrice: l.unit_price, subtotal: l.subtotal })),
        subtotal: o.subtotal, igv: o.igv ?? '0.00', total: o.total ?? o.subtotal,
      },
    };
  }

  async handle(job: PurchaseOrderEmailJob): Promise<'sent' | 'skipped'> {
    const order = await this.load(job.data.orderId);
    if (!order) {
      this.log(`orden ${job.data.orderId} no encontrada: no se envía`);
      return 'skipped';
    }
    if (!order.emailTo) {
      this.log(`orden ${order.data.number}: el proveedor no tiene correo`);
      return 'skipped';
    }
    if (order.sentBy === job.eventId) return 'skipped'; // reintento de un envío ya hecho
    const pdf = await buildPurchaseOrderPdf(order.data);
    const d = order.data;
    const symbol = d.currency === 'USD' ? 'US$' : 'S/';
    const body = [
      `Estimados ${d.supplier.legalName}:`,
      '',
      `Adjuntamos la orden de compra ${d.number} de ${d.company.legalName} (RUC ${d.company.ruc}).`,
      `Total: ${symbol} ${amountText(d.total)} con IGV · ${d.lines.length} producto${d.lines.length === 1 ? '' : 's'}.`,
      `Entrega en el almacén ${d.warehouse.name}${d.promisedOn ? ` el ${dmy(d.promisedOn)}` : ''}.`,
      '',
      'Por favor, indique el número de la orden en su guía de remisión y en su comprobante.',
      '',
      'Este correo se envía automáticamente; para consultas responda a su contacto de compras.',
    ].join('\n');
    await this.mailer.send(order.emailTo, `Orden de compra ${d.number} · ${d.company.legalName}`, body, [
      { filename: `${d.number}.pdf`, content: pdf, contentType: 'application/pdf' },
    ]);
    await this.pool.query(`UPDATE purchasing.orders SET emailed_at = now(), email_event_id = $2 WHERE id = $1`, [job.data.orderId, job.eventId]);
    return 'sent';
  }
}
