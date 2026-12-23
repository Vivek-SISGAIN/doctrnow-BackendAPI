import { createServer, IncomingHttpHeaders, Server } from 'http';
import { AddressInfo } from 'net';
import mongoose from 'mongoose';
import { HttpProxyService } from '../http-proxy/http-proxy.service';
import { AuditLog } from '../models/AuditLog';
import { findRecentActivity } from '../services/recentActivity';
import { ROLES_KEY, UserRole } from '../common/decorators/roles.decorator';
import { AuditController } from './audit.controller';

// The database tests run only against a disposable MongoDB; they delete its audit logs.
const DB_URL = process.env.ACTIVITY_TEST_MONGODB_URI;

describe('recent activity access', () => {
  let server: Server;
  let controller: AuditController;
  let answer: { status: number; admin?: any };
  let lookup: { url?: string; headers: IncomingHttpHeaders };
  let queries: any[];

  const admin = (extra = {}) => ({ userId: 'u1', hospitalId: 'H1', subRole: 'MASTER_ADMIN', permissions: [], ...extra });
  const call = (limit?: string, user: any = { userId: 'u1', role: 'HOSPITAL_ADMIN' }, headers = {}) =>
    controller.getRecentActivity({ user, headers, query: { hospitalId: 'H2' } }, limit);
  const actions = () => queries[0].actionPerformed.$in as string[];

  beforeAll((done) => {
    server = createServer((req, res) => {
      lookup = { url: req.url, headers: req.headers };
      res.statusCode = answer.status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: true, data: answer.admin }));
    });
    server.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const config = { get: (key: string, fallback?: unknown) => (key === 'PROFILE_SERVICE_URL' ? url : fallback) };
      controller = new AuditController(new HttpProxyService(config as any, {} as any));
      done();
    });
  });
  afterAll((done) => {
    server.close(done);
  });
  beforeEach(() => {
    answer = { status: 200, admin: admin() };
    queries = [];
    jest.spyOn(AuditLog, 'find').mockImplementation(((filter: any) => {
      queries.push(filter);
      const chain: any = { exec: async () => [] };
      for (const step of ['select', 'sort', 'limit', 'lean']) chain[step] = () => chain;
      return chain;
    }) as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('is limited to hospital admins', () => {
    expect(Reflect.getMetadata(ROLES_KEY, AuditController.prototype.getRecentActivity)).toEqual([UserRole.HOSPITAL_ADMIN]);
  });

  it("uses the hospital on the admin's record, not client values", async () => {
    await expect(call(undefined, undefined, { 'x-tenant-id': 'H2', 'x-hospital-id': 'H2' })).resolves.toEqual({ items: [] });

    expect(lookup.url).toBe('/api/hospital-admins/u1');
    expect(lookup.headers['x-tenant-id']).toBeUndefined();
    expect(queries[0].hospitalId).toBe('H1');
  });

  it.each([
    [['consultations'], 'Appointment', 5],
    [['doctors'], 'Doctor', 3],
  ])('a sub-admin with %j only queries those events', async (permissions, prefix, count) => {
    answer.admin = admin({ subRole: 'ADMIN', permissions });
    await call();

    expect(actions()).toHaveLength(count);
    expect(actions().every((action) => action.startsWith(prefix))).toBe(true);
  });

  it('a sub-admin with neither module gets nothing and no query runs', async () => {
    answer.admin = admin({ subRole: 'ADMIN', permissions: ['revenue'] });

    await expect(call()).resolves.toEqual({ items: [] });
    expect(queries).toHaveLength(0);
  });

  it.each([
    [{ status: 404 }],
    [{ status: 200, admin: admin({ userId: 'someone-else' }) }],
    [{ status: 200, admin: admin({ hospitalId: '' }) }],
  ])('refuses %j without querying', async (reply) => {
    answer = reply;

    await expect(call()).rejects.toMatchObject({ status: 403 });
    expect(queries).toHaveLength(0);
  });

  it('reports a failed permission lookup as an error', async () => {
    answer = { status: 500 };

    await expect(call()).rejects.toMatchObject({ status: 502 });
    expect(queries).toHaveLength(0);
  });

  it.each(['0', '11', '1.5', 'all', ''])('rejects limit %p', async (limit) => {
    await expect(call(limit)).rejects.toMatchObject({ status: 400 });
  });
});

(DB_URL ? describe : describe.skip)('recent activity from MongoDB', () => {
  const log = (eventId: string, minute: number, actionPerformed: string, extra: any = {}) => ({
    eventId,
    hospitalId: 'H1',
    action: actionPerformed,
    actionPerformed,
    timestamp: new Date(Date.UTC(2026, 11, 22, 8, minute)).toISOString(),
    previousValue: { emiratesId: 'secret' },
    ...extra,
  });

  beforeAll(async () => {
    await mongoose.connect(DB_URL as string);
    await AuditLog.deleteMany({});
    await AuditLog.create([
      log('booked', 1, 'Appointment Created', { metadata: { appointmentId: 'a1', patientId: 'p1' }, newValue: { patientId: 'secret' } }),
      log('tie-b', 2, 'Appointment Cancelled', { metadata: { appointmentId: 'a2', reason: 'secret' } }),
      log('tie-a', 2, 'Appointment Completed', { metadata: { appointmentId: 'a3' } }),
      log('added', 3, 'Doctor Created', { metadata: { doctorId: 'd1', doctorName: 'Dr One', email: 'secret' } }),
      log('assigned', 4, 'Doctor Assigned', { newValue: { doctorId: 'd2', doctorName: 'Dr Two' } }),
      log('off', 5, 'Doctor Status Changed', { statusChange: { from: 'ACTIVE', to: 'INACTIVE' }, metadata: { doctorId: 'd3', doctorName: 'Dr Three' } }),
      log('edit', 50, 'Doctor Profile Updated'),
      log('patient', 51, 'Patient Created', { newValue: { emiratesId: 'secret' } }),
      log('theirs', 59, 'Appointment Created', { hospitalId: 'H2' }),
    ]);
  });
  afterAll(async () => {
    await mongoose.disconnect();
  });

  it('returns the newest events of one hospital, ties by ID', async () => {
    const items = await findRecentActivity('H1', ['consultations', 'doctors'], 10);

    expect(items.map((item) => item.id)).toEqual(
      ['off', 'assigned', 'added', 'tie-a', 'tie-b', 'booked'].map((id) => `audit:${id}`),
    );
    expect(items[0]).toEqual({ id: 'audit:off', type: 'DOCTOR_DEACTIVATED', occurredAt: '2026-12-22T08:05:00.000Z', entityId: 'd3', name: 'Dr Three' });
    expect(items[1]).toMatchObject({ type: 'DOCTOR_ASSIGNED', entityId: 'd2', name: 'Dr Two' });
    expect(items[5]).toMatchObject({ type: 'APPOINTMENT_BOOKED', entityId: 'a1', name: null });
    expect(JSON.stringify(items)).not.toContain('secret');
  });

  it('applies the module filter before the limit', async () => {
    const items = await findRecentActivity('H1', ['consultations'], 2);

    expect(items.map((item) => item.id)).toEqual(['audit:tie-a', 'audit:tie-b']);
  });

  it('refuses to query without a hospital', async () => {
    await expect(findRecentActivity('', ['doctors'], 6)).rejects.toThrow('hospitalId is required');
  });
});
