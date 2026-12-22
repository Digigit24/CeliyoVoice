import type { Agent, Call, CallCampaign, PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { createError } from '../api/middleware/errorHandler';
import type { NormalizedPostCallData } from '../providers/interfaces/postCall.interface';
import { normalizeOmnidimPostCall } from '../providers/omnidim/omnidim.postCall';
import { ProviderApiError, ProviderAuthError } from '../providers/omnidim/omnidim.service';
import type { OmnidimCallLogEntry } from '../providers/omnidim/omnidim.types';
import { PostCallService } from '../postCall/postCall.service';
import { logger } from '../utils/logger';
import { queueDigicrmEvent } from './digicrmEvents';
import { OmnidimAccountService, omnidimNumberId, providerError, tenantOmnidim } from './omnidimAccount';
import { handleSarvamWebhook, prepareSarvamCall, reconcileSarvamCalls, variablesMetadata } from './sarvamCalls';
import { SarvamAccountService, sarvamError } from './sarvamAccount';
import { PROVIDER_NAMES, providerKey, requireAgent } from './voiceAccount';

export const SOURCE = 'digicrm';

export type Outcome = 'answered' | 'voicemail' | 'no_answer' | 'busy' | 'failed' | 'cancelled' | 'skipped';

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

type FullCall = Call & { agent: Agent; campaign: CallCampaign | null };
const withRelations = { agent: true, campaign: true } as const;

export interface CallResult {
  outcome: Outcome;
  /** The provider will try this contact again, so the call is not over yet. */
  willRetry?: boolean;
  attempts?: number;
  durationSeconds?: number;
  recordingUrl?: string;
  transcript?: string;
  summary?: string;
  sentiment?: string;
  extractedVariables?: Record<string, unknown>;
  cost?: number;
  fromNumber?: string;
  failureReason?: string;
  providerLogId?: string;
  providerLineId?: string;
  startedAt?: Date;
  endedAt?: Date;
}

/** Null for a status that is not an ending ("in-progress", "Pending", "retry_scheduled"). */
export function outcomeFromProvider(status: unknown, isVoicemail?: unknown): Outcome | null {
  const key = String(status ?? '').toLowerCase().replace(/[\s_]+/g, '-');
  const map: Record<string, Outcome> = {
    completed: 'answered',
    'voicemail-detected': 'voicemail',
    voicemail: 'voicemail',
    'no-answer': 'no_answer',
    busy: 'busy',
    failed: 'failed',
    canceled: 'cancelled',
    cancelled: 'cancelled',
    skipped: 'skipped',
  };
  const outcome = map[key] ?? null;
  return outcome === 'answered' && isVoicemail === true ? 'voicemail' : outcome;
}

/** The call reference we attached when dialling. Omnidim may return metadata as an object or JSON text. */
export function callRefFromMetadata(metadata: unknown): string | null {
  let value = metadata;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value === null || typeof value !== 'object') return null;
  const ref = (value as Record<string, unknown>)['celiyo_call_id'];
  return typeof ref === 'string' ? ref : null;
}

export function providerId(value: unknown): string | null {
  const id = value !== null && typeof value === 'object' ? (value as Record<string, unknown>)['id'] : value;
  return (typeof id === 'string' && id !== '') || typeof id === 'number' ? String(id) : null;
}

/** Omnidim reports UTC times without a zone ("2026-12-22 06:30:00"). */
function utcDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return undefined;
  const iso = value.trim().replace(' ', 'T');
  const date = new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function resultFrom(data: NormalizedPostCallData, outcome: Outcome): CallResult {
  const raw = data.rawPayload;
  const retry = raw['retry'] as { will_retry?: unknown } | null | undefined;
  const hangup = raw['hangup_reason'];
  return {
    outcome,
    willRetry: retry !== null && typeof retry === 'object' && retry.will_retry === true,
    ...(typeof raw['retry_count'] === 'number' ? { attempts: raw['retry_count'] + 1 } : {}),
    durationSeconds: data.durationSeconds,
    recordingUrl: data.recordingUrl,
    transcript: data.transcript,
    summary: data.summary,
    sentiment: data.sentiment,
    extractedVariables: data.extractedVariables,
    cost: data.cost,
    fromNumber: data.fromNumber,
    ...(outcome !== 'answered' && typeof hangup === 'string' && hangup ? { failureReason: hangup } : {}),
    startedAt: utcDate(raw['start_time']),
    endedAt: utcDate(raw['end_time']),
  };
}

export function serializeCall(call: FullCall) {
  const retrying = call.status === 'QUEUED' && call.outcome !== null;
  const unconfirmed = call.status === 'QUEUED' && call.failureReason !== null && !retrying;
  return {
    id: call.id,
    provider: providerKey(call.provider),
    external_ref: call.externalRef,
    campaign_external_ref: call.campaign?.externalRef ?? null,
    status: unconfirmed ? 'unconfirmed' : retrying ? 'retrying' : call.status.toLowerCase(),
    outcome: call.outcome,
    phone: call.phone,
    from_number: call.fromNumber,
    agent: { id: call.agentId, name: call.agent.name },
    attempts: call.attempts,
    duration_seconds: call.duration,
    recording_url: call.recordingUrl,
    /** Sarvam recordings have no link: they are read through GET /calls/:id/recording. */
    has_recording: call.recordingUrl !== null || (call.provider === 'SARVAM' && call.providerLogId !== null),
    transcript: call.transcript,
    summary: call.summary,
    sentiment: call.sentiment,
    extracted_variables: call.extractedVariables ?? {},
    cost_usd: call.cost?.toString() ?? null,
    failure_reason: call.failureReason,
    started_at: call.startedAt?.toISOString() ?? null,
    ended_at: call.endedAt?.toISOString() ?? null,
    updated_at: call.updatedAt.toISOString(),
  };
}

export class ServiceCallService {
  constructor(private readonly prisma: PrismaClient) {}

  async find(tenantId: string, id: string): Promise<FullCall> {
    const call = await this.prisma.call.findFirst({
      where: { id, tenantId, source: SOURCE },
      include: withRelations,
    });
    if (!call) throw createError('Call not found', 404, 'CALL_NOT_FOUND');
    return call;
  }

  /** The audio of a Sarvam call, which only the API key can open. Other recordings have a link. */
  async recording(tenantId: string, id: string) {
    const call = await this.find(tenantId, id);
    if (call.provider !== 'SARVAM' || !call.providerLogId) {
      throw createError('This call has no recording here', 404, 'RECORDING_NOT_FOUND');
    }
    const sarvam = await new SarvamAccountService(this.prisma).client(tenantId);
    try {
      return await sarvam.getRecording(call.agent.providerAgentId!, call.providerLogId);
    } catch (err) {
      if (err instanceof ProviderApiError && err.statusCode === 404) {
        throw createError('Sarvam has no recording of this call', 404, 'RECORDING_NOT_FOUND');
      }
      throw sarvamError(err);
    }
  }

  /** Calls changed after the cursor, oldest first. Lets the CRM catch up on events it missed. */
  async changedSince(tenantId: string, since: Date, afterId: string | undefined, limit: number) {
    return this.prisma.call.findMany({
      where: {
        tenantId,
        source: SOURCE,
        OR: [{ updatedAt: { gt: since } }, ...(afterId ? [{ updatedAt: since, id: { gt: afterId } }] : [])],
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      include: withRelations,
    });
  }

  /**
   * Dials one number. externalRef makes this safe to repeat: a second request with the same
   * reference returns the first call and never dials again.
   */
  async start(
    tenantId: string,
    userId: string,
    input: {
      externalRef: string;
      agentId: string;
      phone: string;
      fromNumberId?: string;
      context: Record<string, unknown>;
    },
  ): Promise<FullCall> {
    const unique = { tenantId_source_externalRef: { tenantId, source: SOURCE, externalRef: input.externalRef } };
    const existing = await this.prisma.call.findUnique({ where: unique, include: withRelations });
    if (existing) return existing;

    const agent = await requireAgent(this.prisma, tenantId, input.agentId);
    const provider = PROVIDER_NAMES[providerKey(agent.provider)];
    const prepared = agent.provider === 'SARVAM'
      ? await prepareSarvamCall(this.prisma, agent, input)
      : await this.prepareOmnidimCall(agent, input);

    let call: Call;
    try {
      call = await this.prisma.call.create({
        data: {
          tenantId,
          ownerUserId: userId,
          agentId: agent.id,
          phone: input.phone,
          provider: agent.provider,
          source: SOURCE,
          externalRef: input.externalRef,
          metadata: variablesMetadata(prepared.variables),
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return this.prisma.call.findUniqueOrThrow({ where: unique, include: withRelations });
      }
      throw err;
    }

    try {
      const requestId = await prepared.dial(call.id);
      // A fast result can arrive before this line runs, so only move a call that is still queued.
      await this.prisma.call.updateMany({
        where: { id: call.id, status: 'QUEUED' },
        data: { status: 'RINGING', attempts: 1, startedAt: new Date() },
      });
      await this.prisma.call.update({ where: { id: call.id }, data: { providerCallId: requestId } });
    } catch (err) {
      const ambiguous = !(err instanceof ProviderAuthError) && !(err instanceof ProviderApiError && !err.ambiguous);
      logger.warn({ err, callId: call.id, ambiguous }, 'The provider did not accept or confirm the call');
      await this.prisma.call.updateMany({
        where: { id: call.id, status: 'QUEUED' },
        data: ambiguous
          ? { failureReason: `${provider} did not confirm this call. Checking whether it was placed.` }
          : { status: 'FAILED', outcome: 'failed', failureReason: providerError(err, provider).message, endedAt: new Date() },
      });
    }
    return this.find(tenantId, call.id);
  }

  private async prepareOmnidimCall(
    agent: Agent, input: { phone: string; fromNumberId?: string; context: Record<string, unknown> },
  ) {
    const omnidim = await tenantOmnidim(this.prisma, agent.tenantId);
    const fromNumber = input.fromNumberId ? { from_number_id: omnidimNumberId(input.fromNumberId) } : {};
    return {
      variables: input.context,
      dial: async (callId: string): Promise<string | null> => {
        await new OmnidimAccountService(this.prisma).ensureWebhook(omnidim, agent);
        const response = await omnidim.dispatchCall({
          agent_id: Number(agent.providerAgentId),
          to_number: input.phone,
          ...fromNumber,
          call_context: input.context,
          metadata: { celiyo_call_id: callId },
        });
        return providerId(response.requestId) ?? providerId(response.call_id) ?? providerId(response.id);
      },
    };
  }

  /** Handles a post-call webhook that arrived on this tenant's own URL. */
  async handleWebhook(
    tenantId: string,
    payload: Record<string, unknown>,
    provider: 'OMNIDIM' | 'SARVAM' = 'OMNIDIM',
  ): Promise<Call | null> {
    if (provider === 'SARVAM') return handleSarvamWebhook(this.prisma, this, tenantId, SOURCE, payload);
    const data = normalizeOmnidimPostCall(payload);
    const outcome = data ? outcomeFromProvider(data.callStatus) : null;
    if (!data || !outcome) return null;

    const call = await this.matchWebhook(tenantId, payload, data);
    if (!call) return null;

    const result = resultFrom(data, outcome);
    result.providerLogId = providerId(payload['call_id']) ?? undefined;
    const changed = await this.applyResult(call.id, result);
    if (changed && !result.willRetry) await new PostCallService(this.prisma).runActions(call, data);
    return call;
  }

  private async matchWebhook(
    tenantId: string,
    payload: Record<string, unknown>,
    data: NormalizedPostCallData,
  ): Promise<Call | null> {
    const mine = { tenantId, source: SOURCE };
    const ref = callRefFromMetadata(payload['metadata']);
    if (ref) {
      const call = await this.prisma.call.findFirst({ where: { ...mine, id: ref } });
      if (call) return call;
    }
    const requestId = providerId(payload['call_request_id']);
    if (requestId) {
      const call = await this.prisma.call.findFirst({ where: { ...mine, providerCallId: requestId } });
      if (call) return call;
    }
    const campaignName = payload['bulk_call_name'];
    if (typeof campaignName === 'string' && campaignName && data.toNumber) {
      const calls = await this.prisma.call.findMany({
        where: { ...mine, phone: data.toNumber, campaign: { name: campaignName, startedAt: { not: null } } },
        take: 2,
      });
      if (calls.length === 1) return calls[0]!;
    }
    return null;
  }

  /**
   * Records how a call ended. Safe to repeat and safe out of order: once somebody answered,
   * a late "no answer" from an earlier attempt cannot overwrite it.
   * Returns false when nothing changed.
   */
  async applyResult(callId: string, result: CallResult): Promise<boolean> {
    const changed = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM calls WHERE id = ${callId} FOR UPDATE`;
      const call = await tx.call.findUniqueOrThrow({ where: { id: callId } });
      if (call.outcome === 'answered' && result.outcome !== 'answered') return false;
      if (result.willRetry && TERMINAL.has(call.status)) return false;
      if ((result.attempts ?? call.attempts) < call.attempts) return false;

      const status = result.willRetry
        ? 'QUEUED'
        : result.outcome === 'answered'
          ? 'COMPLETED'
          : result.outcome === 'cancelled'
            ? 'CANCELLED'
            : 'FAILED';
      const next: Prisma.CallUncheckedUpdateInput = {
        status,
        outcome: result.outcome,
        failureReason: result.outcome === 'answered' ? null : result.failureReason ?? call.failureReason,
        attempts: Math.max(result.attempts ?? 1, call.attempts),
        ...(result.durationSeconds !== undefined ? { duration: Math.round(result.durationSeconds) } : {}),
        ...(result.recordingUrl ? { recordingUrl: result.recordingUrl } : {}),
        ...(result.transcript ? { transcript: result.transcript } : {}),
        ...(result.summary ? { summary: result.summary } : {}),
        ...(result.sentiment ? { sentiment: result.sentiment } : {}),
        ...(result.fromNumber ? { fromNumber: result.fromNumber } : {}),
        ...(result.providerLogId ? { providerLogId: result.providerLogId } : {}),
        ...(result.providerLineId ? { providerLineId: result.providerLineId } : {}),
      };
      const current = call as unknown as Record<string, unknown>;
      const newVariables =
        result.extractedVariables !== undefined &&
        Object.keys(result.extractedVariables).length > 0 &&
        call.extractedVariables === null;
      const newCost = result.cost !== undefined && call.cost === null;
      const isNew = Object.entries(next).some(([key, value]) => current[key] !== value);
      if (!isNew && !newVariables && !newCost) return false;

      await tx.call.update({
        where: { id: callId },
        data: {
          ...next,
          ...(newVariables ? { extractedVariables: result.extractedVariables as Prisma.InputJsonValue } : {}),
          ...(newCost ? { cost: new Prisma.Decimal(result.cost!) } : {}),
          startedAt: result.startedAt ?? call.startedAt ?? undefined,
          ...(result.willRetry ? {} : { endedAt: result.endedAt ?? call.endedAt ?? new Date() }),
        },
      });
      return true;
    });
    if (changed) await queueDigicrmEvent({ kind: 'call', id: callId });
    return changed;
  }

  async markInProgress(callId: string): Promise<void> {
    const { count } = await this.prisma.call.updateMany({
      where: { id: callId, status: { in: ['QUEUED', 'RINGING'] } },
      data: { status: 'IN_PROGRESS' },
    });
    if (count) await queueDigicrmEvent({ kind: 'call', id: callId });
  }

  /** Applies one entry of the provider's call log, if the call is over. */
  async applyLog(call: Call, entry: OmnidimCallLogEntry): Promise<void> {
    const raw = entry as Record<string, unknown>;
    const data = normalizeOmnidimPostCall(raw);
    const outcome = outcomeFromProvider(entry.call_status, raw['is_voicemail']);
    if (data && outcome) {
      const result = resultFrom(data, outcome);
      result.providerLogId = providerId(entry.id) ?? undefined;
      await this.applyResult(call.id, result);
    } else if (/progress/i.test(String(entry.call_status ?? ''))) {
      await this.markInProgress(call.id);
    }
  }

  /**
   * Looks up calls that have been open for a while in the provider's call log.
   * Covers a webhook that never arrived and a dial request that was never confirmed.
   */
  async reconcile(now = new Date()): Promise<void> {
    const minutesAgo = (minutes: number): Date => new Date(now.getTime() - minutes * 60_000);
    const open = await this.prisma.call.findMany({
      where: {
        source: SOURCE,
        campaignId: null,
        status: { notIn: ['COMPLETED', 'FAILED', 'CANCELLED'] },
        createdAt: { lt: minutesAgo(2) },
      },
      include: { agent: true },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });

    const byAgent = new Map<string, typeof open>();
    for (const call of open) byAgent.set(call.agentId, [...(byAgent.get(call.agentId) ?? []), call]);

    for (const calls of byAgent.values()) {
      const agent = calls[0]!.agent;
      const provider = PROVIDER_NAMES[providerKey(agent.provider)];
      try {
        const missing = agent.provider === 'SARVAM'
          ? await reconcileSarvamCalls(this.prisma, this, agent, calls, now)
          : await this.reconcileOmnidim(agent, calls);
        // Not in the log: give up only after the provider has had plenty of time to list it.
        for (const call of missing) {
          const limit = call.providerCallId ? minutesAgo(6 * 60) : minutesAgo(30);
          if (call.createdAt < limit) {
            await this.applyResult(call.id, {
              outcome: 'failed',
              failureReason: call.providerCallId
                ? `${provider} never reported how this call ended.`
                : `${provider} has no record of this call, so it was not placed.`,
            });
          }
        }
      } catch (err) {
        logger.warn({ err, agentId: agent.id }, 'Could not check open calls');
      }
    }
  }

  /** Returns the calls that OmniDimension's log does not list. */
  private async reconcileOmnidim(agent: Agent, calls: Call[]): Promise<Call[]> {
    const omnidim = await tenantOmnidim(this.prisma, agent.tenantId);
    const waiting = new Map(calls.map((call) => [call.id, call]));
    for (let page = 1; page <= 5 && waiting.size > 0; page++) {
      const response = await omnidim.getCallLogs({ pageno: page, pagesize: 100, agentid: Number(agent.providerAgentId) });
      const logs = response.call_log_data ?? [];
      for (const entry of logs) {
        const ref = callRefFromMetadata(entry['metadata']);
        const requestId = providerId(entry['call_request_id']);
        const call =
          (ref ? waiting.get(ref) : undefined) ??
          (requestId ? [...waiting.values()].find((c) => c.providerCallId === requestId) : undefined);
        if (!call) continue;
        waiting.delete(call.id);
        await this.applyLog(call, entry);
      }
      if (logs.length < 100) break;
    }
    return [...waiting.values()];
  }
}
