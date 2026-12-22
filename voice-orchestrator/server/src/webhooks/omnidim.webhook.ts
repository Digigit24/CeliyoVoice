import type { Request, Response } from 'express';
import { isValidWebhookToken } from '../service/service.auth';
import { ingestWebhook } from './webhook.service';
import { logger } from '../utils/logger';

/**
 * POST /webhooks/omnidim                      shared URL, used by SmartHR's agents
 * POST /webhooks/omnidim/:tenantId/:token     one tenant's secret URL, used for DigiCRM calls
 *
 * Receives raw Omnidim webhook events, stores them, and queues processing.
 * Always returns 200 within 5 seconds to avoid provider retries.
 */
export async function handleOmnidimWebhook(req: Request, res: Response): Promise<void> {
  const tenantId = req.params['tenantId'] === undefined ? undefined : String(req.params['tenantId']);
  if (tenantId !== undefined && !isValidWebhookToken(tenantId, String(req.params['token']))) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  try {
    const result = await ingestWebhook(
      'OMNIDIM',
      req.body as Record<string, unknown>,
      req.headers as Record<string, string>,
      JSON.stringify(req.body),
      tenantId,
    );

    res.status(200).json({ received: true, id: result.webhookEventId });
  } catch (err) {
    const appErr = err as { statusCode?: number; message: string };
    const statusCode = appErr.statusCode ?? 500;

    logger.error({ err, provider: 'OMNIDIM' }, 'Omnidim webhook ingestion failed');
    res.status(statusCode).json({ error: appErr.message });
  }
}
