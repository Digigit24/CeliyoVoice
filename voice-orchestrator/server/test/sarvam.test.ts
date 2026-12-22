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
const NUMBER = '+918041234567';
const CONNECTION = { provider: 'sarvam', api_key: 'sarvam-key', org_id: 'org-1', workspace_id: 'ws-1' };

type Reply = { status?: number; body?: unknown; hangUp?: boolean };

let omnidim: FakeServer;
let sarvam: FakeServer;
let crm: FakeServer;
let server: Server;
let base: string;
let prisma: typeof import('../src/db/client').defaultPrismaClient;
let calls: InstanceType<typeof import('../src/service/serviceCall.service').ServiceCallService>;
let campaigns: InstanceType<typeof import('../src/service/serviceCampaign.service').ServiceCampaignService>;
let auth: typeof import('../src/service/service.auth');

let campaignStatus = 'scheduled';
let cohorts: Array<{ cohort_id: string; name: string; users: Array<Record<string, any>> }> = [];
let attempts: Array<Record<string, unknown>> = [];
let overrides: Array<[RegExp, (request: FakeRequest) => Reply]> = [];

function sarvamApi(request: FakeRequest): Reply {
  const key = `${request.method} ${request.path.replace('/api', '')}`;
  const override = overrides.find(([pattern]) => pattern.test(key));
  if (override) return override[1](request);
  if (request.headers['x-api-key'] !== 'sarvam-key') return { status: 401, body: { detail: 'Invalid key' } };
  if (/^(GET|POST|PUT) \/(scheduling|outbounds)\/v1\//.test(key) && !key.includes('/orgs/org-1/workspaces/ws-1/')) {
    return { status: 403, body: { detail: 'No access' } };
  }
  const path = key.replace(/\/v1\/(orgs\/org-1\/workspaces\/ws-1|org-1\/ws-1)/, '');
  if (path === 'GET /scheduling/campaigns') return { body: { items: [], total: 0 } };
  if (path === 'POST /scheduling/campaigns') return { body: { campaign_id: 'camp-9', status: 'scheduled' } };
  if (path === 'GET /scheduling/campaigns/camp-9') return { body: { campaign_id: 'camp-9', status: campaignStatus } };
  if (path === 'PUT /scheduling/campaigns/camp-9/status') return { body: { campaign_id: 'camp-9', status: campaignStatus } };
  if (path === 'GET /scheduling/campaigns/camp-9/cohorts') return { body: { items: cohorts } };
  if (path === 'POST /scheduling/campaigns/camp-9/cohorts/stream') {
    const cohort = { cohort_id: `coh-${cohorts.length + 1}`, name: request.body['name'], users: request.body['users'] };
    cohorts.push(cohort);
    return { body: { cohort_id: cohort.cohort_id, name: cohort.name, status: 'processing' } };
  }
  if (path === 'POST /outbounds/outbounds') return { body: { attempt_id: 'att-1' } };
  if (path === 'GET /analytics/sales-agent/attempts') return { body: { items: attempts, total: attempts.length } };
  if (path === 'GET /analytics/sales-agent/transcripts/20261222%2Fabc') {
    return { body: { messages: [{ role: 'assistant', content: 'Namaste' }, { role: 'user', content: 'Haan boliye' }] } };
  }
  if (path === 'GET /analytics/sales-agent/recordings/20261222%2Fabc') return { body: Buffer.from('RIFF-audio') };
  return { status: 404, body: { detail: 'not found' } };
}

function token(tenantId = TENANT): string {
  return jwt.sign({ tenant_id: tenantId, user_id: USER }, SECRET, { issuer: 'digicrm', audience: 'celiyovoice', expiresIn: 60 });
}

async function api(method: string, path: string, body?: unknown, bearer = token()) {
  const response = await fetch(`${base}/service/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: (await response.json()) as any };
}

async function connect(): Promise<string> {
  assert.equal((await api('PUT', '/provider', CONNECTION)).status, 200);
  const number = await api('POST', '/numbers', { phone_number: NUMBER, connection_id: 'conn-1', name: 'Office' });
  assert.equal(number.status, 201, JSON.stringify(number.json));
  const agents = await api('POST', '/agents', { app_id: 'sales-agent', version: 3, name: 'Sales', variables: ['customer_name'] });
  assert.equal(agents.status, 201, JSON.stringify(agents.json));
  return agents.json.data[0].id;
}

const callInput = (agentId: string) => ({
  external_ref: 'crm-1', agent_id: agentId, phone: PHONE, from_number_id: NUMBER,
  context: { customer_name: 'Asha', company: 'Asha Traders' },
});

const attempt = (extra: Record<string, unknown> = {}) => ({
  attempt_id: 'att-1', interaction_id: '20261222/abc', user_contact: PHONE, connectivity_status: 'connected',
  failure_reason: 'NO_FAILURE_REASON', ended_by: 'USER_ENDS', next_action_status: 'UNKNOWN', duration_in_seconds: 31.4,
  attempted_at: new Date().toISOString().slice(0, 19), start_datetime: '2026-12-22T07:00:00', end_datetime: '2026-12-22T07:00:31',
  retry_attempt: 1, campaign_id: null, bot_contact_identifier: NUMBER,
  agent_variables: { customer_name: 'Asha', budget: '5 lakh' }, ...extra,
});

before(async () => {
  ({ omnidim, sarvam, crm } = await configure());
  prisma = (await import('../src/db/client')).defaultPrismaClient;
  auth = await import('../src/service/service.auth');
  calls = new (await import('../src/service/serviceCall.service')).ServiceCallService(prisma);
  campaigns = new (await import('../src/service/serviceCampaign.service')).ServiceCampaignService(prisma);
  server = (await import('../src/core/server')).createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await prisma.webhookEvent.deleteMany();
  await prisma.call.deleteMany();
  await prisma.callCampaign.deleteMany();
  await prisma.agent.deleteMany();
  await prisma.providerCredential.deleteMany();
  overrides = [];
  cohorts = [];
  attempts = [];
  campaignStatus = 'scheduled';
  sarvam.requests = [];
  sarvam.respond = sarvamApi;
});

after(async () => {
  server.close();
  for (const fake of [omnidim, sarvam, crm]) fake.close();
  await prisma.$disconnect();
});

describe('connecting Sarvam', () => {
  it('saves the account only after Sarvam accepts the key and both ids', async () => {
    for (const wrong of [{ api_key: 'wrong-sarvam-key' }, { org_id: 'org-2' }]) {
      const refused = await api('PUT', '/provider', { ...CONNECTION, ...wrong });
      assert.equal(refused.status, 409);
      assert.equal(refused.json.error.code, 'PROVIDER_AUTH');
    }
    assert.equal((await api('PUT', '/provider', { provider: 'sarvam', api_key: 'sarvam-key' })).status, 400);
    assert.equal(await prisma.providerCredential.count(), 0);

    const { data } = (await api('PUT', '/provider', CONNECTION)).json;
    assert.deepEqual(data.providers.map((p: any) => [p.id, p.connected]), [['omnidim', false], ['sarvam', true]]);
    assert.ok(!(await prisma.providerCredential.findFirstOrThrow()).apiKey.includes('sarvam-key'));
  });

  it('works next to OmniDimension, and disconnecting one keeps the other', async () => {
    await connect();
    omnidim.respond = (request) =>
      request.path.endsWith('/phone_number/list') ? { status: 500, body: {} } : { body: { bots: [], total_records: 0 } };
    await api('PUT', '/provider', { api_key: 'tenant-api-key' });
    assert.deepEqual((await api('GET', '/numbers')).json.data.map((n: any) => n.id), [NUMBER]);
    const { data } = (await api('DELETE', '/provider?provider=sarvam')).json;
    assert.deepEqual(data.providers.map((p: any) => p.connected), [true, false]);
    assert.deepEqual((await api('GET', '/agents')).json.data, []);
  });

  it('keeps agents and numbers for a new key, but not for another workspace', async () => {
    await connect();
    await api('PUT', '/provider', CONNECTION);
    assert.equal((await api('GET', '/numbers')).json.data.length, 1);
    assert.equal((await api('GET', '/agents')).json.data.length, 1);
    overrides = [[/^GET .*ws-2\/campaigns$/, () => ({ body: { items: [] } })]];
    await api('PUT', '/provider', { ...CONNECTION, workspace_id: 'ws-2' });
    assert.equal((await api('GET', '/numbers')).json.data.length, 0);
    assert.equal((await api('GET', '/agents')).json.data.length, 0);
  });

  it('changes and removes agents and numbers', async () => {
    const id = await connect();
    const changed = await api('POST', '/agents', { app_id: 'sales-agent', version: 4, name: 'Sales 2', variables: [] });
    assert.deepEqual([changed.json.data[0].id, changed.json.data[0].version, changed.json.data[0].name], [id, 4, 'Sales 2']);
    assert.equal((await api('DELETE', `/agents/${id}`, undefined, token(OTHER_TENANT))).status, 404);
    assert.deepEqual((await api('DELETE', `/agents/${id}`)).json.data, []);
    assert.deepEqual((await api('DELETE', `/numbers/${encodeURIComponent(NUMBER)}`)).json.data, []);
  });
});

describe('one Sarvam call', () => {
  it('dials once with only the variables the agent has', async () => {
    const agentId = await connect();
    const [first] = await Promise.all([api('POST', '/calls', callInput(agentId)), api('POST', '/calls', callInput(agentId))]);
    const dialled = sarvam.sent('POST', /\/outbounds$/);
    assert.equal(dialled.length, 1);
    assert.deepEqual(dialled[0]!.body, {
      app_config: {
        app_id: 'sales-agent', app_version: 3,
        connection_config: { connection_id: 'conn-1', agent_phone_number: NUMBER },
        agent_variables: { customer_name: 'Asha' },
      },
      user_config: { user_phone_number: PHONE },
      webhook_config: { url: auth.tenantWebhookUrl(TENANT, 'sarvam'), metadata: { celiyo_call_id: first.json.data.id } },
    });
    assert.equal(first.json.data.provider, 'sarvam');
  });

  it('reports a refusal, and asks for a number before saving anything', async () => {
    const agentId = await connect();
    overrides = [[/\/outbounds$/, () => ({ status: 422, body: { detail: [{ loc: ['body', 'app_version'], msg: 'Unknown version' }] } })]];
    const { json } = await api('POST', '/calls', callInput(agentId));
    assert.equal(json.data.status, 'failed');
    assert.equal(json.data.failure_reason, 'Sarvam: app_version: Unknown version');
    await api('DELETE', `/numbers/${encodeURIComponent(NUMBER)}`);
    const refused = await api('POST', '/calls', { ...callInput(agentId), external_ref: 'crm-2' });
    assert.equal(refused.json.error.code, 'NUMBER_REQUIRED');
    assert.equal(await prisma.call.count(), 1);
  });

  it('saves the webhook result, once', async () => {
    const agentId = await connect();
    const { id } = (await api('POST', '/calls', callInput(agentId))).json.data;
    const payload = {
      attempt_id: 'att-1', status: 'connected', duration: 16.83, interaction_id: '20261222/abc', failure_reason: null,
      channel_info: { agent_phone_number: NUMBER }, final_agent_variables: { customer_name: 'Asha', budget: '5 lakh' },
      webhook_config: { url: 'x', metadata: { celiyo_call_id: id } },
      interaction_transcript: [{ role: 'agent', en_text: 'Hello' }, { role: 'user', en_text: 'Yes' }],
    };
    assert.equal(await calls.handleWebhook(OTHER_TENANT, payload, 'SARVAM'), null);
    await calls.handleWebhook(TENANT, payload, 'SARVAM');
    const saved = (await api('GET', `/calls/${id}`)).json.data;
    assert.deepEqual(
      [saved.outcome, saved.duration_seconds, saved.transcript, saved.extracted_variables, saved.has_recording, saved.recording_url],
      ['answered', 17, 'Agent: Hello\nCustomer: Yes', { budget: '5 lakh' }, true, null],
    );
    await calls.handleWebhook(TENANT, { ...payload, status: 'no_answer' }, 'SARVAM');
    assert.deepEqual((await api('GET', `/calls/${id}`)).json.data, saved);
  });

  it('accepts webhooks only on the tenant\'s own Sarvam URL', async () => {
    const post = (path: string) => fetch(`${base}/webhooks/sarvam/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"attempt_id":"x"}',
    }).then((response) => response.status);
    assert.equal(await post(`${TENANT}/${auth.webhookToken(TENANT, 'sarvam')}`), 200);
    assert.equal(await post(`${TENANT}/${auth.webhookToken(TENANT)}`), 404);
    assert.equal(await post(`${OTHER_TENANT}/${auth.webhookToken(TENANT, 'sarvam')}`), 404);
  });

  it('finds a call whose answer was lost in the report, without dialling again', async () => {
    const agentId = await connect();
    overrides = [[/\/outbounds$/, () => ({ hangUp: true })]];
    const { data } = (await api('POST', '/calls', callInput(agentId))).json;
    assert.equal(data.status, 'unconfirmed');
    attempts = [attempt({ attempt_id: 'other', user_contact: '+919811111111' }), attempt()];
    await calls.reconcile(new Date(Date.now() + 4 * 60_000));
    const found = (await api('GET', `/calls/${data.id}`)).json.data;
    assert.deepEqual(
      [found.status, found.duration_seconds, found.transcript, found.failure_reason],
      ['completed', 31, 'Agent: Namaste\nCustomer: Haan boliye', null],
    );
    assert.equal(sarvam.sent('POST', /\/outbounds$/).length, 1);
  });

  it('gives up on a call Sarvam does not know after 30 minutes', async () => {
    const agentId = await connect();
    overrides = [[/\/outbounds$/, () => ({ hangUp: true })]];
    const { id } = (await api('POST', '/calls', callInput(agentId))).json.data;
    await calls.reconcile(new Date(Date.now() + 40 * 60_000));
    const { failure_reason: reason } = (await api('GET', `/calls/${id}`)).json.data;
    assert.equal(reason, 'Sarvam has no record of this call, so it was not placed.');
  });

  it('streams the recording to its own tenant only', async () => {
    const agentId = await connect();
    const { id } = (await api('POST', '/calls', callInput(agentId))).json.data;
    assert.equal((await api('GET', `/calls/${id}/recording`)).status, 404);
    await prisma.call.update({ where: { id }, data: { providerLogId: '20261222/abc' } });
    const response = await fetch(`${base}/service/v1/calls/${id}/recording`, { headers: { authorization: `Bearer ${token()}` } });
    assert.equal(response.headers.get('content-type'), 'audio/wav');
    assert.equal(await response.text(), 'RIFF-audio');
    assert.equal((await api('GET', `/calls/${id}/recording`, undefined, token(OTHER_TENANT))).status, 404);
  });
});

describe('Sarvam campaigns', () => {
  const allDay = { start: 0, stop: 24, timezone: 'Asia/Kolkata' };
  const contacts = [
    { external_ref: 'c1', phone: PHONE, variables: { customer_name: 'Asha', company: 'X' } },
    { external_ref: 'c2', phone: '+919800000002', variables: { customer_name: 'Ravi' } },
  ];
  const later = (minutes: number) => prisma.callCampaign.updateMany({ data: { startedAt: new Date(Date.now() - minutes * 60_000) } });
  const status = async (id: string) => (await api('GET', `/campaigns/${id}`)).json.data;

  async function draft(): Promise<string> {
    const agent_id = await connect();
    const created = await api('POST', '/campaigns', {
      external_ref: 'camp-1', name: 'Diwali offer (50% off!)', agent_id, from_number_id: NUMBER, concurrency: 12,
      calling_hours: allDay, retry: { max_attempts: 2, wait_hours: 4 },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const { id } = created.json.data;
    assert.equal((await api('POST', `/campaigns/${id}/contacts`, { contacts })).json.data.added, 2);
    return id;
  }

  it('sends nothing before the start, then starts once', async () => {
    const id = await draft();
    assert.equal(sarvam.sent('POST', /./).length, 0);
    await Promise.all([api('POST', `/campaigns/${id}/start`), api('POST', `/campaigns/${id}/start`)]);
    assert.equal((await status(id)).status, 'running');
    const created = sarvam.sent('POST', /\/campaigns$/);
    assert.equal(created.length, 1);
    const body = created[0]!.body;
    assert.match(body['name'], /^Diwali offer 50 off [0-9a-f]{8}$/);
    assert.deepEqual(body['allowed_schedule'].allowed_start_time + '-' + body['allowed_schedule'].allowed_end_time, '00:00-23:59');
    assert.equal(body['app_config'].retry_config.max_retries, 2);
    assert.equal(body['app_config'].retry_config.retry_interval_minutes, 240);
    assert.equal(body['app_config'].attempts_per_second, 0.2);
    assert.deepEqual(body['app_config'].connection_configs, [{ connection_id: 'conn-1', phone_numbers: [NUMBER], weight: 1 }]);
    assert.ok(new Date(body['start_timestamp']).getTime() > Date.now() + 2 * 60_000);
    assert.equal(cohorts.length, 1);
    assert.deepEqual(cohorts[0]!.users.map((u) => JSON.stringify(u['app_variables'])).sort(), ['{"customer_name":"Asha"}', '{"customer_name":"Ravi"}']);
  });

  it('goes back to a draft when Sarvam refuses, and can be started again', async () => {
    const id = await draft();
    overrides = [[/cohorts\/stream$/, () => ({ status: 422, body: { detail: 'Unknown variable customer_name' } })]];
    const refused = await api('POST', `/campaigns/${id}/start`);
    assert.equal(refused.status, 409);
    assert.match(refused.json.error.message, /Unknown variable/);
    assert.equal((await status(id)).status, 'draft');
    assert.deepEqual(sarvam.sent('PUT', /camp-9\/status$/).map((r) => r.body['action']), ['cancel']);
    overrides = [];
    assert.equal((await api('POST', `/campaigns/${id}/start`)).json.data.status, 'running');
    assert.equal(cohorts.length, 1);
  });

  it('never sends a batch twice when its answer was lost, even after results came in', async () => {
    const id = await draft();
    overrides = [[/cohorts\/stream$/, (request) => {
      overrides = [];
      sarvamApi(request);
      return { hangUp: true };
    }]];
    assert.equal((await api('POST', `/campaigns/${id}/start`)).json.data.status, 'running');
    const [first] = cohorts[0]!.users;
    await calls.handleWebhook(TENANT, {
      campaign_id: 'camp-9', attempt_id: 'a1', user_identifier: first!['user_identifier'], completion_status: 'completed',
      connectivity_status: 'connected', next_action_status: null, retry_attempt: 0, duration: 5,
    }, 'SARVAM');
    await later(6);
    await campaigns.syncOpenCampaigns();
    assert.equal(cohorts.length, 1);
    assert.equal(await prisma.call.count({ where: { providerLineId: 'coh-1' } }), 2);
  });

  it('sends a batch that never arrived', async () => {
    const id = await draft();
    overrides = [[/cohorts\/stream$/, () => ({ hangUp: true })]];
    const started = await api('POST', `/campaigns/${id}/start`);
    assert.match(started.json.data.error, /Trying again/);
    overrides = [];
    await campaigns.syncOpenCampaigns();
    assert.equal(cohorts.length, 0, 'the start may still be running');
    await later(6);
    await campaigns.syncOpenCampaigns();
    assert.equal(cohorts[0]!.users.length, 2);
  });

  it('reopens a campaign whose start was interrupted before Sarvam had it', async () => {
    const id = await draft();
    await prisma.callCampaign.update({ where: { id }, data: { status: 'RUNNING', startedAt: new Date() } });
    await campaigns.syncOpenCampaigns();
    assert.equal((await status(id)).status, 'running');
    await later(6);
    await campaigns.syncOpenCampaigns();
    assert.equal((await status(id)).status, 'draft');
  });

  it('records retries and results from webhooks and the report, then completes', async () => {
    const id = await draft();
    await api('POST', `/campaigns/${id}/start`);
    const [asha, ravi] = cohorts[0]!.users.map((user) => user['user_identifier'] as string);
    await calls.handleWebhook(TENANT, {
      campaign_id: 'camp-9', attempt_id: 'a1', user_identifier: asha, completion_status: 'failed',
      connectivity_status: 'no_answer', next_action_status: 'retry', retry_attempt: 0,
    }, 'SARVAM');
    assert.equal((await api('GET', `/calls/${asha}`)).json.data.status, 'retrying');
    attempts = [
      attempt({ attempt_id: 'a1', user_identifier: asha, connectivity_status: 'no_answer', next_action_status: 'retry', campaign_id: 'camp-9', interaction_id: null, end_datetime: null }),
      attempt({ attempt_id: 'a2', user_identifier: asha, retry_attempt: 2, campaign_id: 'camp-9' }),
    ];
    campaignStatus = 'ended';
    await campaigns.syncOpenCampaigns();
    const answered = (await api('GET', `/calls/${asha}`)).json.data;
    assert.deepEqual([answered.status, answered.attempts, answered.transcript?.slice(0, 14)], ['completed', 2, 'Agent: Namaste']);
    assert.equal((await api('GET', `/calls/${ravi}`)).json.data.outcome, 'skipped');
    assert.equal((await status(id)).status, 'completed');
    const query = sarvam.sent('GET', /attempts$/)[0]!.query;
    assert.deepEqual(JSON.parse(query.get('filter_conditions')!), [{ field: 'campaign_id', operator: 'equals', value: 'camp-9' }]);
  });

  it('pauses, resumes and cancels, and explains the first minutes', async () => {
    const id = await draft();
    await api('POST', `/campaigns/${id}/start`);
    overrides = [[/^PUT .*status$/, () => ({ status: 422, body: { detail: 'Campaign is not active' } })]];
    const early = await api('POST', `/campaigns/${id}/pause`);
    assert.equal(early.json.error.code, 'CAMPAIGN_STARTING');
    overrides = [];
    campaignStatus = 'active';
    assert.equal((await api('POST', `/campaigns/${id}/pause`)).json.data.status, 'paused');
    assert.equal((await api('POST', `/campaigns/${id}/resume`)).json.data.status, 'running');
    assert.equal((await api('POST', `/campaigns/${id}/cancel`)).json.data.status, 'cancelled');
    assert.deepEqual(sarvam.sent('PUT', /status$/).map((r) => r.body['action']), ['pause', 'pause', 'resume', 'cancel']);
    assert.equal(await prisma.call.count({ where: { campaignId: id, status: 'CANCELLED' } }), 2);
  });

  it('cancels a draft without asking Sarvam', async () => {
    const id = await draft();
    assert.equal((await api('POST', `/campaigns/${id}/cancel`)).json.data.status, 'cancelled');
    assert.equal(sarvam.sent('PUT', /./).length, 0);
  });
});
