import type { Agent, Prisma, PrismaClient, VoiceProvider } from '@prisma/client';
import { createError } from '../api/middleware/errorHandler';
import { clearProviderCache } from '../providers/providerRouter';
import { logger } from '../utils/logger';
import { OmnidimAccountService } from './omnidimAccount';
import { SarvamAccountService, sarvamAgent } from './sarvamAccount';
import { tenantWebhookUrl } from './service.auth';

/** Providers DigiCRM can call through. A tenant can connect both; the chosen agent decides which one dials. */
export const PROVIDERS = { omnidim: 'OMNIDIM', sarvam: 'SARVAM' } as const satisfies Record<string, VoiceProvider>;
export type ProviderKey = keyof typeof PROVIDERS;
export const PROVIDER_NAMES: Record<ProviderKey, string> = { omnidim: 'OmniDimension', sarvam: 'Sarvam' };

export const providerKey = (provider: VoiceProvider): ProviderKey => (provider === 'SARVAM' ? 'sarvam' : 'omnidim');

export const callableAgents = (tenantId: string): Prisma.AgentWhereInput => ({
  tenantId, isActive: true, providerAgentId: { not: null }, provider: { in: Object.values(PROVIDERS) },
});

export async function requireAgent(prisma: PrismaClient, tenantId: string, agentId: string): Promise<Agent> {
  const agent = await prisma.agent.findFirst({ where: { ...callableAgents(tenantId), id: agentId } });
  if (!agent) throw createError('This AI agent is no longer available. Refresh the agent list.', 404, 'AGENT_NOT_FOUND');
  return agent;
}

export interface VoiceNumber {
  id: string;
  provider: ProviderKey;
  phone_number: string | null;
  name: string | null;
  carrier: string | null;
  agent_name: string | null;
  connection_id: string | null;
}

/** What DigiCRM sees of a tenant's providers, agents and numbers. */
export class VoiceAccountService {
  readonly omnidim: OmnidimAccountService;
  readonly sarvam: SarvamAccountService;

  constructor(private readonly prisma: PrismaClient) {
    this.omnidim = new OmnidimAccountService(prisma);
    this.sarvam = new SarvamAccountService(prisma);
  }

  async status(tenantId: string) {
    const [credentials, counts] = await Promise.all([
      this.prisma.providerCredential.findMany({
        where: { tenantId, isActive: true, provider: { in: Object.values(PROVIDERS) } },
        select: { provider: true, updatedAt: true },
      }),
      this.prisma.agent.groupBy({ by: ['provider'], where: callableAgents(tenantId), _count: true }),
    ]);
    const providers = (Object.keys(PROVIDERS) as ProviderKey[]).map((key) => {
      const credential = credentials.find((row) => row.provider === PROVIDERS[key]);
      return {
        id: key,
        name: PROVIDER_NAMES[key],
        connected: credential !== undefined,
        connected_at: credential?.updatedAt.toISOString() ?? null,
        agent_count: counts.find((row) => row.provider === PROVIDERS[key])?._count ?? 0,
      };
    });
    return {
      connected: providers.some((provider) => provider.connected),
      providers,
      /** False means results arrive a few minutes late, through the periodic check. */
      instant_results: tenantWebhookUrl(tenantId) !== null,
    };
  }

  async disconnect(tenantId: string, key: ProviderKey) {
    await this.prisma.providerCredential.updateMany({
      where: { tenantId, provider: PROVIDERS[key] },
      data: { isActive: false },
    });
    clearProviderCache(tenantId, PROVIDERS[key]);
    return this.status(tenantId);
  }

  private async connected(tenantId: string): Promise<ProviderKey[]> {
    const { providers } = await this.status(tenantId);
    return providers.filter((provider) => provider.connected).map((provider) => provider.id);
  }

  async listAgents(tenantId: string) {
    const connected = await this.connected(tenantId);
    const agents = await this.prisma.agent.findMany({
      where: { ...callableAgents(tenantId), provider: { in: connected.map((key) => PROVIDERS[key]) } },
      orderBy: { name: 'asc' },
    });
    return agents.map((agent) => ({
      id: agent.id,
      provider: providerKey(agent.provider),
      provider_agent_id: agent.providerAgentId,
      name: agent.name,
      language: agent.provider === 'SARVAM' ? null : agent.voiceLanguage,
      call_type: agent.callType,
      welcome_message: agent.welcomeMessage,
      ...(agent.provider === 'SARVAM'
        ? { version: sarvamAgent(agent).version, variables: sarvamAgent(agent).variables }
        : {}),
      updated_at: agent.updatedAt.toISOString(),
    }));
  }

  /** Numbers of every connected provider. One provider being down must not hide the other's numbers. */
  async listNumbers(tenantId: string) {
    const connected = await this.connected(tenantId);
    if (connected.length === 0) throw createError('Connect a calling provider first', 409, 'PROVIDER_NOT_CONNECTED');
    const lists = await Promise.allSettled(connected.map((key) => this.numbersOf(tenantId, key)));
    const failed = lists.filter((list) => list.status === 'rejected');
    if (failed.length === lists.length) throw failed[0]!.reason;
    for (const { reason } of failed) logger.warn({ err: reason as unknown, tenantId }, 'Could not list numbers of one provider');
    return lists.flatMap((list) => (list.status === 'fulfilled' ? list.value : []));
  }

  private async numbersOf(tenantId: string, key: ProviderKey): Promise<VoiceNumber[]> {
    if (key === 'omnidim') {
      return (await this.omnidim.listNumbers(tenantId)).map(({ provider: carrier, ...number }) => ({
        ...number, provider: key, carrier, connection_id: null,
      }));
    }
    return (await this.sarvam.listNumbers(tenantId)).map((number) => ({
      id: number.phone_number,
      phone_number: number.phone_number,
      name: number.name || null,
      agent_name: null,
      provider: key,
      carrier: null,
      connection_id: number.connection_id,
    }));
  }
}
