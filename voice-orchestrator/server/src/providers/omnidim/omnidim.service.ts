import axios, { type AxiosInstance, isAxiosError } from 'axios';
import { logger } from '../../utils/logger';
import type {
  OmnidimFullAgent,
  OmnidimAgentListResponse,
  OmnidimCreateAgentPayload,
  OmnidimDispatchCallPayload,
  OmnidimDispatchCallResponse,
  OmnidimCallLogsResponse,
  OmnidimCallLogEntry,
  OmnidimPostCallActionList,
  OmnidimPostCallActionResult,
  OmnidimSipImportPayload,
  OmnidimBulkCallPayload,
  OmnidimBulkContact,
  OmnidimAddContactsResponse,
  OmnidimBulkLinesResponse,
} from './omnidim.types';

// ── Custom errors ─────────────────────────────────────────────────────────────

export class ProviderAuthError extends Error {
  readonly statusCode = 401;
  constructor(provider: string) {
    super(`Authentication failed for provider: ${provider}. Check your API key.`);
    this.name = 'ProviderAuthError';
  }
}

export class ProviderApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    /**
     * True when we cannot know whether the provider acted on the request (timeout,
     * dropped connection, 5xx). A caller that spends money must not simply retry.
     */
    readonly ambiguous = false,
  ) {
    super(message);
    this.name = 'ProviderApiError';
  }
}

// ── Omnidim Service ───────────────────────────────────────────────────────────

/**
 * Direct HTTP client for the Omnidim REST API.
 * All outbound requests and responses are logged at INFO level so they show
 * up in normal dev/prod log output — no debug-level filtering needed.
 */
export class OmnidimService {
  private readonly http: AxiosInstance;
  private readonly baseURL: string;

  constructor(apiKey: string, apiUrl: string) {
    this.baseURL = apiUrl.replace(/\/$/, '');

    logger.info(
      { provider: 'OMNIDIM', baseURL: this.baseURL },
      'OmnidimService: initialised with credentials',
    );

    this.http = axios.create({
      baseURL: this.baseURL,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      timeout: 30_000,
    });

    // ── Request interceptor — log every outbound call ──────────────────────
    this.http.interceptors.request.use((config) => {
      const fullUrl = `${config.baseURL ?? ''}${config.url ?? ''}`;
      logger.info(
        {
          provider: 'OMNIDIM',
          outbound: true,
          method: config.method?.toUpperCase(),
          url: fullUrl,
          params: config.params as unknown,
          bodyKeys: config.data ? Object.keys(config.data as object) : undefined,
        },
        'OMNIDIM → request',
      );
      return config;
    });

    // ── Response interceptor — log every response ──────────────────────────
    this.http.interceptors.response.use(
      (response) => {
        const fullUrl = `${response.config.baseURL ?? ''}${response.config.url ?? ''}`;
        logger.info(
          {
            provider: 'OMNIDIM',
            inbound: true,
            method: response.config.method?.toUpperCase(),
            url: fullUrl,
            status: response.status,
            dataKeys: response.data && typeof response.data === 'object'
              ? Object.keys(response.data as object).slice(0, 10)
              : undefined,
          },
          'OMNIDIM ← response',
        );
        return response;
      },
      (err: unknown) => {
        if (isAxiosError(err)) {
          const fullUrl = `${err.config?.baseURL ?? ''}${err.config?.url ?? ''}`;
          logger.error(
            {
              provider: 'OMNIDIM',
              inbound: true,
              method: err.config?.method?.toUpperCase(),
              url: fullUrl,
              status: err.response?.status,
              responseBody: err.response?.data,
              axiosMessage: err.message,
            },
            'OMNIDIM ← error response',
          );
        }
        return Promise.reject(err);
      },
    );
  }

  private handleError(err: unknown, context: string): never {
    if (isAxiosError(err)) {
      const status = err.response?.status ?? 0;
      const body = err.response?.data as
        | { message?: unknown; error?: unknown; error_description?: unknown }
        | undefined;
      const message =
        [body?.error_description, body?.message, body?.error].find(
          (v): v is string => typeof v === 'string' && v.length > 0,
        ) ?? err.message;

      if (status === 401) {
        throw new ProviderAuthError('Omnidim');
      }
      const refusedBeforeSending = ['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN'].includes(err.code ?? '');
      throw new ProviderApiError(
        status >= 400 && status < 600 ? status : 502,
        message,
        !refusedBeforeSending && (status === 0 || status >= 500),
      );
    }
    // Network errors (ENOTFOUND, ECONNREFUSED, etc.) — wrap with URL context
    const networkMessage = err instanceof Error ? err.message : String(err);
    throw new ProviderApiError(
      502,
      `${networkMessage} [baseURL: ${this.baseURL}, context: ${context}]`,
    );
  }

  /** GET /agents — paginated list */
  async listAgents(page = 1, pageSize = 50): Promise<OmnidimAgentListResponse> {
    try {
      const { data } = await this.http.get<OmnidimAgentListResponse>('/agents', {
        params: { pageno: page, pagesize: pageSize },
      });
      return data;
    } catch (err) {
      this.handleError(err, 'listAgents');
    }
  }

  /** GET /agents/{agent_id} — full config */
  async getAgent(agentId: string): Promise<OmnidimFullAgent> {
    try {
      const { data } = await this.http.get<OmnidimFullAgent>(`/agents/${agentId}`);
      return data;
    } catch (err) {
      this.handleError(err, 'getAgent');
    }
  }

  /** POST /agents/create */
  async createAgent(payload: OmnidimCreateAgentPayload): Promise<OmnidimFullAgent> {
    try {
      const { data } = await this.http.post<OmnidimFullAgent>('/agents/create', payload);
      return data;
    } catch (err) {
      this.handleError(err, 'createAgent');
    }
  }

  /** PUT /agents/{agent_id} */
  async updateAgent(
    agentId: string,
    payload: Partial<OmnidimCreateAgentPayload>,
  ): Promise<OmnidimFullAgent> {
    try {
      const { data } = await this.http.put<OmnidimFullAgent>(`/agents/${agentId}`, payload);
      return data;
    } catch (err) {
      this.handleError(err, 'updateAgent');
    }
  }

  /** DELETE /agents/{agent_id} */
  async deleteAgent(agentId: string): Promise<void> {
    try {
      await this.http.delete(`/agents/${agentId}`);
    } catch (err) {
      this.handleError(err, 'deleteAgent');
    }
  }

  // ── Call methods ────────────────────────────────────────────────────────────

  /** POST /calls/dispatch */
  async dispatchCall(payload: OmnidimDispatchCallPayload): Promise<OmnidimDispatchCallResponse> {
    try {
      const { data } = await this.http.post<OmnidimDispatchCallResponse>('/calls/dispatch', payload);
      return data;
    } catch (err) {
      this.handleError(err, 'dispatchCall');
    }
  }

  /** GET /calls/logs — paginated list with optional filters */
  async getCallLogs(opts: {
    pageno?: number;
    pagesize?: number;
    agentid?: number;
    call_status?: string;
  }): Promise<OmnidimCallLogsResponse> {
    try {
      const { data } = await this.http.get<OmnidimCallLogsResponse>('/calls/logs', {
        params: opts,
      });
      return data;
    } catch (err) {
      this.handleError(err, 'getCallLogs');
    }
  }

  /** GET /calls/logs/{call_log_id} */
  async getCallLog(callLogId: string): Promise<OmnidimCallLogEntry> {
    try {
      const { data } = await this.http.get<OmnidimCallLogEntry>(`/calls/logs/${callLogId}`);
      return data;
    } catch (err) {
      this.handleError(err, 'getCallLog');
    }
  }

  // ── Post-call webhooks ──────────────────────────────────────────────────────

  /** GET /agents/{agent_id}/post-call-actions */
  async listPostCallActions(agentId: string): Promise<OmnidimPostCallActionList> {
    return this.send('GET', `/agents/${encodeURIComponent(agentId)}/post-call-actions`);
  }

  /** POST /agents/{agent_id}/post-call-actions. Adds to the agent, never replaces its other actions. */
  async createPostCallWebhook(agentId: string, url: string): Promise<OmnidimPostCallActionResult> {
    return this.send('POST', `/agents/${encodeURIComponent(agentId)}/post-call-actions`, {
      type: 'webhook',
      url,
      include: ['summary', 'extracted_variables', 'fullConversation', 'sentiment'],
      trigger_call_statuses: ['completed', 'voicemail_detected', 'failed', 'no-answer', 'busy', 'canceled'],
    });
  }

  // ── Phone numbers ───────────────────────────────────────────────────────────

  /** GET /phone_number/list */
  async listPhoneNumbers(page = 1, pageSize = 100): Promise<Record<string, unknown>> {
    return this.send('GET', '/phone_number/list', undefined, { pageno: page, pagesize: pageSize });
  }

  /** POST /phone_number/import/sip. Connects a number the customer already owns. */
  async importSipNumber(payload: OmnidimSipImportPayload): Promise<Record<string, unknown>> {
    return this.send('POST', '/phone_number/import/sip', payload);
  }

  /** POST /phone_number/attach */
  async attachPhoneNumber(
    phoneNumberId: number,
    agentId: number,
    direction: 'inbound' | 'outbound',
  ): Promise<Record<string, unknown>> {
    return this.send('POST', '/phone_number/attach', {
      phone_number_id: phoneNumberId,
      agent_id: agentId,
      direction,
    });
  }

  // ── Bulk calls (campaigns) ──────────────────────────────────────────────────

  /** POST /calls/bulk_call/create. Always a draft: nothing is dialled until startBulkCall. */
  async createBulkCallDraft(payload: OmnidimBulkCallPayload): Promise<Record<string, unknown>> {
    return this.send('POST', '/calls/bulk_call/create', { ...payload, save_as_draft: true });
  }

  /** POST /calls/bulk_call/{id}/add_contacts (at most 1000 per request) */
  async addBulkCallContacts(
    campaignId: string,
    contacts: OmnidimBulkContact[],
  ): Promise<OmnidimAddContactsResponse> {
    return this.send('POST', `/calls/bulk_call/${campaignId}/add_contacts`, { contacts });
  }

  async startBulkCall(campaignId: string): Promise<Record<string, unknown>> {
    return this.send('POST', `/calls/bulk_call/${campaignId}/start`, {});
  }

  async bulkCallAction(campaignId: string, action: 'pause' | 'resume'): Promise<Record<string, unknown>> {
    return this.send('PUT', `/calls/bulk_call/${campaignId}`, { action });
  }

  async cancelBulkCall(campaignId: string): Promise<Record<string, unknown>> {
    return this.send('DELETE', `/calls/bulk_call/${campaignId}`);
  }

  /** Daily calling hours. Times are hours as decimals (9.5 = 09:30). */
  async setBulkCallHours(
    campaignId: string,
    hours: { start: number; stop: number; timezone: string },
    startDaily = true,
  ): Promise<Record<string, unknown>> {
    return this.send('PUT', `/calls/bulk_call/${campaignId}/daily-time-control`, {
      enable_daily_hard_stop: true,
      enable_daily_auto_start: startDaily,
      daily_start_time: hours.start,
      daily_start_timezone: hours.timezone,
      daily_stop_time: hours.stop,
      daily_stop_timezone: hours.timezone,
    });
  }

  async getBulkCallLiveStatus(campaignId: string): Promise<Record<string, unknown>> {
    return this.send('GET', `/bulk-call/${campaignId}/live-status`);
  }

  async getBulkCallLines(campaignId: string, cursor?: string): Promise<OmnidimBulkLinesResponse> {
    return this.send('GET', `/calls/bulk_call/${campaignId}/lines`, undefined, {
      pagesize: 150,
      ...(cursor ? { cursor } : {}),
    });
  }

  private async send<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    data?: unknown,
    params?: Record<string, unknown>,
  ): Promise<T> {
    try {
      const response = await this.http.request<T>({ method, url, data, params });
      return response.data;
    } catch (err) {
      this.handleError(err, `${method} ${url}`);
    }
  }
}
