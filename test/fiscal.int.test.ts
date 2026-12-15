import type { NotifyUserJob } from '@saragon436/erp-contracts';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CpeToSend, FiscalGateway, SendOutcome, StatusOutcome } from '../src/fiscal/gateway.js';
import { FiscalHandler, type FiscalJob } from '../src/fiscal/handler.js';
import { SimulatedFiscalGateway } from '../src/fiscal/simulator.js';

/**
 * Cola fiscal contra PostgreSQL con el esquema de erp-api migrado (TEST_DATABASE_URL). Datos ficticios, serie F998
 * exclusiva de esta prueba. Cubre: timeout → UNKNOWN_RESULT sin reenviar, consulta con el mismo número, reenvío solo
 * tras NOT_FOUND, un trabajo repetido que no vuelve a enviar, rechazo con aviso al monitor y el barrido.
 */
const url = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';

class SpyGateway implements FiscalGateway {
  sends: string[] = [];
  queries: string[] = [];
  constructor(private readonly inner: FiscalGateway) {}
  async send(doc: CpeToSend): Promise<SendOutcome> {
    this.sends.push(doc.number);
    return this.inner.send(doc);
  }
  async queryStatus(doc: { documentId: string; number: string }): Promise<StatusOutcome> {
    this.queries.push(doc.number);
    return this.inner.queryStatus(doc);
  }
}

/** SUNAT que no contesta el envío; a la consulta dice que no lo tiene. */
const silent: FiscalGateway = {
  send: () => new Promise<SendOutcome>(() => undefined),
  queryStatus: async () => ({ kind: 'NOT_FOUND' }),
};

describe('Cola fiscal (integración)', () => {
  const pool = new pg.Pool({ connectionString: url });
  const scheduled: Array<{ job: FiscalJob; delayMs: number }> = [];
  const notified: NotifyUserJob[] = [];
  const scheduler = { add: async (job: FiscalJob, delayMs: number) => void scheduled.push({ job, delayMs }) };
  const notify = async (job: NotifyUserJob) => void notified.push(job);
  let ctx: { company: string; branch: string; series: string; user: string };

  const doc = async (n: number, status = 'QUEUED') => {
    const { rows: [d] } = await pool.query(
      `INSERT INTO billing.documents (company_id, branch_id, series_id, doc_type, series, number, issue_date, origin_type, origin_id, origin_code,
                                      customer_name, customer_doc_type, customer_doc_number, customer_address, payment_terms, due_date,
                                      igv_percent, subtotal, exempt, igv, total, status, created_by)
       VALUES ($1,$2,$3,'01','F998',$4,current_date,'SALES_ORDER',gen_random_uuid(),'PED-000999','Distribuidora San Martín S.A.C.','RUC','20512345678',
               'Jr. Ica 120, Cercado de Lima, Lima','CREDIT',current_date + 30,18,305.08,0,54.92,360.00,$5,$6) RETURNING id`,
      [ctx.company, ctx.branch, ctx.series, n, status, ctx.user]);
    await pool.query(
      `INSERT INTO billing.document_lines (document_id, line_no, sku, description, unit_code, quantity, base_quantity, unit_price, amount, taxable, tax_included)
       VALUES ($1, 1, 'ACE-1L', 'ACEITE VEGETAL BOTELLA 1 L · Caja x12', 'NIU', 4, 48, 90, 360.00, true, true)`, [d.id]);
    return d.id as string;
  };
  const row = async (id: string) => (await pool.query(
    `SELECT status, attempts, query_attempt, cdr, error_code, error_text, xml_hash, signed_xml IS NOT NULL AS xml, next_check_at IS NOT NULL AS next
       FROM billing.documents WHERE id = $1`, [id])).rows[0];
  const events = async (id: string) => (await pool.query(`SELECT kind FROM billing.document_events WHERE document_id = $1 ORDER BY id`, [id])).rows.map((r) => r.kind);

  beforeAll(async () => {
    const { rows: [c] } = await pool.query(`SELECT id FROM core.companies ORDER BY created_at LIMIT 1`);
    let { rows: [b] } = await pool.query(`SELECT id FROM core.branches WHERE company_id = $1 LIMIT 1`, [c.id]);
    if (!b) ({ rows: [b] } = await pool.query(`INSERT INTO core.branches (company_id, sunat_code, name) VALUES ($1, '0000', 'Lima Centro') RETURNING id`, [c.id]));
    await pool.query(`DELETE FROM billing.documents WHERE series IN ('F998','T998')`);
    let { rows: [s] } = await pool.query(`SELECT id FROM core.document_series WHERE series = 'F998'`);
    if (!s) {
      ({ rows: [s] } = await pool.query(
        `INSERT INTO core.document_series (company_id, branch_id, doc_type, series, first_number, active) VALUES ($1,$2,'01','F998',1,false) RETURNING id`,
        [c.id, b.id]));
    }
    const { rows: [u] } = await pool.query(
      `INSERT INTO core.users (email, full_name, password_hash) VALUES ('lucia.fiscal@ejemplo.pe', 'Lucía Paredes', 'x')
       ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id`);
    await pool.query(`INSERT INTO core.user_roles (user_id, role_id) SELECT $1, id FROM core.roles WHERE code = 'CONTADOR' ON CONFLICT DO NOTHING`, [u.id]);
    ctx = { company: c.id, branch: b.id, series: s.id, user: u.id };
  });

  beforeEach(() => {
    scheduled.length = 0;
    notified.length = 0;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM billing.documents WHERE series IN ('F998','T998')`);
    await pool.end();
  });

  it('sin respuesta al enviar (terminado en 8): UNKNOWN_RESULT, se consulta con el mismo número y no se reenvía', async () => {
    const gw = new SpyGateway(new SimulatedFiscalGateway());
    const h = new FiscalHandler(pool, gw, scheduler, notify, { timeoutMs: 5_000 });
    const id = await doc(18);
    expect(await h.emit(id)).toBe('sent');
    expect(gw.sends).toEqual(['F998-00000018']);
    expect(await row(id)).toMatchObject({
      status: 'UNKNOWN_RESULT', attempts: 1, query_attempt: 1, cdr: null, xml: true, next: true, error_text: 'Sin respuesta de SUNAT: Timeout simulado',
    });
    expect(scheduled).toEqual([{ job: expect.objectContaining({ type: 'cpe.query-status', eventId: `cpe-${id}-q-1-1`, data: { documentId: id, attempt: 1 } }), delayMs: 30_000 }]);
    // El mismo trabajo entregado otra vez (reintento de la cola) no vuelve a enviar.
    expect(await h.emit(id)).toBe('skipped');
    expect(gw.sends).toHaveLength(1);
    // La consulta con el mismo número: SUNAT sí lo tenía.
    expect(await h.query(id, 1)).toBe('queried');
    expect(gw.queries).toEqual(['F998-00000018']);
    expect(await row(id)).toMatchObject({ status: 'ACCEPTED', cdr: 'CDR-F998-00000018', error_text: null, next: false });
    expect(await events(id)).toEqual(['SENDING', 'NO_RESPONSE', 'ACCEPTED']);
    expect(await h.query(id, 1)).toBe('skipped');
    expect(await h.emit(id)).toBe('skipped');
    expect(gw.sends).toHaveLength(1);
    expect(notified).toEqual([]);
  });

  it('timeout del envío: UNKNOWN_RESULT; solo cuando SUNAT confirma que no lo tiene, se reenvía con el mismo número', async () => {
    const h = new FiscalHandler(pool, silent, scheduler, notify, { timeoutMs: 1_000 });
    const id = await doc(21);
    const t0 = Date.now();
    expect(await h.emit(id)).toBe('sent');
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(await row(id)).toMatchObject({ status: 'UNKNOWN_RESULT', attempts: 1, error_text: 'Sin respuesta de SUNAT: sin respuesta en 1 s' });
    expect(scheduled.map((s) => s.job.type)).toEqual(['cpe.query-status']);
    scheduled.length = 0;
    expect(await h.query(id, 1)).toBe('queried');
    expect(await row(id)).toMatchObject({ status: 'QUEUED', attempts: 1, query_attempt: 0 });
    expect(scheduled).toEqual([{ job: expect.objectContaining({ type: 'cpe.emit', eventId: `cpe-${id}-emit-1` }), delayMs: 0 }]);
    // El reenvío usa el mismo XML (misma huella): el número no cambia.
    const before = (await row(id)).xml_hash;
    const gw = new SpyGateway(new SimulatedFiscalGateway());
    expect(await new FiscalHandler(pool, gw, scheduler, notify, { timeoutMs: 5_000 }).emit(id)).toBe('sent');
    expect(gw.sends).toEqual(['F998-00000021']);
    expect(await row(id)).toMatchObject({ status: 'ACCEPTED', attempts: 2, xml_hash: before });
    expect(await events(id)).toEqual(['SENDING', 'NO_RESPONSE', 'NOT_FOUND', 'SENDING', 'ACCEPTED']);
  });

  it('rechazo (terminado en 7): queda REJECTED con el motivo y avisa a quienes operan el monitor', async () => {
    const h = new FiscalHandler(pool, new SimulatedFiscalGateway(), scheduler, notify, { timeoutMs: 5_000 });
    const id = await doc(27);
    await h.emit(id);
    expect(await row(id)).toMatchObject({ status: 'REJECTED', error_code: 'SIM-001', error_text: 'SUNAT SIM-001: Rechazo simulado', next: false });
    expect(scheduled).toEqual([]);
    expect(notified).toHaveLength(1);
    expect(notified[0].data).toMatchObject({
      kind: 'billing.cpe_attention', title: 'F998-00000027: requiere atención en el monitor SUNAT', priority: 'HIGH', link: `/facturacion/monitor?documento=${id}`,
    });
    expect(notified[0].data.userIds).toContain(ctx.user);
    expect(notified[0].eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await events(id)).toEqual(['SENDING', 'REJECTED', 'ALERT']);
  });

  it('el barrido convierte un envío cortado en consulta (nunca en reenvío) y reprograma lo perdido', async () => {
    const gw = new SpyGateway(new SimulatedFiscalGateway());
    const h = new FiscalHandler(pool, gw, scheduler, notify, { timeoutMs: 5_000 });
    const cut = await doc(31, 'SENDING');
    const lost = await doc(32);
    await pool.query(`UPDATE billing.documents SET attempts = 1, updated_at = now() - interval '5 minutes' WHERE id = $1`, [cut]);
    await pool.query(`UPDATE billing.documents SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [lost]);
    const now = Date.now();
    expect(await h.sweep(now)).toBeGreaterThanOrEqual(2);
    const bucket = Math.floor(now / 60_000);
    const mine = scheduled.filter((s) => [cut, lost].includes(s.job.data.documentId));
    expect(mine.map((s) => s.job.eventId).sort()).toEqual([`cpe-${cut}-sweep-${bucket}`, `cpe-${lost}-sweep-${bucket}`].sort());
    scheduled.length = 0;
    expect(await h.emit(cut)).toBe('recovered');
    expect(gw.sends).toEqual([]);
    expect(await row(cut)).toMatchObject({ status: 'UNKNOWN_RESULT', attempts: 1, query_attempt: 1 });
    expect(scheduled).toEqual([{ job: expect.objectContaining({ type: 'cpe.query-status', data: { documentId: cut, attempt: 1 } }), delayMs: 0 }]);
    expect(await h.emit(lost)).toBe('sent');
    expect(gw.sends).toEqual(['F998-00000032']);
  });

  it('la guía de remisión (09) se envía como DespatchAdvice con su copia fija del traslado', async () => {
    const gw = new SpyGateway(new SimulatedFiscalGateway());
    const h = new FiscalHandler(pool, gw, scheduler, notify, { timeoutMs: 5_000 });
    const guide = {
      reasonCode: '01', transportMode: '02', startDate: '2026-12-15', weightKg: '45.2',
      origin: { address: 'Av. Los Próceres 123, Lima', ubigeo: '150101' }, destination: { address: 'Av. Perú 1450, San Martín de Porres, Lima', ubigeo: '150135' },
      carrier: null, vehiclePlate: 'ABC-123', driver: { name: 'Juan Pérez', docNumber: '45678912', license: 'Q45678912' },
    };
    const { rows: [d] } = await pool.query(
      `INSERT INTO billing.documents (company_id, branch_id, series_id, doc_type, series, number, issue_date, origin_type, origin_id, origin_code,
                                      customer_name, customer_doc_type, customer_doc_number, customer_address, payment_terms,
                                      igv_percent, subtotal, exempt, igv, total, status, created_by, guide)
       VALUES ($1,$2,$3,'09','T998',41,current_date,'SHIPMENT',gen_random_uuid(),'DES-000999','Distribuidora San Martín S.A.C.','RUC','20512345678',
               'Av. Perú 1450, San Martín de Porres, Lima',NULL,0,0,0,0,0,'QUEUED',$4,$5) RETURNING id`,
      [ctx.company, ctx.branch, ctx.series, ctx.user, JSON.stringify(guide)]);
    await pool.query(
      `INSERT INTO billing.document_lines (document_id, line_no, sku, description, unit_code, quantity, base_quantity, unit_price, amount, taxable, tax_included)
       VALUES ($1, 1, 'ACE-1L', 'ACEITE VEGETAL BOTELLA 1 L · Caja x12', 'NIU', 4, 48, 0, 0, false, false)`, [d.id]);
    expect(await h.emit(d.id)).toBe('sent');
    expect(gw.sends).toEqual(['T998-00000041']);
    expect(await row(d.id)).toMatchObject({ status: 'ACCEPTED', cdr: 'CDR-T998-00000041', xml: true });
    const { rows: [x] } = await pool.query(`SELECT signed_xml FROM billing.documents WHERE id = $1`, [d.id]);
    expect(x.signed_xml).toContain('<DespatchAdvice');
    expect(x.signed_xml).toContain('<cac:DriverPerson><cbc:ID schemeID="1">45678912</cbc:ID>');
    expect(x.signed_xml).toContain('<cbc:GrossWeightMeasure unitCode="KGM">45.200</cbc:GrossWeightMeasure>');
  });
});
