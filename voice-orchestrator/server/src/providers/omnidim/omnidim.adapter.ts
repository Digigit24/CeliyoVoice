import type {
  IVoiceProvider,
  AgentCreatePayload,
  AgentUpdatePayload,
  ProviderAgentResponse,
  ProviderCallResponse,
  CallStatusResponse,
  StartCallPayload,
  NormalizedWebhookEvent,
  ProviderCredentials,
} from '../interfaces/voiceProvider.interface';
import { fromOmnidimWebhook, toOmnidimAgent, toOmnidimAgentUpdate } from './omnidim.mapper';
import { OmnidimService, ProviderApiError } from './omnidim.service';
import type { OmnidimWebhookPayload } from './omnidim.types';

/** IVoiceProvider on top of OmnidimService, which owns the HTTP calls and error handling. */
export class OmnidimAdapter implements IVoiceProvider {
  readonly providerType = 'OMNIDIM' as const;
  private readonly api: OmnidimService;

  constructor(credentials: ProviderCredentials) {
    this.api = new OmnidimService(credentials.apiKey, credentials.apiUrl);
  }

  async createAgent(payload: AgentCreatePayload): Promise<ProviderAgentResponse> {
    const agent = await this.api.createAgent(toOmnidimAgent(payload));
    return { providerAgentId: String(agent.id), raw: agent as Record<string, unknown> };
  }

  async updateAgent(providerAgentId: string, payload: AgentUpdatePayload): Promise<void> {
    await this.api.updateAgent(providerAgentId, toOmnidimAgentUpdate(payload));
  }

  async deleteAgent(providerAgentId: string): Promise<void> {
    await this.api.deleteAgent(providerAgentId);
  }

  async startCall(params: StartCallPayload): Promise<ProviderCallResponse> {
    const response = await this.api.dispatchCall({
      agent_id: Number(params.providerAgentId),
      to_number: params.phone,
      metadata: { ...params.metadata, celiyo_call_id: params.callId },
    });
    return {
      providerCallId: String(response.requestId ?? response.call_id ?? response.id ?? ''),
      status: response.status ?? 'dispatched',
      raw: response,
    };
  }

  /** Omnidim has no documented way to hang up a live call through its API. */
  async endCall(_providerCallId: string): Promise<void> {
    throw new ProviderApiError(409, 'OmniDimension cannot end a call that has already been placed');
  }

  /** providerCallId is a dispatch request id, which Omnidim only exposes inside its call log. */
  async getCallStatus(providerCallId: string): Promise<CallStatusResponse> {
    const { call_log_data: logs = [] } = await this.api.getCallLogs({ pageno: 1, pagesize: 100 });
    const log = logs.find((entry) => {
      const request = entry['call_request_id'];
      const id = request !== null && typeof request === 'object' ? (request as { id?: unknown }).id : request;
      return String(id) === providerCallId;
    });
    if (!log) throw new ProviderApiError(404, 'Call not found in the OmniDimension call log');
    return {
      providerCallId,
      status: log.call_status ?? 'unknown',
      duration: log.call_duration_in_seconds,
      recordingUrl: log.recording_url || undefined,
      raw: log as Record<string, unknown>,
    };
  }

  async handleWebhook(
    payload: Record<string, unknown>,
    _headers: Record<string, string>,
  ): Promise<NormalizedWebhookEvent> {
    return fromOmnidimWebhook(payload as unknown as OmnidimWebhookPayload);
  }
}
