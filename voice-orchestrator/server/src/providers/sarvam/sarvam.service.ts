import axios, { type AxiosInstance, isAxiosError } from 'axios';
import type { Readable } from 'node:stream';
import { logger } from '../../utils/logger';
import { ProviderApiError, ProviderAuthError } from '../omnidim/omnidim.service';

export interface SarvamCredentials {
  apiKey: string;
  apiUrl: string;
  orgId: string;
  workspaceId: string;
}

export interface SarvamOutboundPayload {
  app_config: {
    app_id: string;
    app_version: number;
    connection_config: { connection_id: string; agent_phone_number: string };
    agent_variables?: Record<string, string>;
  };
  user_config: { user_phone_number: string };
  webhook_config?: SarvamWebhookConfig;
}

export interface SarvamWebhookConfig {
  url: string;
  metadata?: Record<string, string>;
}

export interface SarvamCampaignPayload {
  name: string;
  app_config: {
    app_type: 'agent';
    app_id: string;
    app_version: number;
    attempts_per_second: number;
    connection_configs: Array<{ connection_id: string; phone_numbers: string[]; weight: number }>;
    retry_config: {
      max_retries: number;
      retry_interval_minutes: number;
      retry_on: Record<'busy' | 'no_answer' | 'failed' | 'provider_error' | 'internal_error', { enabled: boolean }>;
    };
    webhook_config?: SarvamWebhookConfig;
  };
  start_timestamp: string;
  end_timestamp: string;
  allowed_schedule: {
    allowed_start_time: string;
    allowed_end_time: string;
    allowed_days: string[];
    timezone: string;
  };
}

export interface SarvamCampaign {
  campaign_id: string;
  status: 'scheduled' | 'active' | 'paused' | 'ended' | 'cancelled';
}

export interface SarvamUser {
  user_phone_number: string;
  user_identifier: string;
  app_variables: Record<string, string>;
}

export interface SarvamCohort {
  cohort_id: string;
  name: string;
  status: 'processing' | 'completed' | 'failed';
}

/** One row of the attempts report. Times are UTC without an offset. */
export interface SarvamAttempt {
  attempt_id?: string | null;
  interaction_id?: string | null;
  user_identifier?: string | null;
  user_contact?: string | null;
  connectivity_status?: string | null;
  failure_reason?: string | null;
  ended_by?: string | null;
  next_action_status?: string | null;
  duration_in_seconds?: number | null;
  start_datetime?: string | null;
  end_datetime?: string | null;
  attempted_at?: string | null;
  retry_attempt?: number | null;
  campaign_id?: string | null;
  bot_contact_identifier?: string | null;
  agent_variables?: Record<string, unknown> | null;
}

/**
 * Client for Sarvam's Voice Agents API (https://docs.sarvam.ai/voice-agents/api/introduction).
 * Bodies are never logged: they hold phone numbers and lead details.
 */
export class SarvamService {
  private readonly http: AxiosInstance;
  private readonly workspacePath: string;
  private readonly analyticsPath: string;

  constructor(credentials: SarvamCredentials) {
    const org = encodeURIComponent(credentials.orgId);
    const workspace = encodeURIComponent(credentials.workspaceId);
    this.workspacePath = `v1/orgs/${org}/workspaces/${workspace}`;
    this.analyticsPath = `/analytics/v1/${org}/${workspace}`;
    this.http = axios.create({
      baseURL: credentials.apiUrl.replace(/\/$/, ''),
      headers: { 'X-API-Key': credentials.apiKey, Accept: 'application/json' },
      timeout: 20_000,
    });
  }

  /** Dials one number at once. */
  async createOutbound(payload: SarvamOutboundPayload): Promise<{ attempt_id?: string }> {
    return this.send('POST', `/outbounds/${this.workspacePath}/outbounds`, payload);
  }

  async listCampaigns(limit = 1): Promise<{ items?: SarvamCampaign[] }> {
    return this.send('GET', this.campaign(), undefined, { limit });
  }

  /** Sarvam has no draft: a campaign starts by itself at start_timestamp. Without contacts it dials nobody. */
  async createCampaign(payload: SarvamCampaignPayload): Promise<SarvamCampaign> {
    return this.send('POST', this.campaign(), payload);
  }

  async getCampaign(id: string): Promise<SarvamCampaign> {
    return this.send('GET', this.campaign(id));
  }

  async campaignAction(id: string, action: 'pause' | 'resume' | 'cancel'): Promise<SarvamCampaign> {
    return this.send('PUT', `${this.campaign(id)}/status`, { action });
  }

  /** Adds up to 1000 contacts to a campaign that has not ended. */
  async addContacts(campaignId: string, name: string, users: SarvamUser[]): Promise<SarvamCohort> {
    return this.send('POST', `${this.campaign(campaignId)}/cohorts/stream`, { name, users });
  }

  async listCohorts(campaignId: string): Promise<{ items?: SarvamCohort[] }> {
    return this.send('GET', `${this.campaign(campaignId)}/cohorts`, undefined, { limit: 100 });
  }

  /** Call attempts of one agent in a period, oldest first. */
  async listAttempts(
    appId: string,
    period: { from: Date; to: Date },
    options: { campaignId?: string; offset?: number } = {},
  ): Promise<{ items?: SarvamAttempt[]; total?: number }> {
    return this.send('GET', `${this.analyticsPath}/${encodeURIComponent(appId)}/attempts`, undefined, {
      start_datetime: period.from.toISOString(),
      end_datetime: period.to.toISOString(),
      sort_by: 'attempted_at',
      limit: ATTEMPTS_PAGE,
      offset: options.offset ?? 0,
      ...(options.campaignId
        ? { filter_conditions: JSON.stringify([{ field: 'campaign_id', operator: 'equals', value: options.campaignId }]) }
        : {}),
    });
  }

  async getTranscript(
    appId: string,
    interactionId: string,
  ): Promise<{ messages?: Array<{ role?: string; content?: string }> }> {
    return this.send('GET', this.interaction(appId, 'transcripts', interactionId));
  }

  /** The recording as a WAV stream. It can only be read with the API key, so there is no link to hand out. */
  async getRecording(appId: string, interactionId: string): Promise<{ stream: Readable; length?: string }> {
    try {
      const response = await this.http.get<Readable>(this.interaction(appId, 'recordings', interactionId), {
        responseType: 'stream',
        headers: { Accept: 'audio/wav' },
      });
      const length = response.headers['content-length'] as string | undefined;
      return { stream: response.data, ...(length ? { length } : {}) };
    } catch (err) {
      if (isAxiosError(err)) (err.response?.data as Readable | undefined)?.destroy();
      this.fail(err, 'GET recording');
    }
  }

  private campaign(id?: string): string {
    return `/scheduling/${this.workspacePath}/campaigns${id ? `/${encodeURIComponent(id)}` : ''}`;
  }

  private interaction(appId: string, kind: 'transcripts' | 'recordings', interactionId: string): string {
    return `${this.analyticsPath}/${encodeURIComponent(appId)}/${kind}/${encodeURIComponent(interactionId)}`;
  }

  private async send<T>(
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    data?: unknown,
    params?: Record<string, unknown>,
  ): Promise<T> {
    try {
      const response = await this.http.request<T>({ method, url, data, params });
      logger.info({ provider: 'SARVAM', method, url, status: response.status }, 'Sarvam request');
      return response.data;
    } catch (err) {
      this.fail(err, `${method} ${url}`);
    }
  }

  private fail(err: unknown, context: string): never {
    if (!isAxiosError(err)) throw err;
    const status = err.response?.status ?? 0;
    logger.warn({ provider: 'SARVAM', context, status, code: err.code }, 'Sarvam request failed');
    if (status === 401) throw new ProviderAuthError('Sarvam');
    const neverSent = ['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN'].includes(err.code ?? '');
    throw new ProviderApiError(
      status >= 400 && status < 600 ? status : 502,
      errorText(err.response?.data) ?? err.message,
      !neverSent && (status === 0 || status >= 500),
    );
  }
}

export const ATTEMPTS_PAGE = 1000;

/** Validation errors come as { detail: [{ loc, msg }] }, other refusals as a plain text. */
function errorText(data: unknown): string | null {
  if (data === null || typeof data !== 'object') return null;
  const body = data as Record<string, unknown>;
  const detail = body['detail'] ?? body['message'] ?? body['error'];
  if (typeof detail === 'string' && detail) return detail;
  if (Array.isArray(detail)) {
    const first = detail[0] as { loc?: unknown[]; msg?: unknown } | undefined;
    if (typeof first?.msg === 'string') {
      const field = first.loc?.at(-1);
      return typeof field === 'string' ? `${field}: ${first.msg}` : first.msg;
    }
  }
  if (detail !== null && typeof detail === 'object') return errorText(detail);
  return null;
}
