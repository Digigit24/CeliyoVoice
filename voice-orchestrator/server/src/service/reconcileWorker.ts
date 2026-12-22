import { Worker } from 'bullmq';
import { config } from '../core/config';
import { defaultPrismaClient } from '../db/client';
import { bullMQConnectionOptions, reconcileQueue } from '../queue/queues';
import { logger } from '../utils/logger';
import { ServiceCallService } from './serviceCall.service';
import { ServiceCampaignService } from './serviceCampaign.service';

const EVERY_MS = 2 * 60_000;

/** Every two minutes, asks Omnidim about calls and campaigns that have not finished yet. */
export function startReconcileWorker(): Worker {
  const worker = new Worker(
    'reconcile-queue',
    async () => {
      await new ServiceCallService(defaultPrismaClient).reconcile();
      await new ServiceCampaignService(defaultPrismaClient).syncOpenCampaigns();
    },
    { connection: bullMQConnectionOptions, concurrency: 1, lockDuration: 10 * 60_000 },
  );
  worker.on('failed', (_job, err) => logger.error({ err }, 'Reconcile run failed'));

  if (config.digicrm.serviceSecret) {
    reconcileQueue
      .upsertJobScheduler('reconcile', { every: EVERY_MS }, { opts: { removeOnComplete: 10, removeOnFail: 50 } })
      .catch((err: unknown) => logger.error({ err }, 'Could not schedule the reconcile job'));
  }
  return worker;
}
