import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Tests need their own Postgres and Redis (TEST_DATABASE_URL, TEST_REDIS_URL). They never talk to
 * OmniDimension or Sarvam: both API addresses point at the fake servers below, so no test can place a paid call.
 */
export interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, any>;
  headers: http.IncomingHttpHeaders;
}
type Reply = { status?: number; body?: unknown; hangUp?: boolean };

export class FakeServer {
  requests: FakeRequest[] = [];
  respond: (request: FakeRequest) => Reply = () => ({ status: 404, body: { error: 'not_found' } });
  private readonly server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://fake');
      const request: FakeRequest = {
        method: req.method!,
        path: url.pathname,
        query: url.searchParams,
        body: raw ? JSON.parse(raw) : {},
        headers: { ...req.headers, 'x-raw-body': raw },
      };
      this.requests.push(request);
      const reply = this.respond(request);
      if (reply.hangUp) return void req.socket.destroy();
      if (Buffer.isBuffer(reply.body)) {
        res.writeHead(reply.status ?? 200, { 'content-type': 'audio/wav', 'content-length': reply.body.length });
        return void res.end(reply.body);
      }
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body ?? {}));
    });
  });

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  sent(method: string, path: RegExp): FakeRequest[] {
    return this.requests.filter((r) => r.method === method && path.test(r.path));
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }
}

export const SECRET = 'test-service-secret-that-is-long-enough';

export async function configure(): Promise<{ omnidim: FakeServer; sarvam: FakeServer; crm: FakeServer }> {
  const omnidim = new FakeServer();
  const sarvam = new FakeServer();
  const crm = new FakeServer();
  const omnidimUrl = await omnidim.listen();
  const sarvamUrl = await sarvam.listen();
  const crmUrl = await crm.listen();
  crm.respond = () => ({ status: 200 });
  Object.assign(process.env, {
    DATABASE_URL: process.env['TEST_DATABASE_URL'] ?? 'postgresql://postgres@127.0.0.1:5432/voiceai_test',
    REDIS_URL: process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:6379/15',
    JWT_SECRET_KEY: 'test-jwt-secret-key-at-least-32-chars',
    ENCRYPTION_KEY: 'ab'.repeat(32),
    OMNIDIM_API_URL: `${omnidimUrl}/api/v1`,
    SARVAM_API_URL: `${sarvamUrl}/api`,
    OMNIDIM_API_KEY: 'shared-env-key',
    PUBLIC_BASE_URL: 'https://voice.example.com',
    DIGICRM_SERVICE_SECRET: SECRET,
    DIGICRM_WEBHOOK_URL: `${crmUrl}/api/ai-calling/webhook/`,
    SMARTHR_WEBHOOK_SECRET: '',
  });
  return { omnidim, sarvam, crm };
}
