# CLAUDE.md · erp-worker

## Producto

ERP + CRM para empresas peruanas. Monolito modular (NestJS 12 ESM + PostgreSQL 16 + Valkey/BullMQ)
con este worker separado y frontend Angular 22. Se despliega en un Droplet de DigitalOcean (API, worker,
base y colas) y en App Platform (frontend estático). Una instalación por empresa (un RUC).

Este repo es el **único** que habla con el mundo exterior: SUNAT, correo, WhatsApp y bancos. No recibe
tráfico HTTP. Diseño completo: `../erp-api/docs/diseno-maestro.md` (ADR-009 colas, ADR-022 avisos,
máquina de estados del CPE, Fases 1 a 4).

## Mapa de repositorios

| Repo | Rol |
|---|---|
| erp-api | API y **dueño de la base de datos** (migraciones). Publica `@saragon436/erp-contracts` |
| **erp-worker** (este) | Lee `messaging.outbox`, atiende colas BullMQ y ejecuta los efectos externos |
| erp-web | Angular, experiencia A+B+C |

Orden de despliegue cuando un cambio toca varios repos: **API → worker → web**. Este repo **nunca**
crea ni altera tablas: si necesita una, la migración va en erp-api.

> El paquete aún se llama `@tuempresa/erp-contracts` (`package.json`, `.npmrc`). Debe pasar a
> `@saragon436` cuando erp-api lo renombre y publique.

## Estructura

- `src/outbox/relay.ts`: lee el outbox con `FOR UPDATE SKIP LOCKED`, publica cada evento en su cola con
  `jobId` = id del evento (sin duplicados) y lo marca publicado. Evento desconocido o de versión no
  soportada: queda con `last_error` visible, no se pierde.
- `src/handlers/`: un handler por tipo de trabajo. Idempotentes (p. ej., aviso único por usuario + evento).
- `src/fiscal/`: puerto `FiscalGateway`, `simulator.ts` y `policy.ts` (reintentos y `UNKNOWN_RESULT`).
  La cola fiscal se activa en la Fase 2. `FISCAL_GATEWAY=simulator|sunat`.
- `src/mail.ts`: envío SMTP (Mailpit en local).
- `src/env.ts`: variables validadas con zod.
- Unitarias: `src/**/*.test.ts`. Integración: `test/**/*.int.test.ts` contra la base `erp_test`.

## Comandos

Requiere la infraestructura y la base migrada de erp-api (`docker compose up -d` y `npm run migration:run` allá).

```bash
export NODE_AUTH_TOKEN=<token GitHub con read:packages>   # para el paquete de contratos
npm install
cp .env.example .env
npm run build
npm run typecheck
npm test                      # unitarias (Vitest)
npm run test:integration      # integración contra PostgreSQL y Valkey reales, en serie
node --env-file=.env dist/main.js
npm run dev                   # compila en watch y reinicia
```

## Reglas que nunca se rompen

- Dinero: numeric(14,2) en la base y el tipo Money (texto) de erp-contracts en el código. Nunca number.
  Cantidades: numeric(14,4). Redondeo comercial a 2 decimales con round2.
- Stock solo cambia con movimientos de inventario. Nunca un UPDATE directo al saldo.
- Nada externo (SUNAT, WhatsApp, correo, bancos) dentro de una transacción: se escribe un evento
  en messaging.outbox y lo procesa erp-worker.
- Todo cambio de datos de negocio llama a AuditService.record con el mismo EntityManager.
- Toda acción crítica (cobrar, emitir, aprobar, despachar, pagar) es idempotente con @Idempotent().
- Orden global de bloqueos: idempotencia → crédito → promoción → saldos de inventario →
  costo del SKU → sesión de caja → serie fiscal. Nunca en otro orden.
- Un comprobante con timeout o error de red pasa a UNKNOWN_RESULT: se consulta su estado antes
  de reenviar. Nunca se reenvía a ciegas.
- Tasas (IGV, detracción, percepción), plazos y formatos de SUNAT son configuración con vigencia,
  nunca constantes en el código.
- Permisos: @RequirePermissions en cada ruta; lo que el usuario no puede ver no se devuelve ni se muestra
  (sin permiso de costos no aparece costo ni margen en ninguna respuesta, reporte o exportación).
- Las reglas de negocio van en funciones puras con su *.spec.ts; los criterios de aceptación de cada
  fase se vuelven pruebas de integración contra PostgreSQL real.
- Migraciones: una por incremento o módulo, registradas a mano en database/data-source.ts. Nunca synchronize.
  Cada módulo usa su propio esquema (catalog, inventory, sales, billing, finance, accounting, crm, commissions…).
- Contratos compartidos: cambios compatibles en dos pasos (expand/contract) y versión semver.

## Cómo aplicarlas en este repo

- **Llamada externa fuera de la transacción:** leer y bloquear lo necesario, cerrar la transacción, llamar
  al tercero y registrar el resultado en otra transacción corta. Nunca mantener un lock durante una llamada.
- **Al menos una vez:** cada job puede ejecutarse más de una vez. Todo handler es idempotente por una clave
  de negocio (id del evento, documento, `messageId` del proveedor). Los webhooks repetidos no alteran el historial.
- **Fiscal:** timeout o error de red → `UNKNOWN_RESULT` → consultar estado con la misma identidad
  (serie y número) antes de cualquier reenvío. Nunca un correlativo nuevo. Guardar XML firmado, hash,
  ticket, cada consulta con su respuesta, y el CDR. «Aceptado» solo con CDR o constancia.
- **Versiones de trabajo:** aceptar la versión actual y la anterior de cada payload (`v`), para desplegar
  API y worker por separado. Validar payloads con zod.
- **Colas por criticidad:** `fiscal` (concurrencia baja), `commercial`, `messaging`, `reporting`. Backoff con
  jitter y reintentos acotados; los fallos definitivos quedan visibles, no se tragan.
- **PostgreSQL es la fuente durable:** si Valkey cae, el relay vuelve a encolar lo pendiente del outbox.
- **Trabajos programados** (escalamiento por SLA, limpieza, cálculos nocturnos): usan leases o
  `SKIP LOCKED` para que dos instancias no hagan lo mismo, y calendario hábil de Lima donde aplique.
- **Auditoría y permisos:** cuando el worker cambia datos de negocio, deja auditoría con el mismo esquema
  que la API. Antes de notificar o entregar un archivo revalida los permisos del destinatario.
- **Correo:** nunca permite aprobar o rechazar desde el mensaje; solo enlaza al sistema.
- **Secretos** (certificado SUNAT, credenciales SOL, tokens de WhatsApp): solo por variables de entorno o el
  almacén de secretos. Nunca en el repo, en logs ni en mensajes de error.

## Definición de terminado

Una tarea está terminada solo si:
- compila (`npm run build`) y `npm run typecheck` queda limpio;
- pasan `npm test` y `npm run test:integration`;
- la migración que necesite (en erp-api) funciona de ida y vuelta;
- el README está actualizado;
- no hay secretos en el código.

No afirmes que algo pasa sin la salida real del comando.

## Datos de ejemplo

Siempre ficticios: Comercial Andina S.A.C., Distribuidora San Martín, María Rojas… Nunca RUC, teléfonos ni
correos reales en pruebas, plantillas o simuladores.

## Validación externa

Formatos UBL, plazos de SUNAT, resumen diario, comunicación de baja y GRE se validan contra la
documentación oficial vigente antes de producción. La integración real exige certificado digital,
credenciales SOL y pasar el ambiente beta. WhatsApp requiere una cuenta de WhatsApp Business aprobada
por Meta; mantener siempre un simulador detrás del mismo puerto.
