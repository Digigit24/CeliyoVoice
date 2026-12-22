import { Router, type Request } from 'express';
import { z } from 'zod';
import { createError } from '../api/middleware/errorHandler';
import { serviceRateLimiter } from '../api/middleware/rateLimiter';
import { defaultPrismaClient as prisma } from '../db/client';
import { success } from '../utils/apiResponse';
import { OmnidimAccountService } from './omnidimAccount';
import { serviceAuth } from './service.auth';
import { serializeCall, ServiceCallService } from './serviceCall.service';
import { serializeCampaign, ServiceCampaignService } from './serviceCampaign.service';

/** The API DigiCRM's backend uses. Every route is scoped to the tenant named in the signed token. */
export const serviceRouter = Router();
serviceRouter.use(serviceAuth, serviceRateLimiter);

const account = new OmnidimAccountService(prisma);
const calls = new ServiceCallService(prisma);
const campaigns = new ServiceCampaignService(prisma);

const phone = z.string().regex(/^\+[1-9]\d{7,14}$/, 'Phone must be in international format, for example +919876543210');
const numericId = z.string().regex(/^\d+$/, 'Unknown phone number');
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
  const body = parse(z.object({ api_key: z.string().trim().min(8).max(500) }), req.body);
  success(res, await account.connect(tenant(req), body.api_key));
});

serviceRouter.delete('/provider', async (req, res) => {
  success(res, await account.disconnect(tenant(req)));
});

serviceRouter.get('/agents', async (req, res) => {
  success(res, await account.listAgents(tenant(req)));
});

serviceRouter.post('/agents/sync', async (req, res) => {
  success(res, await account.syncAgents(tenant(req), user(req)));
});

serviceRouter.get('/numbers', async (req, res) => {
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
  success(res, await account.importSipNumber(tenant(req), parse(sipSchema, req.body)), 201);
});

serviceRouter.post('/numbers/:id/attach', async (req, res) => {
  const body = parse(
    z.object({ agent_id: z.string().uuid(), direction: z.enum(['inbound', 'outbound']) }),
    req.body,
  );
  const id = parse(numericId, param(req, 'id'));
  success(res, await account.attachNumber(tenant(req), id, body.agent_id, body.direction));
});

serviceRouter.post('/calls', async (req, res) => {
  const body = parse(
    z.object({
      external_ref: ref,
      agent_id: z.string().uuid(),
      phone,
      from_number_id: numericId.optional(),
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

serviceRouter.post('/campaigns', async (req, res) => {
  const body = parse(
    z.object({
      external_ref: ref,
      name: z.string().trim().min(1).max(150),
      agent_id: z.string().uuid(),
      from_number_id: numericId,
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
