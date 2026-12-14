# erp-worker

Procesos en segundo plano del ERP + CRM Perú. Node 22 (ESM), BullMQ sobre Valkey, PostgreSQL.
No recibe tráfico: lee el outbox de la base de datos y atiende colas.

| Pieza | Qué hace |
|---|---|
| `outbox/relay.ts` | Lee `messaging.outbox` con `FOR UPDATE SKIP LOCKED`, publica cada evento en su cola (`jobId` = id del evento, sin duplicados) y lo marca publicado. Eventos desconocidos o de versión no soportada quedan con `last_error` visible. |
| `handlers/notifications.ts` | Crea avisos de forma idempotente (`usuario + evento` único), los empuja por Redis al SSE del API y envía correo cuando corresponde. El correo nunca permite aprobar o rechazar. |
| `handlers/maintenance.ts` | Tareas periódicas en la cola `maintenance` (`upsertJobScheduler`, una a la vez, un solo trabajo aunque haya varias réplicas). La lógica vive en funciones SQL de las migraciones del API. `approvals.escalate` cada 60 s: `approvals.escalate_due()`, empuja los avisos por Redis y envía los correos. `maintenance.purge` a las 03:00 de Lima: `core.purge_expired()` (claves de idempotencia vencidas, avisos resueltos de más de 90 días, sesiones viejas). `usage.partitions` a las 03:10: `audit.maintain_usage_partitions()` (meses del registro de uso y retención de 13 meses). `inventory.alerts` a las 06:00: `inventory.daily_alerts()` (bajo mínimo, lotes por vencer y vencidos), un aviso por persona y día empujado por Redis. `sales.expire_orders` cada 10 minutos: `sales.expire_orders()` (pedidos confirmados cuya reserva venció y que no tienen nada facturado: libera promociones y stock, el pedido queda «Reserva vencida» y se audita). Requiere la migración `Ventas1775000000000` del API. |
| `handlers/purchase-orders.ts` | `purchase-order.email` (cola `messaging`): arma el PDF de la orden aprobada (`pdf/purchase-order-pdf.ts`, pdf-lib, A4, varias páginas si hace falta) y lo envía al correo del proveedor. Idempotente: si el correo ya salió para ese evento (`email_event_id`), no se reenvía. |
| `fiscal/` | Puerto `FiscalGateway` hacia SUNAT, simulador y la política de reintentos: sin respuesta → `UNKNOWN_RESULT` y **consulta antes de reenviar**. La cola fiscal se activa en la Fase 2 junto con las tablas de comprobantes. |

## Desarrollo local

Requiere la infraestructura y la base migrada de `erp-api` (`docker compose up -d` allí).

```bash
export NODE_AUTH_TOKEN=<token de GitHub con read:packages>   # para @saragon436/erp-contracts
npm install            # la primera vez genera package-lock.json: súbelo al repositorio
cp .env.example .env
npm run build && node --env-file=.env dist/main.js
npm test               # unitarias
npm run test:integration   # contra la base erp_test de erp-api
```

## Contratos

Depende de `@saragon436/erp-contracts` `^0.4.0` (publicado por `erp-api`). Acepta la versión actual de cada
trabajo y la anterior, para poder desplegar API y worker por separado. Orden cuando un cambio toca
ambos: **API → worker → web**.

## Despliegue

Push a `main` → CI → imagen `ghcr.io/<owner>/erp-worker:<sha>` → SSH al Droplet →
`/opt/erp/deploy.sh worker <imagen>` (el script y el `docker-compose.yml` los deja ahí `erp-api`).

Secretos del environment (`staging` / `production`): `DROPLET_HOST`, `DROPLET_USER`, `DROPLET_SSH_KEY`,
`DROPLET_KNOWN_HOSTS` (los mismos de erp-api) y `PACKAGES_TOKEN` (token con `read:packages`).
Variable opcional `ERP_API_TAG`: versión de la imagen de erp-api usada para migrar la base de pruebas en CI.
