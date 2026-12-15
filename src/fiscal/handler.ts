import { CpeStatus, cpeNumber, sunatErrorText, type CpeEmitJob, type CpeQueryStatusJob, type NotifyUserJob } from '@saragon436/erp-contracts';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { FiscalGateway, SendOutcome, StatusOutcome } from './gateway.js';
import { afterQuery, afterSend, QUERY_SCHEDULE_MS, type NextStep } from './policy.js';
import { buildCpeXml, xmlHash, type CpeXmlData } from './xml.js';

/** Un envío que lleva más de esto en SENDING se cortó (el worker cayó a mitad): no se sabe si SUNAT lo recibió. */
export const STALE_MS = 120_000;
/** Envíos con error temporal de SUNAT antes de pedir revisión manual. */
export const MAX_SENDS = 8;

export type FiscalJob = CpeEmitJob | CpeQueryStatusJob;

/** Programa trabajos en la cola fiscal: el `eventId` es el jobId, así dos programaciones iguales quedan en una. */
export interface FiscalScheduler {
  add(job: FiscalJob, delayMs: number): Promise<void>;
}

export interface FiscalHandlerOptions {
  /** Tiempo máximo de espera de SUNAT; vencido, el resultado es «sin respuesta» (UNKNOWN_RESULT), nunca «rechazado». */
  timeoutMs: number;
  log?: (m: string) => void;
}

type Outcome = SendOutcome | StatusOutcome;

const wait = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);

/** Uuid estable a partir de un texto: el mismo aviso no se crea dos veces aunque el trabajo se repita. */
export function stableUuid(text: string): string {
  const h = createHash('sha1').update(text).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function within<T>(p: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(onTimeout()), ms); });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cola fiscal (decisión aprobada: el worker escribe en `billing` solo el estado fiscal, la evidencia y la bitácora).
 * Reglas: el envío ocurre FUERA de toda transacción; un timeout o error de red deja el comprobante en UNKNOWN_RESULT y
 * se consulta su estado con el mismo número; solo se reenvía cuando SUNAT confirma que no lo tiene (NOT_FOUND). Cada
 * cambio verifica el estado esperado con la fila bloqueada, así un trabajo repetido o atrasado no hace nada.
 */
export class FiscalHandler {
  private readonly log: (m: string) => void;

  constructor(
    private readonly pool: Pool,
    private readonly gateway: FiscalGateway,
    private readonly scheduler: FiscalScheduler,
    private readonly notify: (job: NotifyUserJob) => Promise<unknown>,
    private readonly opts: FiscalHandlerOptions,
  ) {
    this.log = opts.log ?? (() => undefined);
  }

  async handle(job: FiscalJob): Promise<string> {
    if (job.type === 'cpe.emit') return this.emit(job.data.documentId);
    if (job.type === 'cpe.query-status') return this.query(job.data.documentId, job.data.attempt);
    throw new Error(`Trabajo fiscal no soportado: ${(job as { type: string }).type}`);
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  private async lock(c: PoolClient, id: string) {
    const { rows: [d] } = await c.query(
      `SELECT id, status, series, number, attempts, query_attempt, (updated_at < now() - make_interval(secs => $2::float8 / 1000)) AS stale
         FROM billing.documents WHERE id = $1 FOR UPDATE`, [id, STALE_MS]);
    return d as { id: string; status: CpeStatus; series: string; number: number; attempts: number; query_attempt: number; stale: boolean } | undefined;
  }

  private async event(c: PoolClient, id: string, kind: string, text: string) {
    await c.query(`INSERT INTO billing.document_events (document_id, kind, text) VALUES ($1,$2,$3)`, [id, kind, text]);
  }

  /** La copia fija del documento (cliente, líneas y totales tal como se numeraron). */
  private async xmlData(c: PoolClient, id: string): Promise<CpeXmlData> {
    const { rows: [d] } = await c.query(
      `SELECT d.doc_type, d.series, d.number, to_char(d.issue_date, 'YYYY-MM-DD') AS issue_date,
              to_char(d.issued_at AT TIME ZONE 'America/Lima', 'HH24:MI:SS') AS issue_time, to_char(d.due_date, 'YYYY-MM-DD') AS due_date,
              d.currency, d.payment_terms, d.customer_doc_type, d.customer_doc_number, d.customer_name, d.customer_address,
              d.igv_percent::text AS igvp, d.subtotal::text AS subtotal, d.exempt::text AS exempt, d.igv::text AS igv, d.total::text AS total,
              co.ruc, co.legal_name, b.sunat_code, d.note_reason_code, d.note_support, f.doc_type AS ref_type, f.series AS ref_series, f.number AS ref_number, d.guide
         FROM billing.documents d JOIN core.companies co ON co.id = d.company_id JOIN core.branches b ON b.id = d.branch_id
         LEFT JOIN billing.documents f ON f.id = d.ref_document_id WHERE d.id = $1`, [id]);
    const { rows: lines } = await c.query(
      `SELECT line_no, description, unit_code, quantity::text AS q, unit_price::text AS up, amount::text AS a, taxable, tax_included
         FROM billing.document_lines WHERE document_id = $1 ORDER BY line_no`, [id]);
    return {
      docType: d.doc_type, series: String(d.series).trim(), number: d.number, issueDate: d.issue_date, issueTime: d.issue_time, dueDate: d.due_date,
      currency: String(d.currency).trim(), paymentTerms: d.payment_terms, guide: d.guide ?? null,
      issuer: { ruc: String(d.ruc).trim(), legalName: d.legal_name, branchCode: d.sunat_code },
      customer: { docType: d.customer_doc_type, docNumber: d.customer_doc_number, name: d.customer_name, address: d.customer_address },
      igvPercent: d.igvp, subtotal: d.subtotal, exempt: d.exempt, igv: d.igv, total: d.total,
      reference: d.ref_type
        ? { docType: d.ref_type, number: cpeNumber(d.ref_series, d.ref_number), reasonCode: d.note_reason_code, support: d.note_support }
        : null,
      lines: lines.map((l) => ({
        lineNo: l.line_no, description: l.description, unitCode: l.unit_code, quantity: l.q, unitPrice: l.up, amount: l.a, taxable: l.taxable,
        taxIncluded: l.tax_included,
      })),
    };
  }

  // ───────────── envío

  async emit(id: string): Promise<'sent' | 'skipped' | 'recovered'> {
    const claim = await this.tx(async (c) => {
      const d = await this.lock(c, id);
      if (!d) return null;
      const number = cpeNumber(d.series, d.number);
      if ((d.status === CpeStatus.Queued || d.status === CpeStatus.Signed) && d.attempts < MAX_SENDS) {
        const xml = buildCpeXml(await this.xmlData(c, id));
        await c.query(
          `UPDATE billing.documents SET status = 'SENDING', signed_xml = $2, xml_hash = $3, attempts = attempts + 1, sent_at = now(),
                  next_check_at = NULL, updated_at = now() WHERE id = $1`, [id, xml, xmlHash(xml)]);
        await this.event(c, id, 'SENDING', d.attempts ? `Reenviado a SUNAT con el mismo número (intento ${d.attempts + 1})` : 'XML generado y enviado a SUNAT');
        return { kind: 'send' as const, number, xml, attempts: d.attempts + 1 };
      }
      if (d.status === CpeStatus.Sending && d.stale) {
        // El envío anterior se cortó sin respuesta: puede haber llegado. Se consulta; nunca se reenvía a ciegas.
        const step = { status: CpeStatus.UnknownResult, then: 'QUERY_STATUS', delayMs: 0, attempt: 1 } as const;
        await c.query(
          `UPDATE billing.documents SET status = 'UNKNOWN_RESULT', query_attempt = 1, next_check_at = now(), error_code = NULL,
                  error_text = 'El envío se interrumpió sin respuesta de SUNAT', updated_at = now() WHERE id = $1`, [id]);
        await this.event(c, id, 'NO_RESPONSE', 'El envío se interrumpió sin respuesta: se consulta su estado con el mismo número; no se reenvía');
        return { kind: 'recovered' as const, number, attempts: d.attempts, step };
      }
      return null;
    });
    if (!claim) return 'skipped';
    if (claim.kind === 'recovered') {
      await this.schedule(id, claim.step, claim.attempts);
      return 'recovered';
    }
    const outcome = await within<SendOutcome>(
      this.gateway.send({ documentId: id, number: claim.number, signedXml: claim.xml }).catch((e: Error) => ({ kind: 'NO_RESPONSE', error: `Error de red: ${e.message}` })),
      this.opts.timeoutMs,
      () => ({ kind: 'NO_RESPONSE', error: `sin respuesta en ${wait(this.opts.timeoutMs)}` }),
    );
    this.log(`${claim.number}: envío → ${outcome.kind}`);
    await this.apply(id, CpeStatus.Sending, afterSend(outcome), outcome, null);
    return 'sent';
  }

  // ───────────── consulta de estado

  async query(id: string, attempt: number): Promise<'queried' | 'skipped'> {
    const { rows: [d] } = await this.pool.query(`SELECT status, series, number FROM billing.documents WHERE id = $1`, [id]);
    if (!d || d.status !== CpeStatus.UnknownResult) return 'skipped';
    const number = cpeNumber(d.series, d.number);
    const outcome = await within<StatusOutcome>(
      this.gateway.queryStatus({ documentId: id, number }).catch((e: Error) => ({ kind: 'NO_RESPONSE', error: `Error de red: ${e.message}` })),
      this.opts.timeoutMs,
      () => ({ kind: 'NO_RESPONSE', error: `sin respuesta en ${wait(this.opts.timeoutMs)}` }),
    );
    this.log(`${number}: consulta ${attempt} → ${outcome.kind}`);
    await this.apply(id, CpeStatus.UnknownResult, afterQuery(outcome, attempt), outcome, attempt);
    return 'queried';
  }

  // ───────────── resultado

  /** Aplica la política con la fila bloqueada y solo si sigue en el estado esperado; programa y avisa después del commit. */
  private async apply(id: string, expected: CpeStatus, step: NextStep, o: Outcome, queryAttempt: number | null) {
    const done = await this.tx(async (c) => {
      const d = await this.lock(c, id);
      if (!d || d.status !== expected) return null;
      const number = cpeNumber(d.series, d.number);
      const asked = queryAttempt === null ? '' : `Consulta ${queryAttempt}: `;
      const cdr = 'cdr' in o && o.cdr ? o.cdr : null;
      const observations = o.kind === 'ACCEPTED_WITH_OBSERVATIONS' ? o.observations : null;
      const rejected = o.kind === 'REJECTED' ? { code: o.code, text: sunatErrorText(o.code, o.message) } : null;
      const status: CpeStatus = step.status;
      let errorText: string | null = null;
      let text: string;
      let kind: string;
      let alert: string | null = null;
      if (o.kind === 'ACCEPTED') { kind = 'ACCEPTED'; text = `${asked}aceptado por SUNAT · CDR recibido`; }
      else if (o.kind === 'ACCEPTED_WITH_OBSERVATIONS') { kind = 'OBSERVED'; text = `${asked}aceptado con observaciones: ${o.observations.join('; ')}`; }
      else if (o.kind === 'REJECTED') {
        const why = sunatErrorText(o.code, o.message) ?? o.code;
        kind = 'REJECTED'; errorText = why; text = `${asked}rechazado por SUNAT · ${why}`;
        alert = `${number} fue rechazado por SUNAT: ${why}. Regularícelo desde el monitor.`;
      } else if (o.kind === 'NOT_FOUND') { kind = 'NOT_FOUND'; text = `${asked}SUNAT confirma que no lo recibió: se reenvía con el mismo número`; }
      else if (o.kind === 'TEMPORARY_ERROR') {
        kind = 'RETRY'; errorText = `SUNAT no disponible: ${o.error}`;
        if (d.attempts >= MAX_SENDS) {
          text = `SUNAT no disponible después de ${d.attempts} intentos: requiere revisión`;
          alert = `${number} no se pudo enviar a SUNAT después de ${d.attempts} intentos (servicio no disponible). Revise el monitor.`;
        } else text = `SUNAT no disponible (${o.error}): se reintenta en ${wait(step.then === 'RESEND' ? step.delayMs : 0)}`;
      } else {
        kind = 'NO_RESPONSE'; errorText = `Sin respuesta de SUNAT: ${o.error}`;
        if (step.then === 'QUERY_STATUS') {
          text = `${asked}sin respuesta de SUNAT (${o.error}). Se consulta su estado con el mismo número en ${wait(step.delayMs)}; no se reenvía`;
        } else {
          text = `${asked}sin respuesta de SUNAT. Pendiente de revisión manual: «Consultar estado ahora» desde el monitor`;
          alert = `${number} sigue sin respuesta de SUNAT después de ${QUERY_SCHEDULE_MS.length} consultas. No lo emita de nuevo: consulte su estado desde el monitor.`;
        }
      }
      const nextAttempt = step.then === 'QUERY_STATUS' ? step.attempt : step.then === 'RESEND' ? 0 : d.query_attempt;
      const nextCheck = step.then === 'QUERY_STATUS' ? step.delayMs : null;
      const answered = o.kind !== 'NO_RESPONSE' && o.kind !== 'TEMPORARY_ERROR';
      await c.query(
        `UPDATE billing.documents
            SET status = $2, cdr = coalesce($3, cdr), observations = coalesce($4::jsonb, observations), error_code = $5, error_text = $6,
                responded_at = CASE WHEN $7 THEN now() ELSE responded_at END, query_attempt = $8,
                next_check_at = CASE WHEN $9::int IS NULL THEN NULL ELSE now() + make_interval(secs => $9::int / 1000.0) END, updated_at = now()
          WHERE id = $1`,
        [id, status, cdr, observations ? JSON.stringify(observations) : null, rejected?.code ?? null, errorText, answered, nextAttempt, nextCheck]);
      await this.event(c, id, kind, text.charAt(0).toUpperCase() + text.slice(1));
      if (alert) await this.event(c, id, 'ALERT', 'Aviso enviado a quienes operan el monitor SUNAT');
      return { attempts: d.attempts, alert, number, kind, resend: !(o.kind === 'TEMPORARY_ERROR' && d.attempts >= MAX_SENDS) };
    });
    if (!done) return;
    if (done.resend) await this.schedule(id, step, done.attempts);
    if (done.alert) await this.alert(id, done.number, done.alert, `${id}:${done.kind}:${done.attempts}:${queryAttempt ?? 0}`);
  }

  /**
   * jobId determinista por envío y número de consulta: si una consulta manual y la programada piden la misma siguiente,
   * queda una sola. Tras un reenvío, la serie de consultas empieza de nuevo con otro id.
   */
  private async schedule(id: string, step: NextStep, attempts: number) {
    const occurredAt = new Date().toISOString();
    if (step.then === 'QUERY_STATUS') {
      await this.scheduler.add({
        v: 1, type: 'cpe.query-status', eventId: `cpe-${id}-q-${attempts}-${step.attempt}`, occurredAt, data: { documentId: id, attempt: step.attempt },
      }, step.delayMs);
    } else if (step.then === 'RESEND') {
      await this.scheduler.add({ v: 1, type: 'cpe.emit', eventId: `cpe-${id}-emit-${attempts}`, occurredAt, data: { documentId: id } }, step.delayMs);
    }
  }

  private async alert(id: string, number: string, body: string, source: string) {
    const { rows } = await this.pool.query(
      `SELECT DISTINCT u.id FROM core.users u JOIN core.user_roles ur ON ur.user_id = u.id JOIN core.role_permissions rp ON rp.role_id = ur.role_id
        WHERE rp.permission_code = 'billing.monitor.operate' AND u.status = 'ACTIVE'`);
    if (!rows.length) return;
    await this.notify({
      v: 1, type: 'notification.create', eventId: stableUuid(source), occurredAt: new Date().toISOString(),
      data: {
        userIds: rows.map((r) => r.id), kind: 'billing.cpe_attention', title: `${number}: requiere atención en el monitor SUNAT`, body,
        link: `/facturacion/monitor?documento=${id}`, priority: 'HIGH', email: true,
      },
    });
  }

  // ───────────── barrido

  /**
   * Cada minuto: recupera lo que se perdió entre el commit y la cola (un corte del worker o de Valkey). En cola o
   * enviándose hace más de 2 minutos → se programa el envío (que convierte un envío cortado en consulta); un resultado
   * desconocido con su consulta vencida → se programa la consulta. Ids por minuto: un barrido no se duplica.
   */
  async sweep(now = Date.now()): Promise<number> {
    const bucket = Math.floor(now / 60_000);
    const { rows } = await this.pool.query(
      `SELECT id, status, query_attempt FROM billing.documents
        WHERE (status IN ('QUEUED','SIGNED') AND attempts < $2 AND updated_at < now() - make_interval(secs => $1::float8 / 1000))
           OR (status = 'SENDING' AND updated_at < now() - make_interval(secs => $1::float8 / 1000))
           OR (status = 'UNKNOWN_RESULT' AND next_check_at < now() - make_interval(secs => $1::float8 / 1000))
        ORDER BY updated_at LIMIT 500`, [STALE_MS, MAX_SENDS]);
    const occurredAt = new Date(now).toISOString();
    for (const r of rows) {
      if (r.status === CpeStatus.UnknownResult) {
        await this.scheduler.add({
          v: 1, type: 'cpe.query-status', eventId: `cpe-${r.id}-sweep-${bucket}`, occurredAt, data: { documentId: r.id, attempt: Math.max(r.query_attempt, 1) },
        }, 0);
      } else {
        await this.scheduler.add({ v: 1, type: 'cpe.emit', eventId: `cpe-${r.id}-sweep-${bucket}`, occurredAt, data: { documentId: r.id } }, 0);
      }
    }
    if (rows.length) this.log(`barrido fiscal: ${rows.length} comprobante(s) reprogramado(s)`);
    return rows.length;
  }
}
