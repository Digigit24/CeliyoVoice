# Voice AI Orchestrator

Multi-tenant SaaS backend for orchestrating AI voice calls across providers (Omnidim, Bolna).

## Architecture

```
voice-orchestrator/
├── server/          # Node.js + TypeScript + Express + Prisma backend
└── client/          # Frontend (Prompt 3)
```

### Authentication

This service does **not** manage users. All authentication is handled by the SuperAdmin service at `https://admin.celiyo.com`. It issues HS256 JWT tokens signed with a shared `JWT_SECRET_KEY`. This service validates tokens locally — no round-trip to SuperAdmin per request.

### Multi-tenancy

Every database record carries `tenant_id` and `owner_user_id` (both from JWT). Tenant isolation is enforced at:

1. **Middleware** (`jwtMiddleware.ts`) — extracts `tenantId` from JWT
2. **Helpers** (`tenantHelpers.ts`) — `injectTenantId()`, `assertSameTenant()`, `getTenantScopeFilter()`
3. **DB routing** (`tenantDbRouter.ts`) — routes queries to tenant's dedicated Neon DB if configured

### Permissions

Format: `voiceai.{resource}.{action}` — e.g. `voiceai.agents.view`

Values: `false` (deny), `true` (allow), `"all"`, `"own"`, `"team"`

Super admins bypass all permission checks.

## Quick Start

```bash
cd server
cp .env.example .env
# Edit .env with real values

npm install
npm run db:generate
npm run db:migrate:dev
npm run db:seed
npm run dev
```

## API Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/health` | Public | Service health check |
| GET | `/api/v1/health` | JWT | Authenticated health + tenant info |
| GET | `/api/v1/health/me` | JWT | Current user identity from JWT |

## DigiCRM connection (`/service/v1`)

DigiCRM's backend starts AI calls and campaigns through `/service/v1`. Requests carry an HS256 token
that lives at most five minutes, signed with `DIGICRM_SERVICE_SECRET` (issuer `digicrm`, audience
`celiyovoice`, claims `tenant_id` and `user_id`). Users need no `voiceai` module in SuperAdmin,
because DigiCRM checks their permissions itself.

| Method | Path | What it does |
|--------|------|--------------|
| GET | `/status` | Is OmniDimension connected |
| PUT, DELETE | `/provider` | Save (after checking it) or switch off the tenant's OmniDimension key |
| GET | `/agents` | Agents that can call |
| POST | `/agents/sync` | Copy agents from OmniDimension and add our webhook to each |
| GET | `/numbers` | Phone numbers in the OmniDimension account |
| POST | `/numbers/import-sip` | Connect an own number over a SIP trunk |
| POST | `/numbers/:id/attach` | Choose which agent uses a number |
| POST | `/calls` | Dial one number. Repeating the same `external_ref` never dials twice |
| GET | `/calls`, `/calls/:id` | Results, also as a list of changes since a time |
| POST | `/campaigns` | Prepare a campaign. Nothing is dialled |
| POST | `/campaigns/:id/contacts` | Add up to 1000 contacts per request |
| POST | `/campaigns/:id/{start,pause,resume,cancel,sync}` | Control it |

Three rules keep money and tenants safe:

- A tenant without its own OmniDimension key cannot call. The shared `OMNIDIM_API_KEY` is never used here.
- A dial request that got no answer is not repeated. The call shows as `unconfirmed` until the call log settles it.
- OmniDimension does not sign its webhooks, so each tenant has its own secret webhook URL, and a result
  that arrives there can only change that tenant's calls.

Changes are sent to `DIGICRM_WEBHOOK_URL`, signed like the SmartHR events, and retried for about an hour and a half.
SmartHR keeps using `/api/v1` and the shared `/webhooks/omnidim` URL as before.

## Tests

`npm test` needs an empty Postgres database and a Redis, given as `TEST_DATABASE_URL` and `TEST_REDIS_URL`
(run `db:push` on it first). OmniDimension is replaced by a fake server, so no test places a call.

## Environment Variables

See `.env.example` for full documentation.

Key variables:
- `DATABASE_URL` — Neon PostgreSQL connection string
- `JWT_SECRET_KEY` — Shared HS256 secret with SuperAdmin service
- `ENCRYPTION_KEY` — 64 hex chars (32 bytes) for AES-256-GCM encryption
- `REDIS_URL` — Redis connection for rate limiting and caching

## Database Models

- **Tenant** — Synced from SuperAdmin, manages dedicated DB routing
- **ProviderCredential** — Tenant-specific voice provider API keys (encrypted)
- **AuditLog** — Immutable audit trail (userId from JWT, not FK)
