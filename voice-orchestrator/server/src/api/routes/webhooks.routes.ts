import { Router } from 'express';
import { handleOmnidimWebhook } from '../../webhooks/omnidim.webhook';
import { handleSarvamWebhook } from '../../webhooks/sarvam.webhook';
import { handleBolnaWebhook } from '../../webhooks/bolna.webhook';

export const webhookRouter = Router();

// Raw body is required for signature verification — parsed as JSON by Express
webhookRouter.post('/omnidim', (req, res) => void handleOmnidimWebhook(req, res));
webhookRouter.post('/omnidim/:tenantId/:token', (req, res) => void handleOmnidimWebhook(req, res));
webhookRouter.post('/sarvam/:tenantId/:token', (req, res) => void handleSarvamWebhook(req, res));
webhookRouter.post('/bolna', (req, res) => void handleBolnaWebhook(req, res));
