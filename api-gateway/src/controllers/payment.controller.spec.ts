import { createServer, IncomingHttpHeaders, Server } from 'http';
import { AddressInfo } from 'net';
import { HttpProxyService } from '../http-proxy/http-proxy.service';
import { PaymentController } from './payment.controller';

// The payment service scopes hospital data by x-tenant-id.
describe('PaymentController identity headers', () => {
  let server: Server;
  let received: IncomingHttpHeaders;
  let receivedBody: string;
  let controller: PaymentController;

  beforeAll((done) => {
    server = createServer((req, res) => {
      received = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        receivedBody = Buffer.concat(chunks).toString();
        res.setHeader('content-type', 'application/json');
        res.end('{"success":true}');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const config = {
        get: (key: string, fallback?: unknown) => (key === 'PAYMENT_SERVICE_URL' ? url : fallback),
      };
      controller = new PaymentController(new HttpProxyService(config as any, {} as any));
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  const spoofed = {
    'x-tenant-id': 'other-hospital',
    'x-user-id': 'someone-else',
    'x-user-role': 'SUPER_ADMIN',
  };
  const res = { status: () => res, json: () => res };

  async function proxy(user?: Record<string, string>) {
    const req = {
      method: 'GET',
      originalUrl: '/api/v1/payments/stripe/hospital/stats',
      headers: { ...spoofed },
      query: {},
      user,
    };
    await controller.proxyRequest(req as any, res as any);
  }

  it('sends the tenant and identity from the token, not the client', async () => {
    await proxy({ userId: 'admin-1', role: 'HOSPITAL_ADMIN', tenantId: 'own-hospital' });
    expect(received['x-tenant-id']).toBe('own-hospital');
    expect(received['x-user-id']).toBe('admin-1');
    expect(received['x-user-role']).toBe('HOSPITAL_ADMIN');
  });

  it('sends no tenant when the token has none', async () => {
    await proxy({ userId: 'admin-1', role: 'HOSPITAL_ADMIN' });
    expect(received['x-tenant-id']).toBeUndefined();
  });

  it('passes the webhook signature and raw body through unchanged', async () => {
    const rawBody = Buffer.from('{"id":"evt_1",  "type":"charge.refunded"}');
    const req = {
      headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=abc' },
      rawBody,
    };
    await controller.proxyStripeConnectWebhook(req as any, res as any);
    expect(received['stripe-signature']).toBe('t=1,v1=abc');
    expect(receivedBody).toBe(rawBody.toString());
  });
});
