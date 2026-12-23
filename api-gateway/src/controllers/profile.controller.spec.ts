import { createServer, IncomingHttpHeaders, Server } from 'http';
import { AddressInfo } from 'net';
import { HttpProxyService } from '../http-proxy/http-proxy.service';
import { ProfileController } from './profile.controller';

// The doctor summary trusts x-user-id and x-user-role to identify the caller.
describe('ProfileController identity headers', () => {
  let server: Server;
  let received: IncomingHttpHeaders;
  let controller: ProfileController;

  beforeAll((done) => {
    server = createServer((req, res) => {
      received = req.headers;
      res.setHeader('content-type', 'application/json');
      res.end('{"success":true}');
    });
    server.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const config = {
        get: (key: string, fallback?: unknown) => (key === 'PROFILE_SERVICE_URL' ? url : fallback),
      };
      controller = new ProfileController(new HttpProxyService(config as any, {} as any));
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  async function proxy(user?: Record<string, string>) {
    const req = {
      method: 'GET',
      originalUrl: '/api/v1/profiles/doctors/summary',
      headers: { 'x-user-id': 'someone-else', 'x-user-role': 'HOSPITAL_ADMIN' },
      query: {},
      user,
    };
    const res = { status: () => res, json: () => res };
    await controller.proxyRequest(req as any, res as any);
  }

  it('sends the identity from the token, not the one the client supplied', async () => {
    await proxy({ userId: 'admin-1', role: 'DOCTOR' });
    expect(received['x-user-id']).toBe('admin-1');
    expect(received['x-user-role']).toBe('DOCTOR');
  });

  it('sends no identity on a request with no user', async () => {
    await proxy();
    expect(received['x-user-id']).toBeUndefined();
    expect(received['x-user-role']).toBeUndefined();
  });
});
