/**
 * Puerto hacia SUNAT (envío directo, sin OSE). La implementación real llega con la Fase 2
 * (facturación) y necesita el certificado digital y las credenciales SOL de la empresa.
 * En el Incremento 1 existe el simulador para probar el flujo completo.
 */
export interface CpeToSend {
  documentId: string;
  /** Serie-correlativo, p. ej. F001-00001258 */
  number: string;
  signedXml: string;
}

export type SendOutcome =
  | { kind: 'ACCEPTED'; cdr: string }
  | { kind: 'ACCEPTED_WITH_OBSERVATIONS'; cdr: string; observations: string[] }
  | { kind: 'REJECTED'; code: string; message: string; cdr?: string }
  /** No hubo respuesta (timeout, conexión cortada): NO se sabe si SUNAT lo recibió. */
  | { kind: 'NO_RESPONSE'; error: string }
  /** SUNAT respondió con error temporal (servicio caído): seguro que no se registró. */
  | { kind: 'TEMPORARY_ERROR'; error: string };

export type StatusOutcome =
  | { kind: 'ACCEPTED'; cdr: string }
  | { kind: 'ACCEPTED_WITH_OBSERVATIONS'; cdr: string; observations: string[] }
  | { kind: 'REJECTED'; code: string; message: string }
  | { kind: 'NOT_FOUND' }
  | { kind: 'NO_RESPONSE'; error: string };

export interface FiscalGateway {
  send(doc: CpeToSend): Promise<SendOutcome>;
  queryStatus(doc: Pick<CpeToSend, 'documentId' | 'number'>): Promise<StatusOutcome>;
}
