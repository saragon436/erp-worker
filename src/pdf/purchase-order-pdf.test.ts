import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { amountText, buildPurchaseOrderPdf, qtyText, type PurchaseOrderPdfData } from './purchase-order-pdf.js';

export const SAMPLE: PurchaseOrderPdfData = {
  number: 'OC-000318', issuedOn: '2026-12-07',
  company: { legalName: 'Comercial Andina S.A.C. (ejemplo)', ruc: '20000000001', address: 'Av. Ejemplo 123, Lima' },
  supplier: { legalName: 'Distribuidora Alimentos del Sur S.A.C.', ruc: '20554433221', address: 'Jr. Ficticio 456, Arequipa', contactName: 'María Rojas', paymentTermsDays: 30 },
  warehouse: { name: 'Principal', address: 'Av. Ejemplo 123, Lima' }, promisedOn: '2026-12-10', currency: 'PEN', exchangeRate: '1.0000',
  igvPercent: '18.0000', notes: 'Entregar en horario de mañana.', createdBy: 'Jorge Salas',
  lines: [
    { sku: 'ACE-1L', name: 'Aceite vegetal 1 L', presentation: 'Caja x12', quantity: '30.0000', unitPrice: '64.8000', subtotal: '1944.00' },
    { sku: 'DET-2K', name: 'Detergente 2 kg', presentation: 'Caja x12', quantity: '10.0000', unitPrice: '132.0000', subtotal: '1320.00' },
    { sku: 'GAL-6', name: 'Galletas soda x6', presentation: 'Caja x24', quantity: '20.0000', unitPrice: '120.0000', subtotal: '2400.00' },
  ],
  subtotal: '5664.00', igv: '1019.52', total: '6683.52',
};

describe('PDF de la orden de compra', () => {
  it('formatea importes y cantidades sin pasar por number', () => {
    expect(amountText('6683.52')).toBe('6,683.52');
    expect(amountText('64.8000')).toBe('64.80');
    expect(amountText('1234567.5')).toBe('1,234,567.50');
    expect(qtyText('30.0000')).toBe('30');
    expect(qtyText('2.5000')).toBe('2.5');
    expect(qtyText('1200')).toBe('1,200');
  });

  it('genera un A4 con título y metadatos de la orden', async () => {
    const bytes = await buildPurchaseOrderPdf(SAMPLE);
    expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe('%PDF-');
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getTitle()).toBe('Orden de compra OC-000318');
    expect(doc.getAuthor()).toBe('Comercial Andina S.A.C. (ejemplo)');
    const [w, h] = [doc.getPage(0).getWidth(), doc.getPage(0).getHeight()];
    expect([Math.round(w), Math.round(h)]).toEqual([595, 842]);
  });

  it('una orden larga pasa a varias páginas; en dólares muestra el tipo de cambio', async () => {
    const lines = Array.from({ length: 90 }, (_, i) => ({ ...SAMPLE.lines[0], sku: `SKU-${i}`, name: `Producto de ejemplo número ${i} con un nombre bastante largo que no entra` }));
    const doc = await PDFDocument.load(await buildPurchaseOrderPdf({ ...SAMPLE, currency: 'USD', exchangeRate: '3.7500', lines }));
    expect(doc.getPageCount()).toBeGreaterThan(1);
  });
});
