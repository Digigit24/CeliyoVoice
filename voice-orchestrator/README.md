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

A tenant can connect OmniDimension, Sarvam or both. The chosen agent decides which one dials.

| Method | Path | What it does |
|--------|------|--------------|
| GET | `/status` | Which providers are connected |
| PUT, DELETE | `/provider` | Save (after checking it) or switch off the tenant's key: `provider` is `omnidim` (default) or `sarvam`, which also needs `org_id` and `workspace_id` |
| GET | `/agents` | Agents that can call |
| POST | `/agents/sync` | Copy agents from OmniDimension and add our webhook to each |
| POST | `/agents`, DELETE `/agents/:id` | Add, change or remove a Sarvam agent |
| GET | `/numbers` | Phone numbers of the connected providers |
| POST | `/numbers`, DELETE `/numbers/:id` | Add, change or remove a Sarvam number and its connection ID |
| POST | `/numbers/import-sip` | Connect an own number to OmniDimension over a SIP trunk |
| POST | `/numbers/:id/attach` | OmniDimension: choose which agent uses a number |
| POST | `/calls` | Dial one number. Repeating the same `external_ref` never dials twice |
| GET | `/calls`, `/calls/:id` | Results, also as a list of changes since a time |
| GET | `/calls/:id/recording` | The audio of a Sarvam call, which has no public link |
| POST | `/campaigns` | Prepare a campaign. Nothing is dialled |
| POST | `/campaigns/:id/contacts` | Add up to 1000 contacts per request |
| POST | `/campaigns/:id/{start,pause,resume,cancel,sync}` | Control it |

Three rules keep money and tenants safe:

- A tenant without its own key cannot call. The shared `OMNIDIM_API_KEY` is never used here.
- A dial request that got no answer is not repeated. The call shows as `unconfirmed` until the call log settles it.
- Webhooks are not reliably signed by the providers, so each tenant has its own secret webhook URL per
  provider, and a result that arrives there can only change that tenant's calls.

What is different with Sarvam:

- Its REST API cannot list agents or numbers, so an administrator enters the agent ID, version and connection ID.
- It refuses variables an agent does not have. Each agent stores the names it uses and only those are sent.
- It has no draft campaigns. Contacts wait in our database until the start; dialling begins about three minutes
  later, and only then can the campaign be paused. Cancelling works at once.
- It takes a dialling rate instead of a number of lines, so the number of calls at the same time is approximate.
- It reports no cost, summary or sentiment per call.

Changes are sent to `DIGICRM_WEBHOOK_URL`, signed like the SmartHR events, and retried for about an hour and a half.
SmartHR keeps using `/api/v1` and the shared `/webhooks/omnidim` URL as before.

## Tests

`npm test` needs an empty Postgres database and a Redis, given as `TEST_DATABASE_URL` and `TEST_REDIS_URL`
(run `db:push` on it first). OmniDimension and Sarvam are replaced by fake servers, so no test places a call.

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
