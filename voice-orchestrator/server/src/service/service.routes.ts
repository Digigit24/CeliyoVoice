import { pipeline } from 'node:stream/promises';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { createError } from '../api/middleware/errorHandler';
import { serviceRateLimiter } from '../api/middleware/rateLimiter';
import { defaultPrismaClient as prisma } from '../db/client';
import { success } from '../utils/apiResponse';
import { logger } from '../utils/logger';
import { serviceAuth } from './service.auth';
import { serializeCall, ServiceCallService } from './serviceCall.service';
import { serializeCampaign, ServiceCampaignService } from './serviceCampaign.service';
import { type ProviderKey, VoiceAccountService } from './voiceAccount';

/** The API DigiCRM's backend uses. Every route is scoped to the tenant named in the signed token. */
export const serviceRouter = Router();
serviceRouter.use(serviceAuth, serviceRateLimiter);

const account = new VoiceAccountService(prisma);
const calls = new ServiceCallService(prisma);
const campaigns = new ServiceCampaignService(prisma);

const phone = z.string().regex(/^\+[1-9]\d{7,14}$/, 'Phone must be in international format, for example +919876543210');
/** OmniDimension numbers have a numeric id; a Sarvam number is its own id. */
const numberId = z.string().regex(/^(\d{1,20}|\+[1-9]\d{7,14})$/, 'Unknown phone number');
const providerId = z.enum(['omnidim', 'sarvam']);
const sarvamId = z.string().trim().min(1).max(200);
const ref = z.string().min(1).max(100);
const variables = z.record(z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])).default({});

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue?.path.join('.');
    throw createError(field ? `${field}: ${issue?.message}` : 'Invalid request', 400, 'VALIDATION_ERROR');
  }
  return result.data as z.output<S>;
}
const tenant = (req: Request): string => req.tenantId!;
const user = (req: Request): string => req.userId!;
const param = (req: Request, name: string): string => String(req.params[name]);

serviceRouter.get('/status', async (req, res) => {
  success(res, await account.status(tenant(req)));
});

serviceRouter.put('/provider', async (req, res) => {
  const apiKey = z.string().trim().min(8).max(500);
  const body = parse(
    z.discriminatedUnion('provider', [
      z.object({ provider: z.literal('omnidim'), api_key: apiKey }),
      z.object({ provider: z.literal('sarvam'), api_key: apiKey, org_id: sarvamId, workspace_id: sarvamId }),
    ]),
    { provider: 'omnidim', ...(req.body as object) },
  );
  if (body.provider === 'sarvam') {
    await account.sarvam.connect(tenant(req), {
      apiKey: body.api_key, orgId: body.org_id, workspaceId: body.workspace_id,
    });
  } else {
    await account.omnidim.connect(tenant(req), body.api_key);
  }
  success(res, await account.status(tenant(req)));
});

serviceRouter.delete('/provider', async (req, res) => {
  const key: ProviderKey = parse(providerId.default('omnidim'), req.query['provider']);
  success(res, await account.disconnect(tenant(req), key));
});

serviceRouter.get('/agents', async (req, res) => {
  success(res, await account.listAgents(tenant(req)));
});

serviceRouter.post('/agents/sync', async (req, res) => {
  const result = await account.omnidim.syncAgents(tenant(req), user(req));
  success(res, { ...result, agents: await account.listAgents(tenant(req)) });
});

const sarvamAgentSchema = z.object({
  app_id: sarvamId,
  version: z.number().int().min(1).max(1_000_000),
  name: z.string().trim().min(1).max(200),
  variables: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/)).max(50).default([]),
});

/** Adds a Sarvam agent, or changes one that has the same app_id. */
serviceRouter.post('/agents', async (req, res) => {
  const body = parse(sarvamAgentSchema, req.body);
  await account.sarvam.saveAgent(tenant(req), user(req), {
    appId: body.app_id, version: body.version, name: body.name, variables: body.variables,
  });
  success(res, await account.listAgents(tenant(req)), 201);
});

serviceRouter.delete('/agents/:id', async (req, res) => {
  await account.sarvam.removeAgent(tenant(req), parse(z.string().uuid(), param(req, 'id')));
  success(res, await account.listAgents(tenant(req)));
});

serviceRouter.get('/numbers', async (req, res) => {
  success(res, await account.listNumbers(tenant(req)));
});

/** Adds a Sarvam number, or changes the connection of one already added. */
serviceRouter.post('/numbers', async (req, res) => {
  const body = parse(
    z.object({ phone_number: phone, connection_id: sarvamId, name: z.string().trim().max(100).default('') }),
    req.body,
  );
  await account.sarvam.saveNumber(tenant(req), body);
  success(res, await account.listNumbers(tenant(req)), 201);
});

serviceRouter.delete('/numbers/:id', async (req, res) => {
  await account.sarvam.removeNumber(tenant(req), parse(phone, param(req, 'id')));
  success(res, await account.listNumbers(tenant(req)));
});

const sipSchema = z.object({
  phone_number: phone,
  sip_host: z.string().trim().regex(/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/, 'Enter only the host name or IP address'),
  sip_trunk_name: z.string().trim().min(1).max(100),
  name: z.string().trim().max(100).optional(),
  sip_port: z.number().int().min(1).max(65535).default(5060),
  sip_username: z.string().max(200).optional(),
  sip_password: z.string().max(200).optional(),
  sip_dial_prefix: z.string().max(20).optional(),
  sip_strip_country_code: z.boolean().optional(),
  sip_strip_plus: z.boolean().optional(),
});

serviceRouter.post('/numbers/import-sip', async (req, res) => {
  success(res, await account.omnidim.importSipNumber(tenant(req), parse(sipSchema, req.body)), 201);
});

serviceRouter.post('/numbers/:id/attach', async (req, res) => {
  const body = parse(
    z.object({ agent_id: z.string().uuid(), direction: z.enum(['inbound', 'outbound']) }),
    req.body,
  );
  const id = parse(z.string().regex(/^\d+$/, 'Only OmniDimension numbers can be attached here'), param(req, 'id'));
  success(res, await account.omnidim.attachNumber(tenant(req), id, body.agent_id, body.direction));
});

serviceRouter.post('/calls', async (req, res) => {
  const body = parse(
    z.object({
      external_ref: ref,
      agent_id: z.string().uuid(),
      phone,
      from_number_id: numberId.optional(),
      context: variables,
    }),
    req.body,
  );
  const call = await calls.start(tenant(req), user(req), {
    externalRef: body.external_ref,
    agentId: body.agent_id,
    phone: body.phone,
    fromNumberId: body.from_number_id,
    context: body.context,
  });
  success(res, serializeCall(call), 201);
});

serviceRouter.get('/calls', async (req, res) => {
  const query = parse(
    z.object({
      updated_since: z.string().datetime(),
      after_id: z.string().uuid().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
    }),
    req.query,
  );
  const rows = await calls.changedSince(tenant(req), new Date(query.updated_since), query.after_id, query.limit);
  success(res, rows.map(serializeCall));
});

serviceRouter.get('/calls/:id', async (req, res) => {
  success(res, serializeCall(await calls.find(tenant(req), param(req, 'id'))));
});

serviceRouter.get('/calls/:id/recording', async (req, res) => {
  const { stream, length } = await calls.recording(tenant(req), param(req, 'id'));
  res.setHeader('Content-Type', 'audio/wav');
  if (length) res.setHeader('Content-Length', length);
  await pipeline(stream, res).catch((err: unknown) => logger.warn({ err }, 'Recording stream stopped'));
});

serviceRouter.post('/campaigns', async (req, res) => {
  const body = parse(
    z.object({
      external_ref: ref,
      name: z.string().trim().min(1).max(150),
      agent_id: z.string().uuid(),
      from_number_id: numberId,
      concurrency: z.number().int().min(1).max(50).default(1),
      calling_hours: z
        .object({
          start: z.number().min(0).max(24),
          stop: z.number().min(0).max(24),
          timezone: z.string().refine((zone) => {
            try {
              return Boolean(new Intl.DateTimeFormat('en', { timeZone: zone }));
            } catch {
              return false;
            }
          }, 'Unknown timezone'),
        })
        .refine((hours) => hours.start < hours.stop, 'The start must be before the stop'),
      retry: z
        .object({ max_attempts: z.number().int().min(1).max(10), wait_hours: z.number().int().min(1).max(168) })
        .nullable()
        .default(null),
    }),
    req.body,
  );
  const campaign = await campaigns.create(tenant(req), user(req), {
    externalRef: body.external_ref,
    name: body.name,
    agentId: body.agent_id,
    fromNumberId: body.from_number_id,
    concurrency: body.concurrency,
    callingHours: body.calling_hours,
    retry: body.retry,
  });
  success(res, serializeCampaign(campaign), 201);
});

serviceRouter.get('/campaigns/:id', async (req, res) => {
  success(res, serializeCampaign(await campaigns.find(tenant(req), param(req, 'id'))));
});

serviceRouter.post('/campaigns/:id/contacts', async (req, res) => {
  const body = parse(
    z.object({
      contacts: z.array(z.object({ external_ref: ref, phone, variables })).min(1).max(1000),
    }),
    req.body,
  );
  const result = await campaigns.addContacts(
    tenant(req),
    param(req, 'id'),
    body.contacts.map((c) => ({ externalRef: c.external_ref, phone: c.phone, variables: c.variables })),
  );
  success(res, result);
});

for (const action of ['start', 'pause', 'resume', 'cancel'] as const) {
  serviceRouter.post(`/campaigns/:id/${action}`, async (req, res) => {
    success(res, serializeCampaign(await campaigns[action](tenant(req), param(req, 'id'))));
  });
}

serviceRouter.post('/campaigns/:id/sync', async (req, res) => {
  const campaign = await campaigns.find(tenant(req), param(req, 'id'));
  success(res, serializeCampaign(await campaigns.sync(campaign)));
});
