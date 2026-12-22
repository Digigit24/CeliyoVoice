import type { Agent, Prisma, PrismaClient } from '@prisma/client';
import { createError } from '../api/middleware/errorHandler';
import { AgentImportService } from '../agents/agentImport.service';
import { config } from '../core/config';
import {
  OmnidimService,
  ProviderApiError,
  ProviderAuthError,
} from '../providers/omnidim/omnidim.service';
import type { OmnidimSipImportPayload } from '../providers/omnidim/omnidim.types';
import { clearProviderCache } from '../providers/providerRouter';
import { decrypt, encrypt } from '../utils/crypto';
import { logger } from '../utils/logger';
import { tenantWebhookUrl } from './service.auth';

/**
 * The tenant's own OmniDimension client.
 *
 * Unlike resolveCredentials() this never falls back to the shared OMNIDIM_API_KEY from the
 * environment: calls cost money, and a tenant without a key must not spend someone else's.
 */
export async function tenantOmnidim(prisma: PrismaClient, tenantId: string): Promise<OmnidimService> {
  const credential = await prisma.providerCredential.findUnique({
    where: { tenantId_provider: { tenantId, provider: 'OMNIDIM' } },
  });
  if (!credential?.isActive) {
    throw createError('Add your OmniDimension API key first', 409, 'PROVIDER_NOT_CONNECTED');
  }
  return new OmnidimService(decrypt(credential.apiKey), credential.apiUrl?.trim() || config.providers.omnidim.apiUrl);
}

/** Turns a provider failure into an error the CRM can show as it is. */
export function providerError(err: unknown): Error {
  if (err instanceof ProviderAuthError) {
    return createError('OmniDimension refused the API key. Check the key in the AI calling setup.', 409, 'PROVIDER_AUTH');
  }
  if (err instanceof ProviderApiError) {
    if (err.ambiguous) {
      return createError('OmniDimension did not answer. Try again in a minute.', 409, 'PROVIDER_UNAVAILABLE');
    }
    return createError(`OmniDimension: ${err.message}`, 409, 'PROVIDER_REJECTED');
  }
  return err as Error;
}

export class OmnidimAccountService {
  constructor(private readonly prisma: PrismaClient) {}

  async status(tenantId: string) {
    const [credential, agents] = await Promise.all([
      this.prisma.providerCredential.findUnique({
        where: { tenantId_provider: { tenantId, provider: 'OMNIDIM' } },
        select: { isActive: true, updatedAt: true },
      }),
      this.prisma.agent.count({ where: this.callableAgents(tenantId) }),
    ]);
    return {
      provider: 'omnidim',
      connected: credential?.isActive === true,
      connected_at: credential?.isActive ? credential.updatedAt.toISOString() : null,
      agent_count: agents,
      /** False means results arrive a few minutes late, through the periodic check. */
      instant_results: tenantWebhookUrl(tenantId) !== null,
    };
  }

  /** Checks the key with a free read before saving it, encrypted. */
  async connect(tenantId: string, apiKey: string) {
    try {
      await new OmnidimService(apiKey, config.providers.omnidim.apiUrl).listAgents(1, 1);
    } catch (err) {
      throw providerError(err);
    }
    const data = { apiKey: encrypt(apiKey), apiUrl: config.providers.omnidim.apiUrl, isActive: true };
    await this.prisma.providerCredential.upsert({
      where: { tenantId_provider: { tenantId, provider: 'OMNIDIM' } },
      create: { tenantId, provider: 'OMNIDIM', ...data },
      update: data,
    });
    clearProviderCache(tenantId, 'OMNIDIM');
    return this.status(tenantId);
  }

  async disconnect(tenantId: string) {
    await this.prisma.providerCredential.updateMany({
      where: { tenantId, provider: 'OMNIDIM' },
      data: { isActive: false },
    });
    clearProviderCache(tenantId, 'OMNIDIM');
    return this.status(tenantId);
  }

  private callableAgents(tenantId: string): Prisma.AgentWhereInput {
    return { tenantId, provider: 'OMNIDIM', isActive: true, providerAgentId: { not: null } };
  }

  async listAgents(tenantId: string) {
    const agents = await this.prisma.agent.findMany({
      where: this.callableAgents(tenantId),
      orderBy: { name: 'asc' },
    });
    return agents.map((agent) => ({
      id: agent.id,
      provider_agent_id: agent.providerAgentId,
      name: agent.name,
      language: agent.voiceLanguage,
      call_type: agent.callType,
      welcome_message: agent.welcomeMessage,
      updated_at: agent.updatedAt.toISOString(),
    }));
  }

  /** Copies agents from OmniDimension and makes sure each one reports its results back here. */
  async syncAgents(tenantId: string, userId: string) {
    const omnidim = await tenantOmnidim(this.prisma, tenantId);
    const importer = new AgentImportService(this.prisma);
    try {
      const result = await importer.importAllFromOmnidim(tenantId, userId);
      const agents = await this.prisma.agent.findMany({ where: this.callableAgents(tenantId) });
      let needsPublish = 0;
      let webhookFailed = 0;
      for (const agent of agents) {
        const state = await this.ensureWebhook(omnidim, agent);
        if (state === 'needs_publish') needsPublish++;
        if (state === 'failed') webhookFailed++;
      }
      return {
        imported: result.imported,
        updated: result.updated,
        failed: result.failed.length,
        needs_publish: needsPublish,
        webhook_failed: webhookFailed,
        agents: await this.listAgents(tenantId),
      };
    } catch (err) {
      throw providerError(err);
    }
  }

  /**
   * Adds our webhook to the agent if it is not there. It is added next to whatever the agent
   * already sends (for example SmartHR's), and nothing is ever removed or replaced.
   */
  async ensureWebhook(
    omnidim: OmnidimService,
    agent: Agent,
  ): Promise<'ok' | 'needs_publish' | 'failed' | 'disabled'> {
    const url = tenantWebhookUrl(agent.tenantId);
    if (!url || !agent.providerAgentId) return 'disabled';

    const metadata = (agent.metadata ?? {}) as Record<string, unknown>;
    if (metadata['webhookUrl'] === url) return 'ok';

    try {
      const existing = await omnidim.listPostCallActions(agent.providerAgentId);
      let needsPublish = false;
      if (!(existing.actions ?? []).some((action) => action.url === url)) {
        const created = await omnidim.createPostCallWebhook(agent.providerAgentId, url);
        needsPublish = created.applies_after_publish === true;
      }
      await this.prisma.agent.update({
        where: { id: agent.id },
        data: { metadata: { ...metadata, webhookUrl: url } as Prisma.InputJsonValue },
      });
      return needsPublish ? 'needs_publish' : 'ok';
    } catch (err) {
      // Results still arrive through the periodic check, so this must not block a call.
      logger.warn({ err, agentId: agent.id }, 'Could not add the post-call webhook to the agent');
      return 'failed';
    }
  }

  async listNumbers(tenantId: string) {
    const omnidim = await tenantOmnidim(this.prisma, tenantId);
    try {
      return parsePhoneNumbers(await omnidim.listPhoneNumbers());
    } catch (err) {
      throw providerError(err);
    }
  }

  async importSipNumber(tenantId: string, payload: OmnidimSipImportPayload) {
    const omnidim = await tenantOmnidim(this.prisma, tenantId);
    try {
      const response = await omnidim.importSipNumber(payload);
      return { id: response['id'] != null ? String(response['id']) : null, phone_number: payload.phone_number };
    } catch (err) {
      if (err instanceof ProviderApiError && err.statusCode === 403) {
        throw createError(
          `OmniDimension did not accept the SIP number: ${err.message}. SIP trunking needs a paid OmniDimension plan.`,
          409,
          'SIP_NOT_ALLOWED',
        );
      }
      throw providerError(err);
    }
  }

  async attachNumber(tenantId: string, numberId: string, agentId: string, direction: 'inbound' | 'outbound') {
    const agent = await this.requireAgent(tenantId, agentId);
    const omnidim = await tenantOmnidim(this.prisma, tenantId);
    try {
      await omnidim.attachPhoneNumber(Number(numberId), Number(agent.providerAgentId), direction);
    } catch (err) {
      throw providerError(err);
    }
    return { id: numberId, agent_id: agent.id, direction };
  }

  async requireAgent(tenantId: string, agentId: string): Promise<Agent> {
    const agent = await this.prisma.agent.findFirst({ where: { ...this.callableAgents(tenantId), id: agentId } });
    if (!agent) throw createError('This AI agent is no longer available. Refresh the agent list.', 404, 'AGENT_NOT_FOUND');
    return agent;
  }
}

/** The list endpoint's field names are not documented, so read them tolerantly. */
export function parsePhoneNumbers(response: unknown) {
  const body = (response ?? {}) as Record<string, unknown>;
  const rows = Array.isArray(response)
    ? response
    : (Object.values(body).find((value) => Array.isArray(value)) as unknown[] | undefined) ?? [];
  const text = (value: unknown): string | null =>
    (typeof value === 'string' && value !== '') || typeof value === 'number' ? String(value) : null;

  return rows.flatMap((row) => {
    if (row === null || typeof row !== 'object') return [];
    const item = row as Record<string, unknown>;
    const id = text(item['id']) ?? text(item['phone_number_id']);
    if (!id) return [];
    return [{
      id,
      phone_number: text(item['phone_number']) ?? text(item['number']),
      name: text(item['name']) ?? text(item['display_name']),
      provider: text(item['provider']) ?? text(item['phone_provider']) ?? text(item['type']),
      agent_name: text(item['active_bot_name']) ?? text(item['bot_name']) ?? text(item['agent_name']),
    }];
  });
}
