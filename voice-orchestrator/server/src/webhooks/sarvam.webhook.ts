import type { Request, Response } from 'express';
import { isValidWebhookToken } from '../service/service.auth';
import { logger } from '../utils/logger';
import { ingestWebhook } from './webhook.service';

/** POST /webhooks/sarvam/:tenantId/:token. Stores the result of one call attempt and queues it. */
export async function handleSarvamWebhook(req: Request, res: Response): Promise<void> {
  const tenantId = String(req.params['tenantId']);
  if (!isValidWebhookToken(tenantId, String(req.params['token']), 'sarvam')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  try {
    const result = await ingestWebhook('SARVAM', req.body as Record<string, unknown>, {}, '', tenantId);
    res.status(200).json({ received: true, id: result.webhookEventId });
  } catch (err) {
    logger.error({ err, provider: 'SARVAM' }, 'Sarvam webhook ingestion failed');
    res.status(500).json({ error: 'Could not store the event' });
  }
}
