import type {
  AgentCreatePayload,
  AgentUpdatePayload,
  NormalizedWebhookEvent,
} from '../interfaces/voiceProvider.interface';
import type { OmnidimContextBreakdown, OmnidimCreateAgentPayload, OmnidimWebhookPayload } from './omnidim.types';

/**
 * Omnidim keeps an agent's instructions as titled sections. Importing an agent joins them as
 * "## title" blocks (agentImport.service.ts), so split on the same headings when sending them back.
 */
export function toContextBreakdown(systemPrompt: string): OmnidimContextBreakdown[] {
  const parts = systemPrompt.split(/^## (.*)$/m);
  const sections: OmnidimContextBreakdown[] = [];
  const intro = parts[0]?.trim();
  if (intro) sections.push({ title: 'Instructions', body: intro, is_enabled: true });
  for (let i = 1; i < parts.length; i += 2) {
    sections.push({ title: parts[i]?.trim() || 'Instructions', body: (parts[i + 1] ?? '').trim(), is_enabled: true });
  }
  return sections;
}

export function toOmnidimAgent(payload: AgentCreatePayload): OmnidimCreateAgentPayload {
  return {
    name: payload.name,
    context_breakdown: toContextBreakdown(payload.systemPrompt),
    ...(payload.welcomeMessage ? { welcome_message: payload.welcomeMessage } : {}),
  };
}

/** Voice and language are chosen in Omnidim's own editor and are not overwritten from here. */
export function toOmnidimAgentUpdate(payload: AgentUpdatePayload): Partial<OmnidimCreateAgentPayload> {
  return {
    ...(payload.name !== undefined ? { name: payload.name } : {}),
    ...(payload.systemPrompt !== undefined ? { context_breakdown: toContextBreakdown(payload.systemPrompt) } : {}),
    ...(payload.welcomeMessage !== undefined ? { welcome_message: payload.welcomeMessage } : {}),
  };
}

export function fromOmnidimWebhook(payload: OmnidimWebhookPayload): NormalizedWebhookEvent {
  // Omnidim ships two webhook shapes:
  //   (A) Real-time event shape:      { event, call_id, data: {...} }
  //   (B) Post-call summary shape:    { call_id, call_request_id, call_status, call_duration, call_report: {...} }
  // The post-call shape has no `event` field, so we infer one from call_status.
  const raw = payload as unknown as Record<string, unknown>;
  const rawEvent = typeof raw['event'] === 'string' ? (raw['event'] as string) : undefined;
  const callStatus =
    typeof raw['call_status'] === 'string' ? (raw['call_status'] as string) : undefined;

  // Prefer call_request_id (matches the dispatch `requestId` we already store
  // as providerCallId); fall back to call_id. Coerce either to string.
  const idSource = raw['call_request_id'] ?? raw['call_id'];
  const providerCallId =
    idSource != null && typeof idSource !== 'object'
      ? String(idSource)
      : idSource != null &&
          typeof idSource === 'object' &&
          (idSource as Record<string, unknown>)['id'] != null
        ? String((idSource as Record<string, unknown>)['id'])
        : '';

  const event: NormalizedWebhookEvent = {
    provider: 'OMNIDIM',
    eventType: normalizeOmnidimEvent(rawEvent, callStatus),
    providerCallId,
    internalCallId: typeof raw['reference_id'] === 'string' ? (raw['reference_id'] as string) : undefined,
    raw,
  };

  // Real-time shape: data.{transcript,summary,duration,recording_url,tool_*}
  const data = (raw['data'] ?? {}) as Record<string, unknown>;
  if (typeof data['transcript'] === 'string') event.transcript = data['transcript'] as string;
  if (typeof data['summary'] === 'string') event.summary = data['summary'] as string;
  if (typeof data['duration'] === 'number') event.duration = data['duration'] as number;
  if (typeof data['recording_url'] === 'string') event.recordingUrl = data['recording_url'] as string;

  // Post-call shape: flat fields on payload + nested call_report
  if (event.duration === undefined && typeof raw['call_duration'] === 'number') {
    event.duration = raw['call_duration'] as number;
  }
  const report = (raw['call_report'] ?? {}) as Record<string, unknown>;
  if (!event.transcript && typeof report['full_conversation'] === 'string') {
    event.transcript = report['full_conversation'] as string;
  }
  if (!event.summary && typeof report['summary'] === 'string') {
    event.summary = report['summary'] as string;
  }
  if (!event.recordingUrl && typeof raw['recording_url'] === 'string') {
    event.recordingUrl = raw['recording_url'] as string;
  }

  if (typeof data['tool_name'] === 'string') {
    event.toolRequest = {
      toolName: data['tool_name'] as string,
      parameters: (data['tool_parameters'] ?? {}) as Record<string, unknown>,
      requestId:
        (data['tool_request_id'] as string | undefined) ?? `${providerCallId}-tool`,
    };
  }

  return event;
}

function normalizeOmnidimEvent(event: string | undefined, callStatus?: string): string {
  const map: Record<string, string> = {
    'call.started': 'CALL_STARTED',
    'call.ringing': 'CALL_RINGING',
    'call.connected': 'CALL_CONNECTED',
    'call.ended': 'CALL_ENDED',
    'call.completed': 'CALL_ENDED',
    'call.failed': 'ERROR',
    'transcript.update': 'TRANSCRIPT_UPDATE',
    'transcript.final': 'TRANSCRIPT_FINAL',
    'tool.requested': 'TOOL_REQUESTED',
    'tool.completed': 'TOOL_COMPLETED',
    'tool.failed': 'TOOL_FAILED',
    'agent.action': 'AGENT_ACTION',
  };
  if (event) return map[event.toLowerCase()] ?? event.toUpperCase();

  // No event field — fall back to call_status from post-call shape.
  const s = callStatus?.toLowerCase();
  if (s === 'completed') return 'CALL_ENDED';
  if (s && ['failed', 'busy', 'no-answer', 'no_answer', 'voicemail_detected', 'canceled', 'cancelled'].includes(s)) {
    return 'ERROR';
  }
  return 'UNKNOWN';
}
