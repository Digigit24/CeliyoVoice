import type { Agent, Prisma, PrismaClient, ProviderCredential } from '@prisma/client';
import { createError } from '../api/middleware/errorHandler';
import { config } from '../core/config';
import { ProviderApiError, ProviderAuthError } from '../providers/omnidim/omnidim.service';
import { SarvamService } from '../providers/sarvam/sarvam.service';
import { decrypt, encrypt } from '../utils/crypto';
import { providerError } from './omnidimAccount';

/** A number the tenant uses at Sarvam. Its connection id is needed for every call. */
export interface SarvamNumber {
  phone_number: string;
  connection_id: string;
  name: string;
}

interface SarvamConfig {
  org_id: string;
  workspace_id: string;
  numbers: SarvamNumber[];
}

export interface SarvamAgentInput {
  appId: string;
  version: number;
  name: string;
  /** Sarvam refuses contacts with a variable its agent does not have, so only these are sent. */
  variables: string[];
}

export const sarvamError = (err: unknown): Error => providerError(err, 'Sarvam');

function readConfig(credential: Pick<ProviderCredential, 'config'>): SarvamConfig {
  const stored = (credential.config ?? {}) as Partial<SarvamConfig>;
  return { org_id: stored.org_id ?? '', workspace_id: stored.workspace_id ?? '', numbers: stored.numbers ?? [] };
}

/** What we keep about a Sarvam agent. Sarvam has no API to read agents, so a person enters it. */
export function sarvamAgent(agent: Agent): { appId: string; version: number; variables: string[] } {
  const metadata = (agent.metadata ?? {}) as { version?: number; variables?: string[] };
  return { appId: agent.providerAgentId!, version: metadata.version ?? 1, variables: metadata.variables ?? [] };
}

/**
 * The tenant's own Sarvam account. Agents and numbers are entered by hand because Sarvam's REST API
 * cannot list them (only its interactive, sign-in based MCP server can).
 */
export class SarvamAccountService {
  constructor(private readonly prisma: PrismaClient) {}

  private async credential(tenantId: string): Promise<ProviderCredential> {
    const credential = await this.prisma.providerCredential.findUnique({
      where: { tenantId_provider: { tenantId, provider: 'SARVAM' } },
    });
    if (!credential?.isActive) throw createError('Add your Sarvam API key first', 409, 'PROVIDER_NOT_CONNECTED');
    return credential;
  }

  async client(tenantId: string): Promise<SarvamService> {
    const credential = await this.credential(tenantId);
    const { org_id: orgId, workspace_id: workspaceId } = readConfig(credential);
    return new SarvamService({
      apiKey: decrypt(credential.apiKey), apiUrl: config.providers.sarvam.apiUrl, orgId, workspaceId,
    });
  }

  /** Checks the key and both ids with a free read before saving them. */
  async connect(tenantId: string, input: { apiKey: string; orgId: string; workspaceId: string }): Promise<void> {
    const { apiKey, orgId, workspaceId } = input;
    try {
      await new SarvamService({ apiKey, orgId, workspaceId, apiUrl: config.providers.sarvam.apiUrl }).listCampaigns();
    } catch (err) {
      const refused = err instanceof ProviderAuthError || (err instanceof ProviderApiError && !err.ambiguous && err.statusCode < 500);
      if (!refused) throw sarvamError(err);
      throw createError(
        'Sarvam refused this connection. Check the API key, organisation ID and workspace ID.', 409, 'PROVIDER_AUTH',
      );
    }

    const where = { tenantId_provider: { tenantId, provider: 'SARVAM' as const } };
    const existing = await this.prisma.providerCredential.findUnique({ where });
    const before = existing ? readConfig(existing) : null;
    // Numbers and agents belong to a workspace, so they do not carry over to another one.
    const sameWorkspace = before?.org_id === orgId && before.workspace_id === workspaceId;
    const data = {
      apiKey: encrypt(apiKey),
      apiUrl: config.providers.sarvam.apiUrl,
      isActive: true,
      config: {
        org_id: orgId, workspace_id: workspaceId, numbers: sameWorkspace ? before.numbers : [],
      } as unknown as Prisma.InputJsonValue,
    };
    await this.prisma.providerCredential.upsert({
      where, create: { tenantId, provider: 'SARVAM', ...data }, update: data,
    });
    if (existing && !sameWorkspace) {
      await this.prisma.agent.updateMany({ where: { tenantId, provider: 'SARVAM' }, data: { isActive: false } });
    }
  }

  // ── Agents ─────────────────────────────────────────────────────────────────

  /** Adds an agent, or changes the version, name or variables of one already added. */
  async saveAgent(tenantId: string, userId: string, input: SarvamAgentInput): Promise<Agent> {
    await this.credential(tenantId);
    const where = { tenantId_providerAgentId: { tenantId, providerAgentId: input.appId } };
    const existing = await this.prisma.agent.findUnique({ where });
    if (existing && existing.provider !== 'SARVAM') {
      throw createError('Another provider already uses this agent ID', 409, 'AGENT_EXISTS');
    }
    const data = {
      name: input.name,
      isActive: true,
      metadata: { version: input.version, variables: input.variables } as Prisma.InputJsonValue,
    };
    return this.prisma.agent.upsert({
      where,
      update: data,
      create: {
        ...data, tenantId, ownerUserId: userId, provider: 'SARVAM', providerAgentId: input.appId,
        callType: 'Outgoing', systemPrompt: '',
      },
    });
  }

  async removeAgent(tenantId: string, agentId: string): Promise<void> {
    const { count } = await this.prisma.agent.updateMany({
      where: { id: agentId, tenantId, provider: 'SARVAM' },
      data: { isActive: false },
    });
    if (!count) throw createError('This AI agent is no longer available', 404, 'AGENT_NOT_FOUND');
  }

  // ── Numbers ────────────────────────────────────────────────────────────────

  async listNumbers(tenantId: string): Promise<SarvamNumber[]> {
    return readConfig(await this.credential(tenantId)).numbers;
  }

  async saveNumber(tenantId: string, number: SarvamNumber): Promise<void> {
    await this.changeNumbers(tenantId, (numbers) => [
      ...numbers.filter((saved) => saved.phone_number !== number.phone_number), number,
    ]);
  }

  async removeNumber(tenantId: string, phoneNumber: string): Promise<void> {
    await this.changeNumbers(tenantId, (numbers) => numbers.filter((saved) => saved.phone_number !== phoneNumber));
  }

  private async changeNumbers(tenantId: string, change: (numbers: SarvamNumber[]) => SarvamNumber[]): Promise<void> {
    const credential = await this.credential(tenantId);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM provider_credentials WHERE id = ${credential.id} FOR UPDATE`;
      const stored = readConfig(await tx.providerCredential.findUniqueOrThrow({ where: { id: credential.id } }));
      await tx.providerCredential.update({
        where: { id: credential.id },
        data: { config: { ...stored, numbers: change(stored.numbers) } as unknown as Prisma.InputJsonValue },
      });
    });
  }

  /** The number to call from. Sarvam always needs one, so the only saved number is used when none is named. */
  async requireNumber(tenantId: string, phoneNumber?: string): Promise<SarvamNumber> {
    const numbers = await this.listNumbers(tenantId);
    const number = phoneNumber
      ? numbers.find((saved) => saved.phone_number === phoneNumber)
      : numbers.length === 1 ? numbers[0] : undefined;
    if (!number) {
      throw createError(
        phoneNumber ? 'This Sarvam number is no longer available' : 'Choose the Sarvam number to call from',
        409, 'NUMBER_REQUIRED',
      );
    }
    return number;
  }
}
