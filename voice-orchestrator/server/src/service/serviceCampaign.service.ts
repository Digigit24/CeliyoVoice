import type { Call, CallCampaign, PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { createError } from '../api/middleware/errorHandler';
import { type OmnidimService, ProviderApiError } from '../providers/omnidim/omnidim.service';
import type { OmnidimBulkCallPayload, OmnidimBulkContact, OmnidimBulkLine } from '../providers/omnidim/omnidim.types';
import { logger } from '../utils/logger';
import { queueDigicrmEvent } from './digicrmEvents';
import { OmnidimAccountService, omnidimNumberId, providerError, tenantOmnidim } from './omnidimAccount';
import { sarvamVariables } from './sarvamCalls';
import { SarvamAccountService } from './sarvamAccount';
import { SarvamCampaigns } from './sarvamCampaign';
import { callRefFromMetadata, outcomeFromProvider, providerId, ServiceCallService, SOURCE } from './serviceCall.service';
import { PROVIDER_NAMES, providerKey, requireAgent } from './voiceAccount';

export interface CallingHours {
  start: number;
  stop: number;
  timezone: string;
}

export interface RetryPolicy {
  max_attempts: number;
  wait_hours: number;
}

export interface CampaignInput {
  externalRef: string;
  name: string;
  agentId: string;
  fromNumberId: string;
  concurrency: number;
  callingHours: CallingHours;
  retry: RetryPolicy | null;
}

export interface ContactInput {
  externalRef: string;
  phone: string;
  variables: Record<string, unknown>;
}

export function serializeCampaign(campaign: CallCampaign) {
  return {
    id: campaign.id,
    external_ref: campaign.externalRef,
    status: campaign.status.toLowerCase(),
    error: campaign.error,
    started_at: campaign.startedAt?.toISOString() ?? null,
    completed_at: campaign.completedAt?.toISOString() ?? null,
    last_synced_at: campaign.lastSyncedAt?.toISOString() ?? null,
    updated_at: campaign.updatedAt.toISOString(),
  };
}

export function isWithinCallingHours(hours: CallingHours, now = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: hours.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const current = part('hour') + part('minute') / 60;
  return current >= hours.start && current < hours.stop;
}

/** callingHours also carries the retry policy the draft is created with. */
export interface StoredSettings extends CallingHours {
  retry?: RetryPolicy | null;
}

/**
 * Call campaigns on top of the provider's own bulk dialler: it paces calls, retries and
 * pauses outside calling hours even when this server is down. Everything is prepared as a
 * draft first, so nothing is dialled before start(). Sarvam's side is in sarvamCampaign.ts.
 */
export class ServiceCampaignService {
  private readonly calls: ServiceCallService;
  private readonly account: OmnidimAccountService;
  private readonly sarvam: SarvamCampaigns;

  constructor(private readonly prisma: PrismaClient) {
    this.calls = new ServiceCallService(prisma);
    this.account = new OmnidimAccountService(prisma);
    this.sarvam = new SarvamCampaigns(prisma, this.calls, this);
  }

  async find(tenantId: string, id: string): Promise<CallCampaign> {
    const campaign = await this.prisma.callCampaign.findFirst({ where: { id, tenantId, source: SOURCE } });
    if (!campaign) throw createError('Campaign not found', 404, 'CAMPAIGN_NOT_FOUND');
    return campaign;
  }

  async create(tenantId: string, userId: string, input: CampaignInput): Promise<CallCampaign> {
    const agent = await requireAgent(this.prisma, tenantId, input.agentId);
    if (agent.provider === 'SARVAM') {
      await new SarvamAccountService(this.prisma).requireNumber(tenantId, input.fromNumberId);
    } else {
      omnidimNumberId(input.fromNumberId);
      await tenantOmnidim(this.prisma, tenantId);
    }
    return this.prisma.callCampaign.upsert({
      where: { tenantId_source_externalRef: { tenantId, source: SOURCE, externalRef: input.externalRef } },
      update: {},
      create: {
        tenantId,
        ownerUserId: userId,
        agentId: agent.id,
        provider: agent.provider,
        source: SOURCE,
        externalRef: input.externalRef,
        name: input.name,
        fromNumberId: input.fromNumberId,
        concurrency: input.concurrency,
        callingHours: { ...input.callingHours, retry: input.retry } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  /** Adds contacts to a draft. Repeating a batch adds only the contacts that are still missing. */
  async addContacts(tenantId: string, id: string, contacts: ContactInput[]) {
    const campaign = await this.find(tenantId, id);
    if (campaign.status !== 'DRAFT') {
      throw createError('Contacts can only be added before the campaign starts', 409, 'CAMPAIGN_NOT_DRAFT');
    }

    const refs = contacts.map((contact) => contact.externalRef);
    const already = await this.prisma.call.findMany({ where: { campaignId: id, externalRef: { in: refs } } });
    const known = new Set(already.map((call) => call.externalRef));
    const samePhone = await this.prisma.call.findMany({
      where: { campaignId: id, phone: { in: contacts.map((c) => c.phone) } },
      select: { phone: true },
    });
    const phones = new Set(samePhone.map((call) => call.phone));
    const rejected: Array<{ external_ref: string; reason: string }> = [];
    const fresh = contacts.filter((contact) => {
      if (known.has(contact.externalRef)) return false;
      if (phones.has(contact.phone)) {
        rejected.push({ external_ref: contact.externalRef, reason: 'This number is already in the campaign' });
        return false;
      }
      phones.add(contact.phone);
      known.add(contact.externalRef);
      return true;
    });
    const sarvamAgent = campaign.provider === 'SARVAM'
      ? await requireAgent(this.prisma, tenantId, campaign.agentId)
      : null;
    await this.prisma.call.createMany({
      data: fresh.map((contact) => ({
        tenantId,
        ownerUserId: campaign.ownerUserId,
        agentId: campaign.agentId,
        campaignId: id,
        phone: contact.phone,
        provider: campaign.provider,
        source: SOURCE,
        externalRef: contact.externalRef,
        ...(sarvamAgent ? { metadata: { variables: sarvamVariables(sarvamAgent, contact.variables) } } : {}),
      })),
    });

    if (sarvamAgent) {
      // Sarvam gets them when the campaign starts.
      const saved = await this.prisma.call.count({ where: { campaignId: id, externalRef: { in: refs } } });
      return { added: saved, rejected };
    }

    try {
      const omnidim = await tenantOmnidim(this.prisma, tenantId);
      // An earlier attempt may have reached Omnidim although we never saw its answer.
      if (already.some((call) => !call.providerLineId && call.status === 'QUEUED') && campaign.providerCampaignId) {
        await this.syncLines(omnidim, campaign);
      }
      const pending = await this.prisma.call.findMany({
        where: { campaignId: id, externalRef: { in: refs }, providerLineId: null, status: 'QUEUED' },
      });
      if (pending.length > 0) {
        const variables = new Map(contacts.map((contact) => [contact.externalRef, contact.variables]));
        await this.push(omnidim, campaign, pending, variables, rejected);
      }
    } catch (err) {
      throw providerError(err);
    }

    const added = await this.prisma.call.count({
      where: { campaignId: id, externalRef: { in: refs }, providerLineId: { not: null } },
    });
    return { added, rejected };
  }

  private async push(
    omnidim: OmnidimService,
    campaign: CallCampaign,
    pending: Call[],
    variables: Map<string, Record<string, unknown>>,
    rejected: Array<{ external_ref: string; reason: string }>,
  ): Promise<void> {
    const providerCampaignId = campaign.providerCampaignId ?? (await this.createDraft(omnidim, campaign, pending[0]!, variables));
    const current = { ...campaign, providerCampaignId };
    if (!campaign.providerCampaignId) await this.syncLines(omnidim, current);

    const todo = await this.prisma.call.findMany({
      where: { id: { in: pending.map((call) => call.id) }, providerLineId: null, status: 'QUEUED' },
    });
    if (todo.length === 0) return;

    const response = await omnidim.addBulkCallContacts(
      providerCampaignId,
      todo.map((call): OmnidimBulkContact => ({
        to_number: call.phone,
        custom_variables: variables.get(call.externalRef!) ?? {},
        metadata: { celiyo_call_id: call.id },
      })),
    );

    for (const row of response.rejected ?? []) {
      const call = row.index !== undefined ? todo[row.index] : undefined;
      if (!call) continue;
      const reason = row.reason || 'OmniDimension did not accept this number';
      rejected.push({ external_ref: call.externalRef!, reason });
      await this.prisma.call.update({
        where: { id: call.id },
        data: { status: 'FAILED', outcome: 'skipped', failureReason: reason, endedAt: new Date() },
      });
    }
    const byPhone = new Map(todo.map((call) => [call.phone, call]));
    for (const row of response.added ?? []) {
      const call = byPhone.get(String(row.to_number ?? ''));
      const lineId = providerId(row.line_id);
      if (call && lineId) await this.prisma.call.update({ where: { id: call.id }, data: { providerLineId: lineId } });
    }
    // Numbers can come back formatted differently; the lines carry our own reference.
    if ((response.added?.length ?? 0) + (response.rejected?.length ?? 0) > 0) {
      const unmatched = await this.prisma.call.count({
        where: { id: { in: todo.map((call) => call.id) }, providerLineId: null, status: 'QUEUED' },
      });
      if (unmatched > 0) await this.syncLines(omnidim, current);
    }
  }

  private async createDraft(
    omnidim: OmnidimService,
    campaign: CallCampaign,
    first: Call,
    variables: Map<string, Record<string, unknown>>,
  ): Promise<string> {
    const agent = await requireAgent(this.prisma, campaign.tenantId, campaign.agentId);
    await this.account.ensureWebhook(omnidim, agent);
    const settings = campaign.callingHours as unknown as StoredSettings;
    const payload: OmnidimBulkCallPayload = {
      name: campaign.name,
      phone_number_id: Number(campaign.fromNumberId),
      bot_id: Number(agent.providerAgentId),
      contact_list: [],
      timezone: settings.timezone,
      is_scheduled: false,
      concurrent_call_limit: campaign.concurrency,
      skip_known_invalid_numbers: true,
      enabled_reschedule_call: false,
      ...(settings.retry && settings.retry.max_attempts > 0
        ? {
            retry_config: {
              auto_retry: true,
              auto_retry_schedule: 'scheduled_time' as const,
              retry_schedule_days: Math.floor(settings.retry.wait_hours / 24),
              retry_schedule_hours: settings.retry.wait_hours % 24,
              retry_limit: settings.retry.max_attempts,
            },
          }
        : {}),
    };

    let response: Record<string, unknown>;
    try {
      response = await omnidim.createBulkCallDraft(payload);
    } catch (err) {
      if (!(err instanceof ProviderApiError) || ![400, 422].includes(err.statusCode)) throw err;
      // The API reference lists contact_list as required, so fall back to a list of one.
      // That contact is recognised by its number afterwards.
      response = await omnidim.createBulkCallDraft({
        ...payload,
        contact_list: [{ ...variables.get(first.externalRef!), phone_number: first.phone }],
      });
    }
    const id = providerId(response['id']) ?? providerId(response['data']);
    if (!id) throw createError('OmniDimension did not return a campaign id', 409, 'PROVIDER_REJECTED');
    await this.prisma.callCampaign.update({ where: { id: campaign.id }, data: { providerCampaignId: id } });
    return id;
  }

  async start(tenantId: string, id: string): Promise<CallCampaign> {
    const campaign = await this.find(tenantId, id);
    if (campaign.status === 'RUNNING') return campaign;
    if (campaign.status !== 'DRAFT') throw createError('This campaign has already been started', 409, 'CAMPAIGN_NOT_DRAFT');
    if (campaign.provider === 'SARVAM') return this.sarvam.start(campaign);
    const ready = await this.prisma.call.count({ where: { campaignId: id, providerLineId: { not: null }, status: 'QUEUED' } });
    if (!campaign.providerCampaignId || ready === 0) {
      throw createError('This campaign has no contacts to call', 409, 'CAMPAIGN_EMPTY');
    }
    const hours = this.requireCallingHours(campaign);
    try {
      const omnidim = await tenantOmnidim(this.prisma, tenantId);
      // Hours first: if they cannot be set the campaign must not start dialling.
      await omnidim.setBulkCallHours(campaign.providerCampaignId, hours);
      try {
        await omnidim.startBulkCall(campaign.providerCampaignId);
      } catch (err) {
        if (!(await this.isDialling(omnidim, campaign.providerCampaignId))) throw err;
      }
    } catch (err) {
      throw providerError(err);
    }
    return this.setStatus(id, 'RUNNING', { startedAt: new Date() });
  }

  async pause(tenantId: string, id: string): Promise<CallCampaign> {
    const campaign = await this.find(tenantId, id);
    if (campaign.status === 'PAUSED') return campaign;
    if (campaign.status !== 'RUNNING') throw createError('Only a running campaign can be paused', 409, 'CAMPAIGN_NOT_RUNNING');
    await this.stopDialling(campaign);
    return this.setStatus(id, 'PAUSED');
  }

  async resume(tenantId: string, id: string): Promise<CallCampaign> {
    const campaign = await this.find(tenantId, id);
    if (campaign.status === 'RUNNING') return campaign;
    if (campaign.status !== 'PAUSED') throw createError('Only a paused campaign can be resumed', 409, 'CAMPAIGN_NOT_PAUSED');
    const hours = this.requireCallingHours(campaign);
    if (campaign.provider === 'SARVAM') {
      await this.sarvam.act(campaign, 'resume');
      return this.setStatus(id, 'RUNNING');
    }
    try {
      const omnidim = await tenantOmnidim(this.prisma, tenantId);
      await omnidim.setBulkCallHours(campaign.providerCampaignId!, hours);
      await omnidim.bulkCallAction(campaign.providerCampaignId!, 'resume');
    } catch (err) {
      throw providerError(err);
    }
    return this.setStatus(id, 'RUNNING');
  }

  /** Ends a campaign for good. Calls in progress finish; contacts not reached yet are not called. */
  async cancel(tenantId: string, id: string): Promise<CallCampaign> {
    const campaign = await this.find(tenantId, id);
    if (campaign.status === 'CANCELLED' || campaign.status === 'COMPLETED') return campaign;
    if (campaign.provider === 'SARVAM') {
      await this.sarvam.act(campaign, 'cancel');
    } else if (campaign.status === 'RUNNING') {
      await this.stopDialling(campaign);
    }
    if (campaign.provider === 'OMNIDIM' && campaign.providerCampaignId && campaign.status !== 'DRAFT') {
      try {
        const omnidim = await tenantOmnidim(this.prisma, tenantId);
        await omnidim.cancelBulkCall(campaign.providerCampaignId);
      } catch (err) {
        // Omnidim refuses to delete some campaigns. It is paused and will not restart by itself.
        logger.warn({ err, campaignId: id }, 'Campaign paused at Omnidim but not deleted there');
      }
    }
    await this.closeRemaining(id, 'cancelled', 'The campaign was cancelled');
    return this.setStatus(id, 'CANCELLED', { completedAt: new Date() });
  }

  requireCallingHours(campaign: CallCampaign): CallingHours {
    const hours = campaign.callingHours as unknown as StoredSettings;
    if (!isWithinCallingHours(hours)) {
      throw createError('It is outside this campaign\'s calling hours. Start it during calling hours.', 409, 'OUTSIDE_CALLING_HOURS');
    }
    return { start: hours.start, stop: hours.stop, timezone: hours.timezone };
  }

  private async stopDialling(campaign: CallCampaign): Promise<void> {
    if (campaign.provider === 'SARVAM') return this.sarvam.act(campaign, 'pause');
    const hours = campaign.callingHours as unknown as StoredSettings;
    try {
      const omnidim = await tenantOmnidim(this.prisma, campaign.tenantId);
      await omnidim.bulkCallAction(campaign.providerCampaignId!, 'pause');
      // Otherwise the daily start time could wake a paused campaign tomorrow morning.
      await omnidim.setBulkCallHours(campaign.providerCampaignId!, hours, false);
    } catch (err) {
      throw providerError(err);
    }
  }

  private async isDialling(omnidim: OmnidimService, providerCampaignId: string): Promise<boolean> {
    try {
      const live = await omnidim.getBulkCallLiveStatus(providerCampaignId);
      return /progress|running|active/i.test(String(live['campaign_status'] ?? ''));
    } catch {
      return false;
    }
  }

  async setStatus(
    id: string,
    status: CallCampaign['status'],
    extra: Prisma.CallCampaignUncheckedUpdateInput = {},
  ): Promise<CallCampaign> {
    const campaign = await this.prisma.callCampaign.update({ where: { id }, data: { status, error: null, ...extra } });
    await queueDigicrmEvent({ kind: 'campaign', id });
    return campaign;
  }

  async closeRemaining(campaignId: string, outcome: 'cancelled' | 'skipped', reason: string): Promise<void> {
    const open = { campaignId, status: { in: ['QUEUED' as const, 'RINGING' as const] } };
    const calls = await this.prisma.call.findMany({ where: open, select: { id: true } });
    await this.prisma.call.updateMany({
      where: { ...open, id: { in: calls.map((call) => call.id) } },
      data: { status: 'CANCELLED', outcome, failureReason: reason, endedAt: new Date() },
    });
    for (const call of calls) await queueDigicrmEvent({ kind: 'call', id: call.id });
  }

  // ── Results ────────────────────────────────────────────────────────────────

  /** Reads the campaign's current state from the provider. Runs periodically and on request. */
  async sync(campaign: CallCampaign, periodic = false): Promise<CallCampaign> {
    if (!['RUNNING', 'PAUSED'].includes(campaign.status)) return campaign;
    try {
      if (campaign.provider === 'SARVAM') return await this.sarvam.sync(campaign, periodic);
      if (!campaign.providerCampaignId) return campaign;
      const omnidim = await tenantOmnidim(this.prisma, campaign.tenantId);
      const live = await omnidim.getBulkCallLiveStatus(campaign.providerCampaignId);
      const complete = await this.syncLines(omnidim, campaign);
      if (complete && /^(completed|finished|done)$/i.test(String(live['campaign_status'] ?? ''))) {
        await this.closeRemaining(campaign.id, 'skipped', 'OmniDimension finished the campaign without calling this contact');
        return await this.setStatus(campaign.id, 'COMPLETED', { completedAt: new Date(), lastSyncedAt: new Date() });
      }
      return await this.prisma.callCampaign.update({
        where: { id: campaign.id },
        data: { lastSyncedAt: new Date(), error: null },
      });
    } catch (err) {
      const message = providerError(err, PROVIDER_NAMES[providerKey(campaign.provider)]).message;
      logger.warn({ err, campaignId: campaign.id }, 'Campaign sync failed');
      return this.prisma.callCampaign.update({ where: { id: campaign.id }, data: { error: message } });
    }
  }

  async syncOpenCampaigns(): Promise<void> {
    const open = await this.prisma.callCampaign.findMany({ where: { status: { in: ['RUNNING', 'PAUSED'] } } });
    for (const campaign of open) await this.sync(campaign, true);
  }

  /** Returns false when it stopped early and the next run has to continue. */
  private async syncLines(omnidim: OmnidimService, campaign: CallCampaign): Promise<boolean> {
    const calls = await this.prisma.call.findMany({ where: { campaignId: campaign.id } });
    const byId = new Map(calls.map((call) => [call.id, call]));
    const byLine = new Map(calls.filter((c) => c.providerLineId).map((call) => [call.providerLineId!, call]));
    const digits = (phone: unknown): string => String(phone ?? '').replace(/\D/g, '');
    const byPhone = new Map(calls.map((call) => [digits(call.phone), call]));

    let detailsLeft = 100;
    let cursor: string | undefined;
    do {
      const page = await omnidim.getBulkCallLines(campaign.providerCampaignId!, cursor);
      for (const line of page.records ?? []) {
        const lineId = providerId(line.id) ?? undefined;
        const call =
          byId.get(callRefFromMetadata(line.metadata) ?? '') ??
          byLine.get(lineId ?? '') ??
          byPhone.get(digits(line.to_number));
        if (!call) continue;
        if (lineId && !call.providerLineId) {
          await this.prisma.call.update({ where: { id: call.id }, data: { providerLineId: lineId } });
          call.providerLineId = lineId;
        }
        const usedDetail = await this.applyLine(omnidim, call, line, detailsLeft > 0);
        if (usedDetail) detailsLeft--;
      }
      const next = page.next_cursor || undefined;
      cursor = next === cursor ? undefined : next;
    } while (cursor);
    return detailsLeft > 0;
  }

  private async applyLine(
    omnidim: OmnidimService,
    call: Call,
    line: OmnidimBulkLine,
    mayFetchDetails: boolean,
  ): Promise<boolean> {
    const result = line.call ?? undefined;
    const outcome = outcomeFromProvider(line.call_status, result?.is_voicemail);
    if (!outcome) {
      if (/progress/i.test(String(line.call_status ?? ''))) await this.calls.markInProgress(call.id);
      return false;
    }
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(call.status) && call.outcome === outcome) return false;

    const logId = providerId(result?.recording_id) ?? undefined;
    if (outcome === 'answered' && logId) {
      // The line has no transcript or summary, so read the call itself. When this run has read
      // enough, leave the call open and let the next run pick it up.
      if (!mayFetchDetails) return false;
      try {
        const log = (await omnidim.getCallLog(logId)) as Record<string, unknown>;
        const rows = log['call_log_data'];
        const entry = (Array.isArray(rows) ? rows[0] : rows ?? log) as Record<string, unknown>;
        await this.calls.applyLog(call, { ...entry, id: logId, call_status: 'completed', is_voicemail: false });
      } catch (err) {
        logger.warn({ err, callId: call.id }, 'Could not read call details');
      }
    }
    await this.calls.applyResult(call.id, {
      outcome,
      attempts: (line.retry_attempt ?? 0) + 1,
      durationSeconds: result?.duration_seconds,
      recordingUrl: result?.recording_url || undefined,
      sentiment: result?.sentiment_score || undefined,
      extractedVariables: result?.extracted_variables || undefined,
      failureReason: line.failed_reason || undefined,
      providerLogId: logId,
      providerLineId: providerId(line.id) ?? undefined,
    });
    return outcome === 'answered' && logId !== undefined;
  }
}
