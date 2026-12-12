import { CpeStatus } from '@saragon436/erp-contracts';
import type { SendOutcome, StatusOutcome } from './gateway.js';

/**
 * Qué hacer después de cada respuesta de SUNAT. Regla central: ante NO_RESPONSE el comprobante
 * pasa a UNKNOWN_RESULT y NUNCA se reenvía a ciegas; primero se consulta su estado.
 */
export type NextStep =
  | { status: CpeStatus; then: 'DONE' }
  | { status: CpeStatus; then: 'QUERY_STATUS'; delayMs: number; attempt: number }
  | { status: CpeStatus; then: 'RESEND'; delayMs: number }
  | { status: CpeStatus; then: 'ALERT'; reason: string };

/** Consultas de estado: 30 s, 2 min, 10 min, 30 min, 2 h. Después, alerta para revisión manual. */
export const QUERY_SCHEDULE_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000];
const RESEND_DELAY_MS = 60_000;

export function afterSend(o: SendOutcome): NextStep {
  switch (o.kind) {
    case 'ACCEPTED':
      return { status: CpeStatus.Accepted, then: 'DONE' };
    case 'ACCEPTED_WITH_OBSERVATIONS':
      return { status: CpeStatus.AcceptedWithObservations, then: 'DONE' };
    case 'REJECTED':
      return { status: CpeStatus.Rejected, then: 'ALERT', reason: `Rechazado ${o.code}: ${o.message}` };
    case 'TEMPORARY_ERROR':
      return { status: CpeStatus.Queued, then: 'RESEND', delayMs: RESEND_DELAY_MS };
    case 'NO_RESPONSE':
      return { status: CpeStatus.UnknownResult, then: 'QUERY_STATUS', delayMs: QUERY_SCHEDULE_MS[0], attempt: 1 };
  }
}

export function afterQuery(o: StatusOutcome, attempt: number): NextStep {
  switch (o.kind) {
    case 'ACCEPTED':
      return { status: CpeStatus.Accepted, then: 'DONE' };
    case 'ACCEPTED_WITH_OBSERVATIONS':
      return { status: CpeStatus.AcceptedWithObservations, then: 'DONE' };
    case 'REJECTED':
      return { status: CpeStatus.Rejected, then: 'ALERT', reason: `Rechazado ${o.code}: ${o.message}` };
    case 'NOT_FOUND':
      // Confirmado que SUNAT no lo tiene: ahora sí es seguro reenviar.
      return { status: CpeStatus.Queued, then: 'RESEND', delayMs: 0 };
    case 'NO_RESPONSE':
      if (attempt >= QUERY_SCHEDULE_MS.length) {
        return { status: CpeStatus.UnknownResult, then: 'ALERT', reason: 'SUNAT no responde la consulta de estado; revisar manualmente' };
      }
      return { status: CpeStatus.UnknownResult, then: 'QUERY_STATUS', delayMs: QUERY_SCHEDULE_MS[attempt], attempt: attempt + 1 };
  }
}
