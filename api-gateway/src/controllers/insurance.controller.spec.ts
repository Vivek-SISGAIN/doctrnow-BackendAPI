import { createServer, IncomingHttpHeaders, Server } from 'http';
import { AddressInfo } from 'net';
import { HttpProxyService } from '../http-proxy/http-proxy.service';
import { InsuranceController } from './insurance.controller';

describe('InsuranceController tenant headers', () => {
  let server: Server;
  let received: IncomingHttpHeaders;
  let controller: InsuranceController;

  beforeAll((done) => {
    server = createServer((req, res) => {
      received = req.headers;
      res.setHeader('content-type', 'application/json');
      res.end('{"success":true}');
    });
    server.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const config = {
        get: (key: string, fallback?: unknown) => (key === 'PAYMENT_SERVICE_URL' ? url : fallback),
      };
      controller = new InsuranceController(new HttpProxyService(config as any, {} as any));
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  async function proxy(tenantId: string | null) {
    const req = {
      method: 'GET',
      originalUrl: '/api/v1/insurance/verifications/hospital/summary',
      headers: { 'x-tenant-id': 'other-hospital', 'x-hospital-id': 'other-hospital' },
      query: {},
      user: { userId: 'admin-1', role: 'HOSPITAL_ADMIN', tenantId, hospitalId: tenantId },
    };
    const res = { status: () => res, json: () => res };
    await controller.proxyRequest(req as any, res as any);
  }

  it('sends the tenant from the token, not the one the client supplied', async () => {
    await proxy('own-hospital');
    expect(received['x-tenant-id']).toBe('own-hospital');
    expect(received['x-hospital-id']).toBe('own-hospital');
  });

  it('sends no tenant when the token has none', async () => {
    await proxy(null);
    expect(received['x-tenant-id']).toBeUndefined();
  });
});
