import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../core/config';
import { errorResponse } from '../utils/apiResponse';

/**
 * Requests from DigiCRM's backend carry a short-lived HS256 token signed with
 * DIGICRM_SERVICE_SECRET. The token names the tenant and the person who asked, so neither
 * is ever read from the URL or the body. This is separate from the SuperAdmin user JWT:
 * DigiCRM has already checked the user's permissions before it calls.
 */
const claimsSchema = z.object({
  tenant_id: z.string().uuid(),
  user_id: z.string().uuid(),
  iat: z.number(),
  exp: z.number(),
});

const MAX_TOKEN_LIFETIME_SECONDS = 300;

export function serviceAuth(req: Request, res: Response, next: NextFunction): void {
  const secret = config.digicrm.serviceSecret;
  if (!secret) {
    errorResponse(res, 'The DigiCRM connection is not configured on this server', 'SERVICE_DISABLED', 503);
    return;
  }

  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  try {
    const decoded = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      issuer: 'digicrm',
      audience: 'celiyovoice',
      clockTolerance: 30,
    });
    const claims = claimsSchema.parse(decoded);
    if (claims.exp - claims.iat > MAX_TOKEN_LIFETIME_SECONDS) throw new Error('token lives too long');
    req.tenantId = claims.tenant_id;
    req.userId = claims.user_id;
  } catch {
    errorResponse(res, 'Invalid service token', 'UNAUTHORIZED', 401);
    return;
  }
  next();
}

/** hex(HMAC_SHA256(secret, "{timestamp}.{raw_body}")) — the same contract SmartHR uses. */
export function signEvent(secret: string, timestamp: number, rawBody: string): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/** Providers that report call results to a tenant's own webhook URL. */
export type WebhookProvider = 'omnidim' | 'sarvam';

/**
 * OmniDimension does not sign its webhooks and Sarvam only signs some, so each tenant gets its own unguessable URL.
 * The token is derived rather than stored: it needs no table and cannot get out of step.
 */
export function webhookToken(tenantId: string, provider: WebhookProvider = 'omnidim'): string {
  return crypto
    .createHmac('sha256', Buffer.from(config.encryption.key, 'hex'))
    .update(`${provider}-webhook:${tenantId}`)
    .digest('hex');
}

export function isValidWebhookToken(tenantId: string, token: string, provider: WebhookProvider = 'omnidim'): boolean {
  const expected = Buffer.from(webhookToken(tenantId, provider));
  const given = Buffer.from(token);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** Null when PUBLIC_BASE_URL is not set: results then arrive only through the periodic check. */
export function tenantWebhookUrl(tenantId: string, provider: WebhookProvider = 'omnidim'): string | null {
  if (!config.publicBaseUrl) return null;
  return `${config.publicBaseUrl}/webhooks/${provider}/${tenantId}/${webhookToken(tenantId, provider)}`;
}
