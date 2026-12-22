import type { Agent, Call, PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import {
  ATTEMPTS_PAGE, type SarvamAttempt, type SarvamService, type SarvamWebhookConfig,
} from '../providers/sarvam/sarvam.service';
import { logger } from '../utils/logger';
import { SarvamAccountService, sarvamAgent } from './sarvamAccount';
import { tenantWebhookUrl } from './service.auth';
import type { CallResult, Outcome, ServiceCallService } from './serviceCall.service';

type Json = Record<string, unknown>;

/** Sarvam keeps no copy of what we sent, so the variables stay on the call until it is dialled. */
export function storedVariables(call: Pick<Call, 'metadata'>): Record<string, string> {
  return ((call.metadata ?? {}) as { variables?: Record<string, string> }).variables ?? {};
}

export function sarvamVariables(agent: Agent, values: Json): Record<string, string> {
  return Object.fromEntries(
    sarvamAgent(agent).variables.flatMap((name) => (values[name] == null ? [] : [[name, String(values[name])]])),
  );
}

export function sarvamWebhook(tenantId: string, metadata?: Record<string, string>): { webhook_config?: SarvamWebhookConfig } {
  const url = tenantWebhookUrl(tenantId, 'sarvam');
  return url ? { webhook_config: { url, ...(metadata ? { metadata } : {}) } } : {};
}

/** Everything that can be refused is checked here, before the call row exists. */
export async function prepareSarvamCall(
  prisma: PrismaClient,
  agent: Agent,
  input: { phone: string; fromNumberId?: string; context: Json },
): Promise<{ variables: Record<string, string>; dial: (callId: string) => Promise<string | null> }> {
  const account = new SarvamAccountService(prisma);
  const [sarvam, number] = await Promise.all([
    account.client(agent.tenantId), account.requireNumber(agent.tenantId, input.fromNumberId),
  ]);
  const { appId, version } = sarvamAgent(agent);
  const variables = sarvamVariables(agent, input.context);
  return {
    variables,
    dial: async (callId) => {
      const response = await sarvam.createOutbound({
        app_config: {
          app_id: appId,
          app_version: version,
          connection_config: { connection_id: number.connection_id, agent_phone_number: number.phone_number },
          agent_variables: variables,
        },
        user_config: { user_phone_number: input.phone },
        ...sarvamWebhook(agent.tenantId, { celiyo_call_id: callId }),
      });
      return response.attempt_id ?? null;
    },
  };
}

// ── Results ──────────────────────────────────────────────────────────────────

const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const object = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

/** Sarvam's reports use UTC without an offset, its webhooks full ISO times. */
function utcDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T?/.test(value)) return undefined;
  const iso = value.trim().replace(' ', 'T');
  const date = new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function sarvamOutcome(status: unknown, endedBy?: unknown): Outcome | null {
  const outcomes: Record<string, Outcome> = {
    connected: endedBy === 'VOICEMAIL' ? 'voicemail' : 'answered', busy: 'busy', no_answer: 'no_answer', failed: 'failed',
  };
  return outcomes[String(status ?? '').toLowerCase()] ?? null;
}

const willRetry = (next: unknown): boolean => /retry|reschedule/i.test(String(next ?? ''));

const failure = (reason: unknown): { failureReason?: string } => {
  const value = text(reason);
  return value && value !== 'NO_FAILURE_REASON' ? { failureReason: value } : {};
};

function transcriptText(turns: unknown): string | undefined {
  if (!Array.isArray(turns)) return undefined;
  const lines = turns.flatMap((turn) => {
    const { role, en_text: english, content } = object(turn);
    const said = text(english) ?? text(content);
    return said ? [`${role === 'user' ? 'Customer' : 'Agent'}: ${said}`] : [];
  });
  return lines.length ? lines.join('\n') : undefined;
}

/** Sarvam returns every agent variable. What we sent ourselves is not something the customer told us. */
function learned(call: Pick<Call, 'metadata'>, variables: unknown): Json {
  const sent = storedVariables(call);
  return Object.fromEntries(
    Object.entries(object(variables)).filter(([name, value]) => value !== null && value !== '' && sent[name] !== value),
  );
}

/** Both webhook shapes: one call (`status`) and one campaign attempt (`connectivity_status`). */
export async function handleSarvamWebhook(
  prisma: PrismaClient, calls: ServiceCallService, tenantId: string, source: string, payload: Json,
): Promise<Call | null> {
  const attemptId = text(payload['attempt_id']);
  const ref = text(payload['user_identifier']) ?? text(object(object(payload['webhook_config'])['metadata'])['celiyo_call_id']);
  const mine = { tenantId, source, provider: 'SARVAM' as const };
  const call =
    (ref ? await prisma.call.findFirst({ where: { ...mine, id: ref } }) : null) ??
    (attemptId ? await prisma.call.findFirst({ where: { ...mine, providerCallId: attemptId } }) : null);
  if (!call) return null;

  const inCampaign = payload['campaign_id'] !== undefined;
  const outcome =
    sarvamOutcome(inCampaign ? payload['connectivity_status'] : payload['status']) ??
    (payload['completion_status'] === 'failed' ? 'failed' : null);
  if (!outcome) return null;

  const retries = payload['retry_attempt'];
  await calls.applyResult(call.id, {
    outcome,
    willRetry: willRetry(payload['next_action_status']),
    ...(typeof retries === 'number' ? { attempts: retries + 1 } : {}),
    ...(typeof payload['duration'] === 'number' ? { durationSeconds: payload['duration'] } : {}),
    transcript: transcriptText(payload['interaction_transcript']),
    extractedVariables: learned(call, payload['output_agent_variables'] ?? payload['final_agent_variables']),
    fromNumber: text(payload['agent_phone_number']) ?? text(object(payload['channel_info'])['agent_phone_number']),
    ...failure(payload['failure_reason']),
    providerLogId: text(payload['interaction_id']),
    startedAt: utcDate(payload['start_datetime']),
    endedAt: utcDate(payload['end_datetime']),
  });
  return call;
}

/** Applies one row of the attempts report. Returns true when it had to read the transcript as well. */
export async function applySarvamAttempt(
  calls: ServiceCallService, sarvam: SarvamService, appId: string, call: Call, attempt: SarvamAttempt,
  mayReadTranscript = true,
): Promise<boolean> {
  const outcome = sarvamOutcome(attempt.connectivity_status, attempt.ended_by);
  if (!outcome) return false;
  const attempts = Math.max(attempt.retry_attempt ?? 1, 1);
  const known = call.outcome === outcome && call.attempts >= attempts;
  if (known && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(call.status)) return false;
  const connected = outcome === 'answered' || outcome === 'voicemail';
  if (connected && !attempt.end_datetime) {
    await calls.markInProgress(call.id);
    return false;
  }

  let transcript: string | undefined;
  const readTranscript = connected && Boolean(attempt.interaction_id);
  if (readTranscript) {
    // Leave the call open when this run has read enough; the next run picks it up.
    if (!mayReadTranscript) return false;
    try {
      transcript = transcriptText((await sarvam.getTranscript(appId, attempt.interaction_id!)).messages);
    } catch (err) {
      logger.warn({ err, callId: call.id }, 'Could not read the Sarvam transcript');
    }
  }
  const result: CallResult = {
    outcome,
    willRetry: willRetry(attempt.next_action_status),
    attempts,
    ...(connected ? { durationSeconds: attempt.duration_in_seconds ?? undefined } : {}),
    transcript,
    extractedVariables: connected ? learned(call, attempt.agent_variables) : undefined,
    fromNumber: attempt.bot_contact_identifier ?? undefined,
    ...failure(attempt.failure_reason),
    providerLogId: attempt.interaction_id ?? undefined,
    startedAt: utcDate(attempt.start_datetime ?? attempt.attempted_at),
    endedAt: utcDate(attempt.end_datetime ?? attempt.attempted_at),
  };
  await calls.applyResult(call.id, result);
  return readTranscript;
}

export async function* sarvamAttempts(
  sarvam: SarvamService, appId: string, period: { from: Date; to: Date }, campaignId?: string,
): AsyncGenerator<SarvamAttempt> {
  for (let offset = 0; offset < 20 * ATTEMPTS_PAGE; offset += ATTEMPTS_PAGE) {
    const items = (await sarvam.listAttempts(appId, period, { campaignId, offset })).items ?? [];
    yield* items;
    if (items.length < ATTEMPTS_PAGE) return;
  }
}

const digits = (phone: unknown): string => String(phone ?? '').replace(/\D/g, '');

/** Finds open single calls of one agent in Sarvam's report. Returns the calls it does not list. */
export async function reconcileSarvamCalls(
  prisma: PrismaClient, calls: ServiceCallService, agent: Agent, open: Call[], now: Date,
): Promise<Call[]> {
  const sarvam = await new SarvamAccountService(prisma).client(agent.tenantId);
  const { appId } = sarvamAgent(agent);
  const waiting = new Map(open.map((call) => [call.id, call]));
  const oldest = Math.min(...open.map((call) => call.createdAt.getTime()));
  for await (const attempt of sarvamAttempts(sarvam, appId, { from: new Date(oldest - 60_000), to: now })) {
    if (attempt.campaign_id) continue;
    const at = utcDate(attempt.attempted_at ?? attempt.start_datetime)?.getTime();
    const call = [...waiting.values()].find((candidate) =>
      candidate.providerCallId
        ? candidate.providerCallId === attempt.attempt_id
        // The answer to this request was lost. The number and the minute identify it.
        : at !== undefined && digits(attempt.user_contact) === digits(candidate.phone) &&
          Math.abs(at - candidate.createdAt.getTime()) < 5 * 60_000);
    if (!call) continue;
    waiting.delete(call.id);
    if (!call.providerCallId && attempt.attempt_id) {
      await prisma.call.update({ where: { id: call.id }, data: { providerCallId: attempt.attempt_id } });
    }
    await applySarvamAttempt(calls, sarvam, appId, call, attempt);
  }
  return [...waiting.values()];
}

export const variablesMetadata = (variables: Json): Prisma.InputJsonValue => ({ variables }) as Prisma.InputJsonValue;
