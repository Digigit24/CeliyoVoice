import type { Call, CallCampaign, PrismaClient } from '@prisma/client';
import { createError } from '../api/middleware/errorHandler';
import { ProviderApiError, ProviderAuthError } from '../providers/omnidim/omnidim.service';
import type { SarvamCampaignPayload, SarvamService } from '../providers/sarvam/sarvam.service';
import { logger } from '../utils/logger';
import { SarvamAccountService, sarvamAgent, sarvamError } from './sarvamAccount';
import { applySarvamAttempt, sarvamAttempts, sarvamWebhook, storedVariables } from './sarvamCalls';
import type { ServiceCallService } from './serviceCall.service';
import type { ServiceCampaignService, StoredSettings } from './serviceCampaign.service';
import { requireAgent } from './voiceAccount';

/** Sarvam needs about two minutes before a campaign can begin. */
const START_DELAY_MS = 3 * 60_000;
/** Contacts nobody reached by then are closed. Retries fit easily: at most 5 tries a week apart. */
const CAMPAIGN_DAYS = 40;
const BATCH = 1000;
/** A start that is older than this was interrupted; until then its own request is still working on it. */
const START_TIMEOUT_MS = 5 * 60_000;
/** Marks contacts of a batch whose answer has not arrived. */
const SENDING = 'sending:';
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** 9.5 becomes "09:30". Sarvam has no 24:00. */
export function clock(hour: number): string {
  const minutes = Math.min(Math.round(hour * 60), 24 * 60 - 1);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Sarvam takes a dialling rate, not a number of lines. With calls of about a minute this keeps close to it. */
export const attemptsPerSecond = (concurrency: number): number => Math.max(0.1, Math.round(concurrency / 6) / 10);

/** True when the request may have been carried out although we never saw the answer. */
const isAmbiguous = (err: unknown): boolean =>
  !(err instanceof ProviderAuthError) && !(err instanceof ProviderApiError && !err.ambiguous);

/**
 * Campaigns on Sarvam's own dialler. Sarvam has no draft: a campaign starts by itself a few minutes
 * after it is created. So contacts wait in our database, and nothing at all is sent before start().
 */
export class SarvamCampaigns {
  private readonly account: SarvamAccountService;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly calls: ServiceCallService,
    private readonly shared: ServiceCampaignService,
  ) {
    this.account = new SarvamAccountService(prisma);
  }

  async start(campaign: CallCampaign): Promise<CallCampaign> {
    const { tenantId, id } = campaign;
    const hours = this.shared.requireCallingHours(campaign);
    const [sarvam, number, agent] = await Promise.all([
      this.account.client(tenantId),
      this.account.requireNumber(tenantId, campaign.fromNumberId),
      requireAgent(this.prisma, tenantId, campaign.agentId),
    ]);
    if ((await this.unsent(id, 1)).length === 0) {
      throw createError('This campaign has no contacts to call', 409, 'CAMPAIGN_EMPTY');
    }

    // Only one request may get past this line, or every contact would be called twice.
    const claimed = await this.prisma.callCampaign.updateMany({
      where: { id, status: 'DRAFT' },
      data: { status: 'RUNNING', startedAt: new Date(), error: null },
    });
    if (claimed.count === 0) return this.shared.find(tenantId, id);

    const { retry } = campaign.callingHours as unknown as StoredSettings;
    const { appId, version } = sarvamAgent(agent);
    const startsAt = Date.now() + START_DELAY_MS;
    const payload: SarvamCampaignPayload = {
      name: remoteName(campaign),
      app_config: {
        app_type: 'agent',
        app_id: appId,
        app_version: version,
        attempts_per_second: attemptsPerSecond(campaign.concurrency),
        connection_configs: [{ connection_id: number.connection_id, phone_numbers: [number.phone_number], weight: 1 }],
        retry_config: {
          max_retries: retry?.max_attempts ?? 0,
          retry_interval_minutes: (retry?.wait_hours ?? 1) * 60,
          retry_on: {
            busy: { enabled: Boolean(retry) },
            no_answer: { enabled: Boolean(retry) },
            failed: { enabled: Boolean(retry) },
            provider_error: { enabled: Boolean(retry) },
            internal_error: { enabled: Boolean(retry) },
          },
        },
        ...sarvamWebhook(tenantId),
      },
      start_timestamp: new Date(startsAt).toISOString(),
      end_timestamp: new Date(startsAt + CAMPAIGN_DAYS * 86_400_000).toISOString(),
      allowed_schedule: {
        allowed_start_time: clock(hours.start), allowed_end_time: clock(hours.stop), allowed_days: DAYS, timezone: hours.timezone,
      },
    };

    let remoteId: string | undefined;
    try {
      remoteId = (await sarvam.createCampaign(payload)).campaign_id;
      if (!remoteId) throw createError('Sarvam did not return a campaign id', 409, 'PROVIDER_REJECTED');
      await this.prisma.callCampaign.update({ where: { id }, data: { providerCampaignId: remoteId } });
      await this.sendContacts(sarvam, id, remoteId);
    } catch (err) {
      // Includes a batch that may have arrived: only a clear refusal clears its mark.
      const sent = await this.prisma.call.count({ where: { campaignId: id, providerLineId: { not: null } } });
      if (sent > 0) {
        // Some contacts are or may be with Sarvam, so this has started. sync() sends the rest.
        logger.warn({ err, campaignId: id, sent }, 'Not all contacts reached Sarvam yet');
        return this.shared.setStatus(id, 'RUNNING', { error: 'Sarvam has not accepted all contacts yet. Trying again.' });
      }
      // Without contacts a campaign at Sarvam calls nobody, so this can simply be started again.
      if (remoteId) await sarvam.campaignAction(remoteId, 'cancel').catch(() => undefined);
      await this.prisma.callCampaign.update({
        where: { id }, data: { status: 'DRAFT', startedAt: null, providerCampaignId: null },
      });
      throw sarvamError(err);
    }
    return this.shared.setStatus(id, 'RUNNING');
  }

  private unsent(campaignId: string, take: number): Promise<Call[]> {
    return this.prisma.call.findMany({
      where: { campaignId, providerLineId: null, status: 'QUEUED' }, orderBy: { id: 'asc' }, take,
    });
  }

  /**
   * Sends contacts in named batches. The name is saved on the contacts first, so when an answer is lost
   * the same batch can be looked up at Sarvam instead of being sent, and dialled, twice.
   */
  private async sendContacts(sarvam: SarvamService, campaignId: string, remoteId: string): Promise<void> {
    for (;;) {
      const batch = await this.unsent(campaignId, BATCH);
      if (batch.length === 0) return;
      const name = `batch-${batch[0]!.id}`;
      await this.setLine(batch, SENDING + name);
      await this.sendBatch(sarvam, remoteId, name, batch);
    }
  }

  private async sendBatch(sarvam: SarvamService, remoteId: string, name: string, batch: Call[]): Promise<void> {
    try {
      const cohort = await sarvam.addContacts(remoteId, name, batch.map((call) => ({
        user_phone_number: call.phone, user_identifier: call.id, app_variables: storedVariables(call),
      })));
      await this.setLine(batch, cohort.cohort_id);
    } catch (err) {
      if (!isAmbiguous(err)) await this.setLine(batch, null);
      throw err;
    }
  }

  private async setLine(batch: Call[], providerLineId: string | null): Promise<void> {
    await this.prisma.call.updateMany({ where: { id: { in: batch.map((call) => call.id) } }, data: { providerLineId } });
  }

  /** Continues a start whose answer was lost or that was interrupted. Runs only in the periodic check. */
  private async finishStart(sarvam: SarvamService, campaignId: string, remoteId: string): Promise<void> {
    const unclear = await this.prisma.call.findMany({ where: { campaignId, providerLineId: { startsWith: SENDING } } });
    if (unclear.length > 0) {
      const cohorts = (await sarvam.listCohorts(remoteId)).items ?? [];
      for (const line of new Set(unclear.map((call) => call.providerLineId!))) {
        const batch = unclear.filter((call) => call.providerLineId === line);
        const name = line.slice(SENDING.length);
        const arrived = cohorts.find((cohort) => cohort.name === name);
        if (arrived) await this.setLine(batch, arrived.cohort_id);
        else await this.sendBatch(sarvam, remoteId, name, batch);
      }
    }
    await this.sendContacts(sarvam, campaignId, remoteId);
  }

  async act(campaign: CallCampaign, action: 'pause' | 'resume' | 'cancel'): Promise<void> {
    if (!campaign.providerCampaignId) {
      if (action === 'cancel' && campaign.status === 'DRAFT') return;
      throw createError('Sarvam is still preparing this campaign. Try again in a few minutes.', 409, 'CAMPAIGN_STARTING');
    }
    const sarvam = await this.account.client(campaign.tenantId);
    try {
      await sarvam.campaignAction(campaign.providerCampaignId, action);
    } catch (err) {
      const status = await sarvam.getCampaign(campaign.providerCampaignId).then((c) => c.status, () => null);
      // Already where we want it: the answer was lost, or it ended by itself.
      const done = { pause: ['paused'], resume: ['active'], cancel: ['cancelled', 'ended'] }[action];
      if (status && done.includes(status)) return;
      if (action === 'pause' && status === 'scheduled') {
        throw createError(
          'Sarvam starts dialling about three minutes after you press start, and can only pause after that. ' +
          'Cancel the campaign to stop it now.', 409, 'CAMPAIGN_STARTING',
        );
      }
      throw sarvamError(err);
    }
  }

  async sync(campaign: CallCampaign, periodic: boolean): Promise<CallCampaign> {
    const startedAt = campaign.startedAt ?? campaign.createdAt;
    const interrupted = Date.now() - startedAt.getTime() > START_TIMEOUT_MS;
    const remoteId = campaign.providerCampaignId;
    if (!remoteId) {
      if (!interrupted) return campaign;
      return this.shared.setStatus(campaign.id, 'DRAFT', {
        startedAt: null, error: 'The start was interrupted before anyone was called. Start the campaign again.',
      });
    }

    const [sarvam, agent] = await Promise.all([
      this.account.client(campaign.tenantId),
      this.prisma.agent.findUniqueOrThrow({ where: { id: campaign.agentId } }),
    ]);
    const { status } = await sarvam.getCampaign(remoteId);
    if (periodic && interrupted && campaign.status === 'RUNNING' && ['scheduled', 'active'].includes(status)) {
      await this.finishStart(sarvam, campaign.id, remoteId);
    }

    const { appId } = sarvamAgent(agent);
    const rows = await this.prisma.call.findMany({ where: { campaignId: campaign.id } });
    const byId = new Map(rows.map((call) => [call.id, call]));
    let transcriptsLeft = 100;
    let complete = true;
    for await (const attempt of sarvamAttempts(sarvam, appId, { from: startedAt, to: new Date() }, remoteId)) {
      const call = byId.get(attempt.user_identifier ?? '');
      if (!call) continue;
      if (await applySarvamAttempt(this.calls, sarvam, appId, call, attempt, transcriptsLeft > 0)) transcriptsLeft--;
      if (transcriptsLeft === 0) complete = false;
      byId.set(call.id, await this.prisma.call.findUniqueOrThrow({ where: { id: call.id } }));
    }

    if (complete && status === 'ended') {
      await this.shared.closeRemaining(campaign.id, 'skipped', 'Sarvam finished the campaign without reaching this contact');
      return this.shared.setStatus(campaign.id, 'COMPLETED', { completedAt: new Date(), lastSyncedAt: new Date() });
    }
    if (complete && status === 'cancelled') {
      await this.shared.closeRemaining(campaign.id, 'cancelled', 'The campaign was cancelled in Sarvam');
      return this.shared.setStatus(campaign.id, 'CANCELLED', { completedAt: new Date(), lastSyncedAt: new Date() });
    }
    return this.prisma.callCampaign.update({
      where: { id: campaign.id }, data: { lastSyncedAt: new Date(), error: null },
    });
  }
}

/** Sarvam allows letters, digits, spaces, "-" and "_", at most 50 characters. */
function remoteName(campaign: CallCampaign): string {
  const readable = campaign.name.replace(/[^A-Za-z0-9 _-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40).trim();
  return `${readable || 'Campaign'} ${campaign.id.slice(0, 8)}`;
}
