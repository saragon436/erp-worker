import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';

/** Datos de la orden tal como salen de la base (importes como texto, nunca number). */
export interface PurchaseOrderPdfData {
  number: string;
  issuedOn: string; // AAAA-MM-DD
  company: { legalName: string; ruc: string; address: string | null };
  supplier: { legalName: string; ruc: string; address: string | null; contactName: string | null; paymentTermsDays: number };
  warehouse: { name: string; address: string | null };
  promisedOn: string | null;
  currency: 'PEN' | 'USD';
  exchangeRate: string;
  igvPercent: string | null;
  notes: string | null;
  createdBy: string;
  lines: Array<{ sku: string; name: string; presentation: string; quantity: string; unitPrice: string; subtotal: string }>;
  subtotal: string;
  igv: string;
  total: string;
}

const SYMBOL = { PEN: 'S/', USD: 'US$' } as const;

/** «1,944.00» a partir del texto decimal, sin pasar por number. */
export function amountText(v: string, decimals = 2): string {
  const negative = v.startsWith('-');
  const [int, dec = ''] = (negative ? v.slice(1) : v).split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${grouped}${decimals ? `.${dec.padEnd(decimals, '0').slice(0, decimals)}` : ''}`;
}

/** Cantidad sin ceros de relleno: «30.0000» → «30», «2.5000» → «2.5». */
export function qtyText(v: string): string {
  if (!v.includes('.')) return amountText(v, 0);
  const [int, dec] = v.split('.');
  const d = dec.replace(/0+$/, '');
  return d ? `${amountText(int, 0)}.${d}` : amountText(int, 0);
}

export const dmy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** Recorta el texto al ancho disponible con «…». */
function fit(text: string, font: PDFFont, size: number, width: number): string {
  if (font.widthOfTextAtSize(text, size) <= width) return text;
  let t = text;
  while (t.length > 1 && font.widthOfTextAtSize(`${t}…`, size) > width) t = t.slice(0, -1);
  return `${t}…`;
}

/** Parte un texto en líneas que caben en el ancho. */
function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= width) line = next;
    else {
      if (line) out.push(line);
      line = fit(word, font, size, width);
    }
  }
  if (line) out.push(line);
  return out;
}

/**
 * PDF A4 de la orden de compra que recibe el proveedor: datos de la empresa y del proveedor, entrega, líneas con
 * precio sin IGV, totales y condiciones. Varias páginas si hace falta; cada una repite la cabecera de la tabla.
 */
export async function buildPurchaseOrderPdf(d: PurchaseOrderPdfData): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Orden de compra ${d.number}`);
  doc.setAuthor(d.company.legalName);
  doc.setSubject(`Orden de compra ${d.number} para ${d.supplier.legalName}`);
  doc.setCreator('ERP + CRM');
  doc.setProducer('ERP + CRM');
  doc.setCreationDate(new Date(`${d.issuedOn}T12:00:00Z`));
  doc.setModificationDate(new Date(`${d.issuedOn}T12:00:00Z`));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.06, 0.09, 0.16);
  const muted = rgb(0.28, 0.33, 0.41);
  const line = rgb(0.89, 0.91, 0.94);
  const W = 595.28;
  const H = 841.89;
  const M = 40;
  const sym = SYMBOL[d.currency];

  const cols = [
    { title: '#', x: M, w: 18, align: 'left' as const },
    { title: 'Código', x: M + 20, w: 62, align: 'left' as const },
    { title: 'Descripción', x: M + 84, w: 190, align: 'left' as const },
    { title: 'Presentación', x: M + 276, w: 70, align: 'left' as const },
    { title: 'Cantidad', x: M + 348, w: 50, align: 'right' as const },
    { title: `P. unit. ${sym}`, x: M + 400, w: 55, align: 'right' as const },
    { title: `Subtotal ${sym}`, x: M + 457, w: 58, align: 'right' as const },
  ];

  let page: PDFPage;
  let y = 0;
  let pageNo = 0;
  const text = (t: string, x: number, yy: number, o: { size?: number; f?: PDFFont; color?: ReturnType<typeof rgb>; right?: number } = {}) => {
    const size = o.size ?? 9;
    const f = o.f ?? font;
    const xx = o.right !== undefined ? o.right - f.widthOfTextAtSize(t, size) : x;
    page.drawText(t, { x: xx, y: yy, size, font: f, color: o.color ?? ink });
  };
  const tableHeader = () => {
    page.drawRectangle({ x: M, y: y - 4, width: W - 2 * M, height: 16, color: rgb(0.95, 0.96, 0.98) });
    for (const c of cols) text(c.title, c.x, y, { f: bold, size: 8, color: muted, right: c.align === 'right' ? c.x + c.w : undefined });
    y -= 18;
  };
  const newPage = () => {
    page = doc.addPage([W, H]);
    pageNo++;
    y = H - M;
    text(d.company.legalName, M, y, { f: bold, size: 12 });
    text(`ORDEN DE COMPRA`, 0, y, { f: bold, size: 12, right: W - M });
    y -= 14;
    text(`RUC ${d.company.ruc}${d.company.address ? ` · ${d.company.address}` : ''}`, M, y, { size: 8, color: muted });
    text(d.number, 0, y, { f: bold, size: 11, right: W - M });
    y -= 12;
    text(`Emitida el ${dmy(d.issuedOn)}`, 0, y, { size: 8, color: muted, right: W - M });
    y -= 10;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1, color: line });
    y -= 16;
  };

  newPage();
  // Proveedor y entrega
  const half = (W - 2 * M) / 2;
  const block = (x: number, title: string, rows: string[]) => {
    let yy = y;
    text(title, x, yy, { f: bold, size: 8, color: muted });
    yy -= 12;
    for (const r of rows) {
      for (const part of wrap(r, font, 9, half - 12)) {
        text(part, x, yy);
        yy -= 11;
      }
    }
    return yy;
  };
  const yA = block(M, 'PROVEEDOR', [
    d.supplier.legalName, `RUC ${d.supplier.ruc}`, ...(d.supplier.address ? [d.supplier.address] : []),
    ...(d.supplier.contactName ? [`Atención: ${d.supplier.contactName}`] : []),
  ]);
  const yB = block(M + half, 'ENTREGA', [
    `Almacén ${d.warehouse.name}`, ...(d.warehouse.address ? [d.warehouse.address] : []),
    d.promisedOn ? `Fecha de entrega: ${dmy(d.promisedOn)}` : 'Fecha de entrega: a coordinar',
    `Condición: ${d.supplier.paymentTermsDays ? `crédito ${d.supplier.paymentTermsDays} días` : 'contado'} · moneda ${d.currency}`,
  ]);
  y = Math.min(yA, yB) - 8;

  tableHeader();
  for (const [i, l] of d.lines.entries()) {
    if (y < M + 120) {
      text(`Continúa en la página ${pageNo + 1}`, 0, M, { size: 8, color: muted, right: W - M });
      newPage();
      tableHeader();
    }
    const values = [String(i + 1), l.sku, l.name, l.presentation, qtyText(l.quantity), amountText(l.unitPrice), amountText(l.subtotal)];
    cols.forEach((c, k) => text(fit(values[k], font, 9, c.w), c.x, y, { right: c.align === 'right' ? c.x + c.w : undefined }));
    y -= 6;
    page!.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.5, color: line });
    y -= 12;
  }

  // Totales
  y -= 6;
  const total = (label: string, value: string, strong = false) => {
    text(label, M + 330, y, { f: strong ? bold : font, size: strong ? 11 : 9, color: strong ? ink : muted });
    text(`${sym} ${amountText(value)}`, 0, y, { f: strong ? bold : font, size: strong ? 11 : 9, right: W - M });
    y -= strong ? 16 : 13;
  };
  total('Valor de compra', d.subtotal);
  total(`IGV${d.igvPercent ? ` (${qtyText(d.igvPercent)} %)` : ''}`, d.igv);
  total('Total', d.total, true);
  if (d.currency === 'USD') {
    text(`Tipo de cambio de referencia: ${d.exchangeRate}`, 0, y, { size: 8, color: muted, right: W - M });
    y -= 12;
  }

  y -= 8;
  const terms = [
    'Precios sin IGV por presentación. Indique en su guía de remisión el número de esta orden.',
    'Los productos con control de lote deben llegar con lote y fecha de vencimiento visibles.',
    ...(d.notes ? [`Observaciones: ${d.notes}`] : []),
  ];
  for (const t of terms) {
    for (const part of wrap(t, font, 8, W - 2 * M)) {
      if (y < M + 20) newPage();
      text(part, M, y, { size: 8, color: muted });
      y -= 10;
    }
  }
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    page = p;
    text(`Emitida por ${d.createdBy} · ${d.number} · página ${i + 1} de ${pages.length}`, M, M - 16, { size: 7, color: muted });
  });
  return doc.save();
}
