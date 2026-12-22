import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import jwt from 'jsonwebtoken';
import { configure, type FakeRequest, type FakeServer, SECRET } from './setup';

const TENANT = crypto.randomUUID();
const OTHER_TENANT = crypto.randomUUID();
const USER = crypto.randomUUID();
const PHONE = '+919800000001';

let omnidim: FakeServer;
let crm: FakeServer;
let server: Server;
let base: string;
let prisma: typeof import('../src/db/client').defaultPrismaClient;
let calls: InstanceType<typeof import('../src/service/serviceCall.service').ServiceCallService>;
let campaigns: InstanceType<typeof import('../src/service/serviceCampaign.service').ServiceCampaignService>;
let auth: typeof import('../src/service/service.auth');

/** Lines of the fake campaign, filled by add_contacts. */
let lines: Array<Record<string, any>> = [];
let liveStatus = 'draft';
let overrides: Array<[RegExp, (request: FakeRequest) => { status?: number; body?: unknown; hangUp?: boolean }]> = [];

function omnidimApi(request: FakeRequest) {
  const key = `${request.method} ${request.path.replace('/api/v1', '')}`;
  const override = overrides.find(([pattern]) => pattern.test(key));
  if (override) return override[1](request);
  if (request.headers.authorization !== 'Bearer tenant-api-key') {
    return { status: 401, body: { error: 'unauthorized', error_description: 'Invalid key' } };
  }
  const agent = { id: 77, name: 'Sales agent', welcome_message: false, is_active: true, bot_call_type: 'Outgoing' };
  if (key === 'GET /agents') return { body: { bots: [agent], total_records: 1 } };
  if (key === 'GET /agents/77') return { body: agent };
  if (key === 'GET /agents/77/post-call-actions') return { body: { actions: [] } };
  if (key === 'POST /agents/77/post-call-actions') return { status: 201, body: { action: { id: 5 }, applies_after_publish: false } };
  if (key === 'GET /phone_number/list') return { body: { total: 1, phone_numbers: [{ id: 9, phone_number: '+912000000000', name: 'Office' }] } };
  if (key === 'POST /calls/dispatch') return { body: { success: true, status: 'dispatched', requestId: 501 } };
  if (key === 'GET /calls/logs') return { body: { call_log_data: [] } };
  if (key === 'POST /calls/bulk_call/create') return { body: { status: 'success', id: 300 } };
  if (key === 'POST /calls/bulk_call/300/add_contacts') {
    const added = request.body['contacts'].map((contact: Record<string, any>) => {
      const line = { id: 1000 + lines.length, to_number: contact['to_number'], metadata: contact['metadata'], call_status: 'Pending' };
      lines.push(line);
      return { line_id: line.id, to_number: line.to_number };
    });
    return { body: { added, rejected: [] } };
  }
  if (key === 'POST /calls/bulk_call/300/start') {
    liveStatus = 'in_progress';
    return { body: { status: 'success' } };
  }
  if (key === 'PUT /calls/bulk_call/300/daily-time-control' || key === 'PUT /calls/bulk_call/300') return { body: { status: 'success' } };
  if (key === 'DELETE /calls/bulk_call/300') return { body: { status: 'success' } };
  if (key === 'GET /calls/bulk_call/300/lines') return { body: { records: lines, next_cursor: null } };
  if (key === 'GET /bulk-call/300/live-status') return { body: { campaign_status: liveStatus } };
  return { status: 404, body: { error: 'not_found' } };
}

function token(tenantId = TENANT, options: { secret?: string; expiresIn?: number; audience?: string } = {}): string {
  return jwt.sign({ tenant_id: tenantId, user_id: USER }, options.secret ?? SECRET, {
    issuer: 'digicrm',
    audience: options.audience ?? 'celiyovoice',
    expiresIn: options.expiresIn ?? 60,
  });
}

async function api(method: string, path: string, body?: unknown, bearer = token()) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: (await response.json()) as any };
}

async function connect(): Promise<string> {
  assert.equal((await api('PUT', '/service/v1/provider', { api_key: 'tenant-api-key' })).status, 200);
  const synced = await api('POST', '/service/v1/agents/sync');
  assert.equal(synced.status, 200, JSON.stringify(synced.json));
  return synced.json.data.agents[0].id;
}

const callInput = (agentId: string, ref = 'crm-1') => ({
  external_ref: ref,
  agent_id: agentId,
  phone: PHONE,
  from_number_id: '9',
  context: { name: 'Asha' },
});

const webhook = (callId: string, extra: Record<string, unknown> = {}) => ({
  call_id: 33302,
  call_request_id: 501,
  bot_id: 77,
  call_direction: 'outbound',
  to_number: PHONE,
  from_number: '+912000000000',
  call_status: 'completed',
  call_duration: 42,
  recording_url: 'https://rec.example.com/1.mp3',
  metadata: { celiyo_call_id: callId },
  call_report: { summary: 'Wants a demo', sentiment: 'Positive', full_conversation: 'Hello', extracted_variables: { budget: '5 lakh' } },
  ...extra,
});

before(async () => {
  ({ omnidim, crm } = await configure());
  prisma = (await import('../src/db/client')).defaultPrismaClient;
  auth = await import('../src/service/service.auth');
  const { ServiceCallService } = await import('../src/service/serviceCall.service');
  const { ServiceCampaignService } = await import('../src/service/serviceCampaign.service');
  calls = new ServiceCallService(prisma);
  campaigns = new ServiceCampaignService(prisma);
  const { createApp } = await import('../src/core/server');
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await prisma.webhookEvent.deleteMany();
  await prisma.call.deleteMany();
  await prisma.callCampaign.deleteMany();
  await prisma.agent.deleteMany();
  await prisma.providerCredential.deleteMany();
  overrides = [];
  lines = [];
  liveStatus = 'draft';
  omnidim.requests = [];
  omnidim.respond = omnidimApi;
  crm.requests = [];
});

after(async () => {
  server.close();
  omnidim.close();
  crm.close();
  await prisma.$disconnect();
});

describe('service token', () => {
  it('rejects a wrong secret, wrong audience, long life and missing token', async () => {
    for (const bad of [
      token(TENANT, { secret: 'another-secret-that-is-long-enough-too' }),
      token(TENANT, { audience: 'other' }),
      token(TENANT, { expiresIn: 86_400 }),
      '',
    ]) {
      assert.equal((await api('GET', '/service/v1/status', undefined, bad)).status, 401);
    }
  });
});

describe('connecting OmniDimension', () => {
  it('stores the key encrypted and only after OmniDimension accepts it', async () => {
    const refused = await api('PUT', '/service/v1/provider', { api_key: 'wrong-api-key' });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error.code, 'PROVIDER_AUTH');
    assert.equal(await prisma.providerCredential.count(), 0);

    await connect();
    const saved = await prisma.providerCredential.findFirstOrThrow();
    assert.ok(!saved.apiKey.includes('tenant-api-key'));
  });

  it('adds our webhook to the agent once', async () => {
    await connect();
    await api('POST', '/service/v1/agents/sync');
    const created = omnidim.sent('POST', /post-call-actions$/);
    assert.equal(created[0]!.body['url'], auth.tenantWebhookUrl(TENANT));
    assert.ok(created[0]!.body['trigger_call_statuses'].includes('no-answer'));
  });

  it('never uses the shared environment key for a tenant without its own', async () => {
    const response = await api('GET', '/service/v1/numbers');
    assert.equal(response.json.error.code, 'PROVIDER_NOT_CONNECTED');
    assert.equal(omnidim.requests.length, 0);
  });

  it('lists numbers and imports a SIP trunk', async () => {
    await connect();
    const numbers = await api('GET', '/service/v1/numbers');
    assert.deepEqual(numbers.json.data[0], { id: '9', phone_number: '+912000000000', name: 'Office', agent_name: null, provider: 'omnidim', carrier: null, connection_id: null });

    overrides = [[/^POST \/phone_number\/import\/sip$/, () => ({ body: { success: true, id: 12 } })]];
    const sip = { phone_number: '+918000000000', sip_host: 'sip.telecmi.example', sip_trunk_name: 'telecmi', sip_password: 'secret' };
    assert.equal((await api('POST', '/service/v1/numbers/import-sip', sip)).json.data.id, '12');
    assert.equal((await api('POST', '/service/v1/numbers/import-sip', { ...sip, sip_host: 'http://x/y' })).status, 400);
  });
});

describe('one call', () => {
  it('dials once even when the request is repeated', async () => {
    const agentId = await connect();
    const [first, second] = await Promise.all([
      api('POST', '/service/v1/calls', callInput(agentId)),
      api('POST', '/service/v1/calls', callInput(agentId)),
    ]);
    const third = await api('POST', '/service/v1/calls', callInput(agentId));
    assert.equal(first.json.data.id, second.json.data.id);
    assert.equal(first.json.data.id, third.json.data.id);
    assert.equal(third.json.data.status, 'ringing');
    const dispatched = omnidim.sent('POST', /dispatch$/);
    assert.equal(dispatched.length, 1);
    assert.deepEqual(dispatched[0]!.body, {
      agent_id: 77, to_number: PHONE, from_number_id: 9, call_context: { name: 'Asha' }, metadata: { celiyo_call_id: first.json.data.id },
    });
  });

  it('reports a refusal with the reason', async () => {
    const agentId = await connect();
    overrides = [[/dispatch$/, () => ({ status: 402, body: { error: 'payment_required', error_description: 'Not enough balance' } })]];
    const { json } = await api('POST', '/service/v1/calls', callInput(agentId));
    assert.equal(json.data.status, 'failed');
    assert.equal(json.data.failure_reason, 'OmniDimension: Not enough balance');
  });

  it('does not redial or claim failure when OmniDimension never answered, then finds the call', async () => {
    const agentId = await connect();
    overrides = [[/dispatch$/, () => ({ hangUp: true })]];
    const { json } = await api('POST', '/service/v1/calls', callInput(agentId));
    assert.equal(json.data.status, 'unconfirmed');
    await api('POST', '/service/v1/calls', callInput(agentId));
    assert.equal(omnidim.sent('POST', /dispatch$/).length, 1);

    overrides = [[/^GET \/calls\/logs$/, () => ({
      body: { call_log_data: [{ id: 8, call_status: 'completed', call_duration_in_seconds: 12, metadata: JSON.stringify({ celiyo_call_id: json.data.id }) }] },
    })]];
    await calls.reconcile(new Date(Date.now() + 5 * 60_000));
    const found = await api('GET', `/service/v1/calls/${json.data.id}`);
    assert.equal(found.json.data.status, 'completed');
    assert.equal(found.json.data.duration_seconds, 12);
    assert.equal(found.json.data.failure_reason, null);
  });

  it('refuses a number of another provider before saving anything', async () => {
    const agentId = await connect();
    const refused = await api('POST', '/service/v1/calls', { ...callInput(agentId), from_number_id: '+918041234567' });
    assert.equal(refused.json.error.code, 'NUMBER_REQUIRED');
    assert.equal(await prisma.call.count(), 0);
  });

  it('gives up on an unconfirmed call after 30 minutes', async () => {
    const agentId = await connect();
    overrides = [[/dispatch$/, () => ({ hangUp: true })]];
    const { json } = await api('POST', '/service/v1/calls', callInput(agentId));
    overrides = [];
    await calls.reconcile(new Date(Date.now() + 10 * 60_000));
    assert.equal((await api('GET', `/service/v1/calls/${json.data.id}`)).json.data.status, 'unconfirmed');
    await calls.reconcile(new Date(Date.now() + 40 * 60_000));
    assert.equal((await api('GET', `/service/v1/calls/${json.data.id}`)).json.data.status, 'failed');
  });

  it('is invisible to another tenant', async () => {
    const agentId = await connect();
    const { json } = await api('POST', '/service/v1/calls', callInput(agentId));
    assert.equal((await api('GET', `/service/v1/calls/${json.data.id}`, undefined, token(OTHER_TENANT))).status, 404);
    assert.equal((await api('POST', '/service/v1/calls', callInput(agentId), token(OTHER_TENANT))).status, 404);
  });
});

describe('webhooks', () => {
  async function started(): Promise<string> {
    const agentId = await connect();
    return (await api('POST', '/service/v1/calls', callInput(agentId))).json.data.id;
  }

  it('only accepts the tenant\'s own secret URL', async () => {
    const good = await api('POST', `/webhooks/omnidim/${TENANT}/${auth.webhookToken(TENANT)}`, { call_status: 'x' });
    assert.equal(good.status, 200);
    for (const bad of ['nope', auth.webhookToken(OTHER_TENANT)]) {
      assert.equal((await api('POST', `/webhooks/omnidim/${TENANT}/${bad}`, {})).status, 404);
    }
  });

  it('saves the result, and a repeat or a late failure changes nothing', async () => {
    const id = await started();
    await calls.handleWebhook(TENANT, webhook(id));
    const saved = (await api('GET', `/service/v1/calls/${id}`)).json.data;
    assert.equal(saved.outcome, 'answered');
    assert.equal(saved.duration_seconds, 42);
    assert.equal(saved.summary, 'Wants a demo');
    assert.deepEqual(saved.extracted_variables, { budget: '5 lakh' });

    await calls.handleWebhook(TENANT, webhook(id));
    await calls.handleWebhook(TENANT, webhook(id, { call_status: 'no-answer', call_report: {} }));
    assert.deepEqual((await api('GET', `/service/v1/calls/${id}`)).json.data, saved);
  });

  it('maps every ending OmniDimension can report', async () => {
    const id = await started();
    for (const [status, outcome] of [['voicemail_detected', 'voicemail'], ['no-answer', 'no_answer'], ['busy', 'busy'], ['failed', 'failed'], ['canceled', 'cancelled']]) {
      await prisma.call.update({ where: { id }, data: { status: 'RINGING', outcome: null } });
      await calls.handleWebhook(TENANT, webhook(id, { call_status: status, recording_url: false }));
      assert.equal((await prisma.call.findUniqueOrThrow({ where: { id } })).outcome, outcome);
    }
  });

  it('keeps a call open while OmniDimension will retry', async () => {
    const id = await started();
    await calls.handleWebhook(TENANT, webhook(id, { call_status: 'no-answer', retry: { will_retry: true }, retry_count: 0 }));
    assert.equal((await api('GET', `/service/v1/calls/${id}`)).json.data.status, 'retrying');
    await calls.handleWebhook(TENANT, webhook(id, { retry_count: 1 }));
    const done = (await api('GET', `/service/v1/calls/${id}`)).json.data;
    assert.equal(done.status, 'completed');
    assert.equal(done.attempts, 2);
  });

  it('cannot touch another tenant\'s call', async () => {
    const id = await started();
    assert.equal(await calls.handleWebhook(OTHER_TENANT, webhook(id)), null);
  });

  it('ignores a DigiCRM call on the shared SmartHR URL', async () => {
    const id = await started();
    const { PostCallService } = await import('../src/postCall/postCall.service');
    await new PostCallService(prisma).process('OMNIDIM', webhook(id));
    assert.equal((await prisma.call.findUniqueOrThrow({ where: { id } })).status, 'RINGING');
  });

  it('still records a SmartHR call on the shared URL', async () => {
    const agentId = await connect();
    const call = await prisma.call.create({
      data: { tenantId: TENANT, ownerUserId: USER, agentId, phone: PHONE, provider: 'OMNIDIM', status: 'RINGING', providerCallId: '501' },
    });
    const { PostCallService } = await import('../src/postCall/postCall.service');
    await new PostCallService(prisma).process('OMNIDIM', webhook('none'));
    const saved = await prisma.call.findUniqueOrThrow({ where: { id: call.id } });
    assert.equal(saved.status, 'COMPLETED');
    assert.equal(saved.duration, 42);
  });

  it('sends DigiCRM a signed event with the current state', async () => {
    const id = await started();
    await calls.handleWebhook(TENANT, webhook(id));
    const { deliverDigicrmEvent } = await import('../src/service/digicrmEvents');
    crm.requests = [];
    await deliverDigicrmEvent({ kind: 'call', id });
    const [event] = crm.requests;
    assert.equal(event!.body['call'].outcome, 'answered');
    assert.equal(event!.body['tenant_id'], TENANT);
    const timestamp = event!.headers['x-webhook-timestamp'];
    const expected = crypto.createHmac('sha256', SECRET).update(`${timestamp}.${event!.headers['x-raw-body']}`).digest('hex');
    assert.equal(event!.headers['x-webhook-signature'], expected);
    crm.respond = () => ({ status: 500 });
    await assert.rejects(deliverDigicrmEvent({ kind: 'call', id }));
    crm.respond = () => ({ status: 200 });
  });

  it('lists changes for the CRM to catch up', async () => {
    const id = await started();
    const since = new Date(Date.now() - 60_000).toISOString();
    const first = await api('GET', `/service/v1/calls?updated_since=${since}`);
    assert.equal(first.json.data.length, 1);
    const cursor = first.json.data[0].updated_at;
    assert.equal((await api('GET', `/service/v1/calls?updated_since=${cursor}&after_id=${id}`)).json.data.length, 0);
  });
});

describe('campaigns', () => {
  const allDay = { start: 0, stop: 24, timezone: 'Asia/Kolkata' };
  const contacts = [
    { external_ref: 'c1', phone: PHONE, variables: { name: 'Asha' } },
    { external_ref: 'c2', phone: '+919800000002', variables: { name: 'Ravi' } },
    { external_ref: 'c3', phone: PHONE, variables: {} },
  ];

  async function draft(hours = allDay): Promise<string> {
    const agent_id = await connect();
    const created = await api('POST', '/service/v1/campaigns', {
      external_ref: 'camp-1', name: 'Diwali offer', agent_id, from_number_id: '9', calling_hours: hours,
      retry: { max_attempts: 2, wait_hours: 26 },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    return created.json.data.id;
  }

  it('prepares a draft, sets hours before starting, and starts once', async () => {
    const id = await draft();
    const added = await api('POST', `/service/v1/campaigns/${id}/contacts`, { contacts });
    assert.equal(added.json.data.added, 2);
    assert.equal(added.json.data.rejected[0].external_ref, 'c3');
    const created = omnidim.sent('POST', /bulk_call\/create$/)[0]!.body;
    assert.equal(created['save_as_draft'], true);
    assert.deepEqual(created['retry_config'], {
      auto_retry: true, auto_retry_schedule: 'scheduled_time', retry_schedule_days: 1, retry_schedule_hours: 2, retry_limit: 2,
    });
    assert.equal(omnidim.sent('POST', /start$/).length, 0);

    assert.equal((await api('POST', `/service/v1/campaigns/${id}/start`)).json.data.status, 'running');
    await api('POST', `/service/v1/campaigns/${id}/start`);
    const order = omnidim.requests.map((r) => r.path).filter((p) => /start$|daily-time-control$/.test(p));
    assert.deepEqual(order.map((p) => p.split('/').pop()), ['daily-time-control', 'start']);
  });

  it('does not add a contact twice when the first answer was lost', async () => {
    const id = await draft();
    overrides = [[/add_contacts$/, (request) => {
      overrides = [];
      omnidimApi(request);
      return { hangUp: true };
    }]];
    assert.equal((await api('POST', `/service/v1/campaigns/${id}/contacts`, { contacts: contacts.slice(0, 2) })).status, 409);
    const again = await api('POST', `/service/v1/campaigns/${id}/contacts`, { contacts: contacts.slice(0, 2) });
    assert.equal(again.json.data.added, 2);
    assert.equal(lines.length, 2);
  });

  it('works when OmniDimension insists on a first contact', async () => {
    const id = await draft();
    overrides = [[/bulk_call\/create$/, (request) => {
      const [first] = request.body['contact_list'];
      if (!first) return { status: 400, body: { error: 'contact_list is required' } };
      lines.push({ id: 999, to_number: first.phone_number, call_status: 'Pending' });
      return { body: { id: 300 } };
    }]];
    const added = await api('POST', `/service/v1/campaigns/${id}/contacts`, { contacts: contacts.slice(0, 2) });
    assert.equal(added.json.data.added, 2);
    assert.equal(lines.length, 2);
  });

  it('does not start when hours cannot be set or it is outside them', async () => {
    const id = await draft();
    await api('POST', `/service/v1/campaigns/${id}/contacts`, { contacts });
    overrides = [[/daily-time-control$/, () => ({ status: 400, body: { error: 'nope' } })]];
    assert.equal((await api('POST', `/service/v1/campaigns/${id}/start`)).status, 409);
    overrides = [];
    const { isWithinCallingHours } = await import('../src/service/serviceCampaign.service');
    const nineToNine = { start: 9, stop: 21, timezone: 'Asia/Kolkata' };
    assert.equal(isWithinCallingHours(nineToNine, new Date('2026-12-22T03:29:00Z')), false);
    assert.equal(isWithinCallingHours(nineToNine, new Date('2026-12-22T03:30:00Z')), true);
    assert.equal(isWithinCallingHours(nineToNine, new Date('2026-12-22T15:30:00Z')), false);
    assert.equal(omnidim.sent('POST', /start$/).length, 0);
  });

  it('reads results from the campaign and completes it', async () => {
    const id = await draft();
    await api('POST', `/service/v1/campaigns/${id}/contacts`, { contacts });
    await api('POST', `/service/v1/campaigns/${id}/start`);
    lines[0]!['call_status'] = 'completed';
    lines[0]!['call'] = { recording_id: 70, duration_seconds: 30, recording_url: 'https://rec.example.com/70.mp3' };
    lines[1]!['call_status'] = 'no-answer';
    liveStatus = 'completed';
    overrides = [[/logs\/70$/, () => ({ body: { call_log_data: [{ id: 70, call_status: 'completed', call_conversation: 'Hi there' }] } })]];
    await campaigns.syncOpenCampaigns();
    const rows = await prisma.call.findMany({ where: { campaignId: id }, orderBy: { externalRef: 'asc' } });
    assert.deepEqual(rows.map((row) => row.outcome), ['answered', 'no_answer']);
    assert.equal(rows[0]!.transcript, 'Hi there');
    assert.equal(rows[0]!.duration, 30);
    assert.equal((await api('GET', `/service/v1/campaigns/${id}`)).json.data.status, 'completed');
  });

  it('pauses without waking up tomorrow, and cancels what is left', async () => {
    const id = await draft();
    await api('POST', `/service/v1/campaigns/${id}/contacts`, { contacts });
    await api('POST', `/service/v1/campaigns/${id}/start`);
    assert.equal((await api('POST', `/service/v1/campaigns/${id}/pause`)).json.data.status, 'paused');
    const control = omnidim.sent('PUT', /daily-time-control$/).at(-1)!.body;
    assert.equal(control['enable_daily_auto_start'], false);
    overrides = [[/^DELETE/, () => ({ status: 400, body: { error: 'cannot cancel' } })]];
    assert.equal((await api('POST', `/service/v1/campaigns/${id}/cancel`)).json.data.status, 'cancelled');
    assert.equal(await prisma.call.count({ where: { campaignId: id, status: 'CANCELLED' } }), 2);
    assert.equal((await api('POST', `/service/v1/campaigns/${id}/resume`)).status, 409);
  });
});

describe('agent text', () => {
  it('sends imported instructions back in the same sections', async () => {
    const { toContextBreakdown } = await import('../src/providers/omnidim/omnidim.mapper');
    assert.deepEqual(toContextBreakdown('## Role\nSell\n\n## Rules\nBe kind').map((s) => [s.title, s.body]), [['Role', 'Sell'], ['Rules', 'Be kind']]);
    assert.deepEqual(toContextBreakdown('Just talk').map((s) => s.title), ['Instructions']);
  });
});
