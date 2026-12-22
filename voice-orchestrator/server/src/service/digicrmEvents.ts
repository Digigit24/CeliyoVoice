import axios from 'axios';
import { Worker } from 'bullmq';
import { config } from '../core/config';
import { defaultPrismaClient } from '../db/client';
import { bullMQConnectionOptions, digicrmEventQueue, type DigicrmEventJobData } from '../queue/queues';
import { logger } from '../utils/logger';
import { signEvent } from './service.auth';
import { serializeCall } from './serviceCall.service';
import { serializeCampaign } from './serviceCampaign.service';

/** Tells DigiCRM that a call or campaign changed. Without a webhook URL the CRM only polls. */
export async function queueDigicrmEvent(event: DigicrmEventJobData): Promise<void> {
  if (!config.digicrm.serviceSecret || !config.digicrm.webhookUrl) return;
  await digicrmEventQueue.add(event.kind, event, {
    attempts: 10,
    backoff: { type: 'exponential', delay: 10_000 },
    removeOnComplete: 1000,
    removeOnFail: 5000,
  });
}

/** Reads the row at sending time, so a delayed retry carries the current state, not an old one. */
export async function deliverDigicrmEvent(event: DigicrmEventJobData): Promise<void> {
  let body: Record<string, unknown>;
  if (event.kind === 'call') {
    const call = await defaultPrismaClient.call.findUnique({
      where: { id: event.id },
      include: { agent: true, campaign: true },
    });
    if (!call) return;
    body = { type: 'call.updated', tenant_id: call.tenantId, call: serializeCall(call) };
  } else {
    const campaign = await defaultPrismaClient.callCampaign.findUnique({ where: { id: event.id } });
    if (!campaign) return;
    body = { type: 'campaign.updated', tenant_id: campaign.tenantId, campaign: serializeCampaign(campaign) };
  }

  const rawBody = JSON.stringify(body);
  const timestamp = Math.floor(Date.now() / 1000);
  await axios.post(config.digicrm.webhookUrl, rawBody, {
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Timestamp': String(timestamp),
      'X-Webhook-Signature': signEvent(config.digicrm.serviceSecret, timestamp, rawBody),
      'User-Agent': 'CeliyoVoice-DigiCRM/1.0',
    },
    timeout: config.digicrm.timeoutMs,
    maxRedirects: 0,
  });
}

export function startDigicrmEventWorker(): Worker<DigicrmEventJobData, void, string> {
  const worker = new Worker<DigicrmEventJobData, void, string>(
    'digicrm-event-queue',
    async (job) => deliverDigicrmEvent(job.data),
    { connection: bullMQConnectionOptions, concurrency: 5 },
  );
  worker.on('failed', (job, err) => {
    logger.warn({ event: job?.data, attempt: job?.attemptsMade, err: err.message }, 'DigiCRM event not delivered');
  });
  return worker;
}
