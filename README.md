# erp-worker

Procesos en segundo plano del ERP + CRM Perú. Node 22 (ESM), BullMQ sobre Valkey, PostgreSQL.
No recibe tráfico: lee el outbox de la base de datos y atiende colas.

| Pieza | Qué hace |
|---|---|
| `outbox/relay.ts` | Lee `messaging.outbox` con `FOR UPDATE SKIP LOCKED`, publica cada evento en su cola (`jobId` = id del evento, sin duplicados) y lo marca publicado. Eventos desconocidos o de versión no soportada quedan con `last_error` visible. |
| `handlers/notifications.ts` | Crea avisos de forma idempotente (`usuario + evento` único), los empuja por Redis al SSE del API y envía correo cuando corresponde. El correo nunca permite aprobar o rechazar. |
| `handlers/maintenance.ts` | Tareas periódicas en la cola `maintenance` (`upsertJobScheduler`, una a la vez). `approvals.escalate` corre cada 60 s: llama a `approvals.escalate_due()` (la lógica vive en la base, migración del API), empuja los avisos por Redis y envía los correos de recordatorio y escalamiento. |
| `fiscal/` | Puerto `FiscalGateway` hacia SUNAT, simulador y la política de reintentos: sin respuesta → `UNKNOWN_RESULT` y **consulta antes de reenviar**. La cola fiscal se activa en la Fase 2 junto con las tablas de comprobantes. |

## Desarrollo local

Requiere la infraestructura y la base migrada de `erp-api` (`docker compose up -d` allí).

```bash
export NODE_AUTH_TOKEN=<token de GitHub con read:packages>   # para @tuempresa/erp-contracts
npm install            # la primera vez genera package-lock.json: súbelo al repositorio
cp .env.example .env
npm run build && node --env-file=.env dist/main.js
npm test               # unitarias
npm run test:integration   # contra la base erp_test de erp-api
```

## Contratos

Depende de `@tuempresa/erp-contracts` (publicado por `erp-api`). Acepta la versión actual de cada
trabajo y la anterior, para poder desplegar API y worker por separado. Orden cuando un cambio toca
ambos: **API → worker → web**.

## Despliegue

Push a `main` → CI → imagen `ghcr.io/<owner>/erp-worker:<sha>` → SSH al Droplet →
`/opt/erp/deploy.sh worker <imagen>` (el script y el `docker-compose.yml` los deja ahí `erp-api`).

Secretos del environment (`staging` / `production`): `DROPLET_HOST`, `DROPLET_USER`, `DROPLET_SSH_KEY`,
`DROPLET_KNOWN_HOSTS` (los mismos de erp-api) y `PACKAGES_TOKEN` (token con `read:packages`).
Variable opcional `ERP_API_TAG`: versión de la imagen de erp-api usada para migrar la base de pruebas en CI.
