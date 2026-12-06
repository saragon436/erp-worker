import { describe, expect, it } from 'vitest';
import { afterQuery, afterSend, QUERY_SCHEDULE_MS } from './policy.js';
import { SimulatedFiscalGateway } from './simulator.js';

describe('Política de envío a SUNAT', () => {
  it('sin respuesta → UNKNOWN_RESULT y consulta de estado; nunca reenvía a ciegas', () => {
    const step = afterSend({ kind: 'NO_RESPONSE', error: 'timeout' });
    expect(step).toEqual({ status: 'UNKNOWN_RESULT', then: 'QUERY_STATUS', delayMs: 30_000, attempt: 1 });
  });

  it('error temporal confirmado → puede reenviarse', () => {
    expect(afterSend({ kind: 'TEMPORARY_ERROR', error: '503' }).then).toBe('RESEND');
  });

  it('la consulta confirma que SUNAT no lo tiene → recién ahí se reenvía', () => {
    expect(afterQuery({ kind: 'NOT_FOUND' }, 1)).toEqual({ status: 'QUEUED', then: 'RESEND', delayMs: 0 });
  });

  it('la consulta encuentra el comprobante aceptado → termina sin reenviar', () => {
    expect(afterQuery({ kind: 'ACCEPTED', cdr: 'x' }, 2)).toEqual({ status: 'ACCEPTED', then: 'DONE' });
  });

  it('agotadas las consultas sin respuesta → alerta para revisión manual', () => {
    expect(afterQuery({ kind: 'NO_RESPONSE', error: 'x' }, QUERY_SCHEDULE_MS.length).then).toBe('ALERT');
    expect(afterQuery({ kind: 'NO_RESPONSE', error: 'x' }, 1)).toMatchObject({ then: 'QUERY_STATUS', delayMs: 120_000, attempt: 2 });
  });

  it('un rechazo genera alerta (se corrige con un comprobante nuevo, no se reenvía)', () => {
    expect(afterSend({ kind: 'REJECTED', code: '2017', message: 'x' })).toMatchObject({ status: 'REJECTED', then: 'ALERT' });
  });
});

describe('Simulador de SUNAT', () => {
  it('reproduce el caso «sin respuesta» y la consulta posterior lo encuentra aceptado', async () => {
    const sim = new SimulatedFiscalGateway();
    const doc = { documentId: '1', number: 'F001-00000008', signedXml: '<x/>' };
    const sent = await sim.send(doc);
    const step = afterSend(sent);
    expect(step.status).toBe('UNKNOWN_RESULT');
    const q = await sim.queryStatus(doc);
    expect(afterQuery(q, 1)).toEqual({ status: 'ACCEPTED', then: 'DONE' });
  });

  it('un comprobante nunca enviado no existe para la consulta', async () => {
    expect(await new SimulatedFiscalGateway().queryStatus({ number: 'F001-00000001' })).toEqual({ kind: 'NOT_FOUND' });
  });
});
