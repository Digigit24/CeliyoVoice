import type { Call, PrismaClient, PostCallAction } from '@prisma/client';
import { Prisma } from '@prisma/client';
import axios from 'axios';
import { z } from 'zod';
import type { NormalizedPostCallData } from '../providers/interfaces/postCall.interface';
import { normalizeOmnidimPostCall } from '../providers/omnidim/omnidim.postCall';
import { normalizeBolnaPostCall } from '../providers/bolna/bolna.postCall';
import type { VoiceProvider } from '@prisma/client';
import { logger } from '../utils/logger';
import { forwardToSmartHR, type SmartHRStatus, type SmartHRScore } from '../webhooks/smarthr.forwarder';

// ── Registry of per-provider normalizers ──────────────────────────────────────

const POST_CALL_NORMALIZERS: Record<VoiceProvider, typeof normalizeOmnidimPostCall> = {
  OMNIDIM: normalizeOmnidimPostCall,
  BOLNA: normalizeBolnaPostCall,
  // Sarvam only reports to a tenant's own webhook URL, handled in service/sarvamCalls.ts.
  SARVAM: () => null,
};

// ── Input validation schemas ──────────────────────────────────────────────────

export const CreatePostCallActionSchema = z.object({
  name: z.string().min(1).max(120),
  type: z.enum(['WEBHOOK']).default('WEBHOOK'),
  config: z.object({
    url: z.string().url('Must be a valid URL'),
    method: z.enum(['POST', 'PUT', 'PATCH']).default('POST'),
    /** Custom headers forwarded with every request */
    headers: z.record(z.string()).optional().default({}),
    /** Whether to include the full raw provider payload in the body */
    includeRawPayload: z.boolean().optional().default(false),
    /**
     * Optional HMAC secret.  If set, the outbound request will include a
     * X-Webhook-Signature: sha256=<hmac> header so the receiver can verify.
     */
    secret: z.string().optional(),
  }),
  isEnabled: z.boolean().optional().default(true),
});

export const UpdatePostCallActionSchema = CreatePostCallActionSchema.partial();

export type CreatePostCallActionInput = z.infer<typeof CreatePostCallActionSchema>;
export type UpdatePostCallActionInput = z.infer<typeof UpdatePostCallActionSchema>;

// ── Action webhook config shape ───────────────────────────────────────────────

interface WebhookActionConfig {
  url: string;
  method: 'POST' | 'PUT' | 'PATCH';
  headers: Record<string, string>;
  includeRawPayload: boolean;
  secret?: string;
}

// ── PostCallService ───────────────────────────────────────────────────────────

export class PostCallService {
  constructor(private readonly prisma: PrismaClient) {}

  // ── Normalise raw provider payload ─────────────────────────────────────────

  normalizePayload(
    provider: VoiceProvider,
    raw: Record<string, unknown>,
  ): NormalizedPostCallData | null {
    const normalizer = POST_CALL_NORMALIZERS[provider];
    if (!normalizer) return null;
    return normalizer(raw);
  }

  // ── Core processor (called by webhook worker) ─────────────────────────────

  /**
   * 1. Match the call in our DB (by providerCallId, agent+phone, or best-effort).
   * 2. Update the Call row with summary/sentiment/extractedVars/cost/recording.
   * 3. Execute all enabled PostCallActions for the agent.
   */
  async process(
    provider: VoiceProvider,
    raw: Record<string, unknown>,
    /** The call the webhook worker already matched, so both agree on one row. */
    matchedCall?: Call | null,
  ): Promise<void> {
    const data = this.normalizePayload(provider, raw);
    if (!data) {
      logger.debug({ provider }, 'PostCallService: payload is not a post-call event, skipping');
      return;
    }

    logger.info({ provider, providerCallId: data.providerCallId, agentName: data.agentName }, 'Processing post-call event');

    // ── Step 1: find the Call record ─────────────────────────────────────────
    const call = matchedCall ?? (await this.findCall(data));

    if (!call) {
      logger.warn({ provider, providerCallId: data.providerCallId }, 'PostCall: no matching call found — data logged but actions skipped');
      return;
    }

    // ── Step 2: update Call with post-call data ───────────────────────────────
    // Defensive coercion: providers occasionally send a bool (e.g. Omnidim
    // ships `recording_url: false` for no-answer / declined calls). Drop any
    // non-string value so Prisma doesn't reject the whole update.
    const str = (v: unknown): string | undefined =>
      typeof v === 'string' && v.length > 0 ? v : undefined;
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined;

    const endedAt = call.endedAt ?? new Date();
    await this.prisma.call.update({
      where: { id: call.id },
      data: {
        status: this.mapStatus(data.callStatus),
        duration: num(data.durationSeconds) ?? undefined,
        recordingUrl: str(data.recordingUrl) ?? undefined,
        transcript: str(data.transcript) ?? undefined,
        summary: str(data.summary) ?? undefined,
        sentiment: str(data.sentiment) ?? undefined,
        extractedVariables: data.extractedVariables
          ? (data.extractedVariables as Prisma.InputJsonValue)
          : undefined,
        cost: num(data.cost) != null ? new Prisma.Decimal(data.cost as number) : undefined,
        endedAt,
      },
    });

    logger.info({ callId: call.id, sentiment: data.sentiment }, 'Post-call data saved to Call');

    // ── Forward terminal event to SmartHR (call_id = our internal Call.id) ────
    const score = extractScore(data);
    const status = smartHRStatusFromProvider(data.callStatus);
    // Spec: duration=0 when the candidate never picked up (no_answer / busy).
    const duration =
      data.durationSeconds ?? (status === 'no_answer' || status === 'busy' ? 0 : undefined);

    void forwardToSmartHR({
      call_id: call.id,
      status,
      ...(duration !== undefined ? { duration } : {}),
      ...(call.startedAt ? { started_at: call.startedAt.toISOString() } : {}),
      ended_at: endedAt.toISOString(),
      ...(data.transcript ? { transcript: data.transcript } : {}),
      ...(data.recordingUrl ? { recording_url: data.recordingUrl } : {}),
      ...(data.summary ? { summary: data.summary } : {}),
      ...(score ? { score } : {}),
      ...(status !== 'completed' && data.callStatus
        ? { error_message: data.callStatus }
        : {}),
    });

    // ── Step 3: find the agent and execute configured actions ─────────────────
    await this.runActions(call, data);
  }

  /** Runs every enabled post-call action configured on the call's agent. */
  async runActions(call: Call, data: NormalizedPostCallData): Promise<void> {
    const actions = await this.prisma.postCallAction.findMany({
      where: { agentId: call.agentId, tenantId: call.tenantId, isEnabled: true },
    });

    if (actions.length === 0) return;

    logger.info({ callId: call.id, actionCount: actions.length }, 'Executing post-call actions');

    await Promise.allSettled(
      actions.map((action) => this.executeAction(action, call.id, call.tenantId, data)),
    );
  }

  // ── Call matching ─────────────────────────────────────────────────────────

  /**
   * Finds the call a payload belongs to. This path serves the shared webhook URL, whose
   * sender is not tied to a tenant, so a guess is only accepted when it is unambiguous:
   * exactly one agent in the whole database matches, and the call has not ended yet.
   * Calls started from DigiCRM are never matched here (they use a per-tenant URL).
   */
  private async findCall(data: NormalizedPostCallData): Promise<Call | null> {
    // 1st: match by providerCallId (most reliable)
    if (data.providerCallId) {
      const call = await this.prisma.call.findFirst({
        where: { providerCallId: data.providerCallId, provider: data.provider, source: null },
      });
      if (call) return call;
    }

    if (!data.toNumber) return null;

    // 2nd: provider agent id + phone. 3rd: agent name + phone.
    const candidates: Prisma.AgentWhereInput[] = [];
    if (data.agentProviderAgentId) candidates.push({ providerAgentId: data.agentProviderAgentId });
    if (data.agentName) candidates.push({ name: data.agentName });

    for (const where of candidates) {
      const agents = await this.prisma.agent.findMany({
        where: { ...where, provider: data.provider },
        select: { id: true },
        take: 2,
      });
      const [agent] = agents;
      if (!agent || agents.length > 1) continue;
      const call = await this.prisma.call.findFirst({
        where: {
          agentId: agent.id,
          phone: data.toNumber,
          source: null,
          status: { notIn: ['COMPLETED', 'FAILED', 'CANCELLED'] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (call) return call;
    }

    return null;
  }

  // ── Action execution ──────────────────────────────────────────────────────

  private async executeAction(
    action: PostCallAction,
    callId: string,
    tenantId: string,
    data: NormalizedPostCallData,
  ): Promise<void> {
    const cfg = action.config as unknown as WebhookActionConfig;
    const startedAt = Date.now();

    // Build outbound payload
    const body: Record<string, unknown> = {
      event: 'call.completed',
      timestamp: new Date().toISOString(),
      call: {
        id: callId,
        providerCallId: data.providerCallId,
        toNumber: data.toNumber,
        fromNumber: data.fromNumber,
        direction: data.direction,
        durationSeconds: data.durationSeconds,
        status: data.callStatus,
        recordingUrl: data.recordingUrl,
        transcript: data.transcript,
        summary: data.summary,
        sentiment: data.sentiment,
        sentimentDetails: data.sentimentDetails,
        extractedVariables: data.extractedVariables ?? {},
        cost: data.cost,
      },
      agent: {
        name: data.agentName,
        providerAgentId: data.agentProviderAgentId,
        provider: data.provider,
      },
      provider: data.provider,
    };

    if (cfg.includeRawPayload) {
      body['rawPayload'] = data.rawPayload;
    }

    // Build headers
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'CeliyoVoice-PostCall/1.0',
      ...cfg.headers,
    };

    // HMAC signature if secret configured
    if (cfg.secret) {
      const crypto = await import('crypto');
      const sig = crypto
        .createHmac('sha256', cfg.secret)
        .update(JSON.stringify(body))
        .digest('hex');
      headers['X-Webhook-Signature'] = `sha256=${sig}`;
    }

    try {
      const response = await axios({
        method: cfg.method ?? 'POST',
        url: cfg.url,
        headers,
        data: body,
        timeout: 10_000,
        validateStatus: () => true, // don't throw on 4xx/5xx
      });

      await this.prisma.postCallExecution.create({
        data: {
          tenantId,
          actionId: action.id,
          callId,
          status: response.status < 400 ? 'SUCCESS' : 'FAILED',
          requestPayload: body as Prisma.InputJsonValue,
          responseStatus: response.status,
          responseBody: String(response.data ?? '').slice(0, 4000),
        },
      });

      logger.info({ actionId: action.id, callId, status: response.status, ms: Date.now() - startedAt }, 'Post-call action executed');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.prisma.postCallExecution.create({
        data: {
          tenantId,
          actionId: action.id,
          callId,
          status: 'FAILED',
          requestPayload: body as Prisma.InputJsonValue,
          error: message,
        },
      });
      logger.error({ actionId: action.id, callId, err: message }, 'Post-call action failed');
    }
  }

  // ── CRUD: PostCallActions ─────────────────────────────────────────────────

  async listActions(tenantId: string, agentId: string) {
    return this.prisma.postCallAction.findMany({
      where: { tenantId, agentId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async createAction(tenantId: string, agentId: string, input: CreatePostCallActionInput) {
    // Verify agent belongs to tenant
    const agent = await this.prisma.agent.findFirst({ where: { id: agentId, tenantId } });
    if (!agent) throw Object.assign(new Error('Agent not found'), { statusCode: 404 });

    return this.prisma.postCallAction.create({
      data: {
        tenantId,
        agentId,
        name: input.name,
        type: input.type,
        config: input.config as Prisma.InputJsonValue,
        isEnabled: input.isEnabled ?? true,
      },
    });
  }

  async updateAction(id: string, tenantId: string, input: UpdatePostCallActionInput) {
    const existing = await this.prisma.postCallAction.findFirst({ where: { id, tenantId } });
    if (!existing) throw Object.assign(new Error('Action not found'), { statusCode: 404 });

    return this.prisma.postCallAction.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.type !== undefined ? { type: input.type } : {}),
        ...(input.config !== undefined ? { config: input.config as Prisma.InputJsonValue } : {}),
        ...(input.isEnabled !== undefined ? { isEnabled: input.isEnabled } : {}),
      },
    });
  }

  async deleteAction(id: string, tenantId: string) {
    const existing = await this.prisma.postCallAction.findFirst({ where: { id, tenantId } });
    if (!existing) throw Object.assign(new Error('Action not found'), { statusCode: 404 });
    await this.prisma.postCallAction.delete({ where: { id } });
  }

  async listExecutions(tenantId: string, agentId: string, limit = 50) {
    return this.prisma.postCallExecution.findMany({
      where: { tenantId, action: { agentId } },
      orderBy: { executedAt: 'desc' },
      take: limit,
      include: { action: { select: { name: true, type: true } } },
    });
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private mapStatus(providerStatus?: string): import('@prisma/client').CallStatus | undefined {
    if (!providerStatus) return undefined;
    const s = providerStatus.toLowerCase();
    if (s === 'completed') return 'COMPLETED';
    if (['failed', 'busy', 'no-answer', 'no_answer', 'voicemail_detected'].includes(s)) return 'FAILED';
    if (s === 'cancelled' || s === 'canceled') return 'CANCELLED';
    return undefined;
  }
}

// ── SmartHR forwarding helpers ────────────────────────────────────────────────

function smartHRStatusFromProvider(providerStatus?: string): SmartHRStatus {
  const s = providerStatus?.toLowerCase();
  if (s === 'completed') return 'completed';
  if (s === 'busy') return 'busy';
  if (s === 'no-answer' || s === 'no_answer') return 'no_answer';
  // Anything else terminal (failed / cancelled / unknown) maps to failed.
  return 'failed';
}

/**
 * Pulls a SmartHR-shaped score object out of the normalized post-call data.
 *
 * Omnidim's "Extracted Variables" feature is flat key-value, so we configure
 * the agent with `score_communication`, `score_knowledge`, … and reassemble
 * them here. Values arrive as strings ("8", "7.5") or as the literal
 * "Not provided" when the extractor couldn't derive a number — we drop the
 * latter cleanly. We also accept the legacy nested `score: { ... }` shape
 * for backward compatibility with hand-crafted test payloads.
 */
function extractScore(data: NormalizedPostCallData): SmartHRScore | undefined {
  const ev = data.extractedVariables ?? {};

  const num = (v: unknown): number | undefined => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') {
      const s = v.trim();
      if (!s || /^not[ _-]?provided$/i.test(s) || /^n\/?a$/i.test(s)) return undefined;
      const parsed = Number(s);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  };

  // Accept arrays of strings, OR a comma-separated string (Omnidim's
  // extractor often returns lists as a single comma-joined string).
  const strList = (v: unknown): string[] | undefined => {
    if (Array.isArray(v)) {
      const arr = v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      return arr.length ? arr : undefined;
    }
    if (typeof v === 'string') {
      const s = v.trim();
      if (!s || /^not[ _-]?provided$/i.test(s)) return undefined;
      const parts = s.split(/[,;]\s*/).map((p) => p.trim()).filter(Boolean);
      return parts.length ? parts : undefined;
    }
    return undefined;
  };
  const str = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const s = v.trim();
    if (!s || /^not[ _-]?provided$/i.test(s)) return undefined;
    return s;
  };

  // Legacy nested shape: { score: { communication, knowledge, ... } }
  const nested = ev['score'];
  const r =
    nested != null && typeof nested === 'object' && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : {};

  // Prefer flat `score_*` keys (Omnidim production), fall back to nested.
  const pick = (flatKey: string, nestedKey: string): unknown =>
    ev[flatKey] ?? r[nestedKey];

  const score: SmartHRScore = {};
  const c = num(pick('score_communication', 'communication'));
  const k = num(pick('score_knowledge', 'knowledge'));
  const cf = num(pick('score_confidence', 'confidence'));
  const rl = num(pick('score_relevance', 'relevance'));
  const ov = num(pick('score_overall', 'overall'));
  if (c !== undefined) score.communication = c;
  if (k !== undefined) score.knowledge = k;
  if (cf !== undefined) score.confidence = cf;
  if (rl !== undefined) score.relevance = rl;
  if (ov !== undefined) score.overall = ov;

  const strengths = strList(pick('score_strengths', 'strengths'));
  const weaknesses = strList(pick('score_weaknesses', 'weaknesses'));
  if (strengths) score.strengths = strengths;
  if (weaknesses) score.weaknesses = weaknesses;

  // Surface recommendation/summary into detailed_feedback so SmartHR can
  // map them onto its Scorecard.recommendation / Scorecard.summary columns
  // without us having to extend the typed payload schema.
  const recommendation = str(ev['score_recommendation']);
  const scoreSummary = str(ev['score_summary']);
  if (recommendation || scoreSummary) {
    score.detailed_feedback = {
      ...(recommendation ? { recommendation } : {}),
      ...(scoreSummary ? { summary: scoreSummary } : {}),
    };
  }

  return Object.keys(score).length > 0 ? score : undefined;
}
