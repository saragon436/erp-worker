import type { CpeToSend, FiscalGateway, SendOutcome, StatusOutcome } from './gateway.js';

/**
 * Simulador de SUNAT para desarrollo y pruebas. El resultado depende del número del comprobante,
 * así cada caso se puede reproducir:
 *   correlativo terminado en 7 → rechazado (código de ejemplo)
 *   terminado en 8 → sin respuesta al enviar; la consulta posterior responde «aceptado»
 *   terminado en 9 → aceptado con observaciones
 *   cualquier otro  → aceptado
 */
export class SimulatedFiscalGateway implements FiscalGateway {
  private readonly received = new Set<string>();

  async send(doc: CpeToSend): Promise<SendOutcome> {
    const last = doc.number.at(-1);
    this.received.add(doc.number);
    if (last === '7') return { kind: 'REJECTED', code: 'SIM-001', message: 'Rechazo simulado' };
    if (last === '8') return { kind: 'NO_RESPONSE', error: 'Timeout simulado' };
    if (last === '9') return { kind: 'ACCEPTED_WITH_OBSERVATIONS', cdr: `CDR-${doc.number}`, observations: ['Observación simulada'] };
    return { kind: 'ACCEPTED', cdr: `CDR-${doc.number}` };
  }

  async queryStatus(doc: { number: string }): Promise<StatusOutcome> {
    if (!this.received.has(doc.number)) return { kind: 'NOT_FOUND' };
    return doc.number.at(-1) === '7' ? { kind: 'REJECTED', code: 'SIM-001', message: 'Rechazo simulado' } : { kind: 'ACCEPTED', cdr: `CDR-${doc.number}` };
  }
}
