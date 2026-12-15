import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().startsWith('postgres'),
  REDIS_URL: z.string().startsWith('redis'),
  /** Vacío: no se envían correos (solo se registran en el log). */
  SMTP_URL: z.string().optional(),
  MAIL_FROM: z.string().default('ERP <no-responder@ejemplo.pe>'),
  FISCAL_GATEWAY: z.enum(['simulator', 'sunat']).default('simulator'),
  /** Espera máxima de SUNAT por envío o consulta: vencida, el comprobante queda en UNKNOWN_RESULT y se consulta. */
  FISCAL_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  OUTBOX_POLL_MS: z.coerce.number().int().min(100).default(1000),
  OUTBOX_BATCH: z.coerce.number().int().min(1).max(500).default(100),
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    throw new Error('Configuración inválida:\n' + parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n'));
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.FISCAL_GATEWAY === 'simulator') {
    console.warn('AVISO: FISCAL_GATEWAY=simulator en producción. Ningún comprobante llega a SUNAT.');
  }
  return parsed.data;
}
