import axios from 'axios';
import express from 'express';
import request from 'supertest';
import routes from '../../src/routes/doctorReport.routes';

jest.mock('axios');
const get = jest.mocked(axios.get);
const post = jest.mocked(axios.post);
const isAxiosError = jest.mocked(axios.isAxiosError);

const app = express().use(express.json()).use('/api/reports/doctors', routes);
const admin = { userId: 'admin-a', hospitalId: 'hospital-a', subRole: 'ADMIN', permissions: ['reports'] };
const dateQuery = { from: '2026-02-01', to: '2026-02-28' };
const metrics = {
  scheduled: 3, upcoming: 1, completed: 1, cancelled: 1, noShow: 0, terminalTotal: 2, completionRate: 0.5,
};
const activity = {
  timezone: 'Asia/Dubai', asOf: '2026-02-02T12:00:00Z', range: dateQuery, metrics,
  granularity: 'day', trend: [{ date: '2026-02-01', scheduled: 3, completed: 1 }],
};
const cardiology = { specializationKey: 'cardiology', specialization: 'Cardiology', status: 'ACTIVE' };
const profiles = [
  { doctorId: 'a', name: 'Alice', ...cardiology },
  { doctorId: 'b', name: 'Bob', ...cardiology },
  { doctorId: 'c', name: 'Carol', status: 'ON_LEAVE', specialization: null, specializationKey: null },
];
const envelope = (data: unknown) => ({ data: { data } });
const read = (suffix: string, role = 'HOSPITAL_ADMIN') => request(app).get(`/api/reports/doctors${suffix}`)
  .set('authorization', 'Bearer fixture')
  .set('x-user-id', admin.userId)
  .set('x-user-role', role)
  .set('x-hospital-id', 'hospital-b')
  .set('x-tenant-id', 'hospital-b');

const envKeys = ['API_BASE_URL', 'PROFILE_SERVICE_URL', 'APPOINTMENT_SERVICE_URL', 'INTERNAL_SERVICE_SECRET'] as const;
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

beforeAll(() => {
  process.env.API_BASE_URL = 'http://gateway.test';
  process.env.PROFILE_SERVICE_URL = 'http://profile.test';
  process.env.APPOINTMENT_SERVICE_URL = 'http://appointments.test';
  process.env.INTERNAL_SERVICE_SECRET = 'test-fixture-key';
});

afterAll(() => {
  for (const key of envKeys) {
    const previous = previousEnv[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

beforeEach(() => {
  get.mockReset().mockResolvedValue(envelope(admin));
  post.mockReset();
  isAxiosError.mockReset();
});

test('rejects other roles, missing grants, and mismatched admin identity before domain calls', async () => {
  await read('/roster', 'DOCTOR').expect(403);
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValueOnce(envelope({ ...admin, permissions: ['doctors', 'consultations'] }));
  await read('/roster').expect(403);
  get.mockResolvedValueOnce(envelope({ ...admin, userId: 'admin-b' }));
  await read('/roster').expect(403);
  expect(post).not.toHaveBeenCalled();
});

test('derives hospital scope from the caller, including master access, and rejects scope in query', async () => {
  await read('/roster?hospitalId=hospital-b').expect(400);
  get.mockResolvedValueOnce(envelope({ ...admin, subRole: 'MASTER_ADMIN', permissions: [] }));
  post.mockResolvedValueOnce(envelope({ total: 5, active: 3 }));
  const res = await read('/roster').expect(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.body).toEqual({ success: true, data: { total: 5, active: 3 } });
  expect(post).toHaveBeenCalledWith('http://profile.test/internal/doctor-reports/roster',
    { hospitalId: 'hospital-a' }, expect.objectContaining({ headers: { 'x-internal-sig': 'test-fixture-key' } }));
});

test('returns hospital-wide activity by default with former doctor identities omitted', async () => {
  post.mockResolvedValueOnce(envelope(profiles)).mockResolvedValueOnce(envelope({
    ...activity,
    byDoctor: [{ doctorId: 'a', scheduled: 2 }, { doctorId: 'former-private-id', scheduled: 1 }],
  }));
  const { body: { data } } = await read('/activity').query(dateQuery).expect(200);
  expect(data.metrics).toEqual(metrics);
  expect(data.trend).toEqual(activity.trend);
  expect(data.specializations).toEqual([
    { key: 'cardiology', label: 'Cardiology', scheduled: 2 },
    { key: null, label: null, scheduled: 0 },
  ]);
  expect(data.outsideCurrentRosterScheduled).toBe(1);
  expect(JSON.stringify(data)).not.toContain('former-private-id');
  expect(post).toHaveBeenNthCalledWith(2, 'http://appointments.test/internal/doctor-reports/activity',
    { hospitalId: 'hospital-a', ...dateQuery, includeTrend: true, doctorIds: undefined }, expect.anything());
});

test('a doctor outside the selected specialty or hospital cannot widen the appointment query', async () => {
  post.mockResolvedValueOnce(envelope([])).mockResolvedValueOnce(envelope({ ...activity, byDoctor: [] }));
  await read('/activity').query({ ...dateQuery, specialization: 'Cardiology', doctorId: 'foreign-id' }).expect(200);
  expect(post).toHaveBeenNthCalledWith(1, 'http://profile.test/internal/doctor-reports/profiles',
    expect.objectContaining({ hospitalId: 'hospital-a', specialization: 'cardiology', doctorId: 'foreign-id' }),
    expect.anything());
  expect(post).toHaveBeenNthCalledWith(2, 'http://appointments.test/internal/doctor-reports/activity',
    expect.objectContaining({ hospitalId: 'hospital-a', doctorIds: [] }), expect.anything());
});

test('sorts the complete current roster before paging and keeps zero rates last', async () => {
  post.mockResolvedValueOnce(envelope(profiles)).mockResolvedValueOnce(envelope({
    ...activity, byDoctor: [{ doctorId: 'a', ...metrics }],
  }));
  const { body: { data } } = await read('/rows').query({
    ...dateQuery, sortBy: 'completionRate', sortDir: 'asc', page: 2, limit: 1,
  }).expect(200);
  expect(data.rows).toEqual([expect.objectContaining({ doctorId: 'b', scheduled: 0, completionRate: null })]);
  expect(data.pagination).toEqual({ page: 2, limit: 1, total: 3, totalPages: 3 });
  expect(post).toHaveBeenNthCalledWith(2, 'http://appointments.test/internal/doctor-reports/activity',
    expect.objectContaining({ hospitalId: 'hospital-a', doctorIds: ['a', 'b', 'c'], includeTrend: false }),
    expect.anything());
});

test('validates input and proxies option filters without loading appointment data', async () => {
  await read('/rows').query({ ...dateQuery, sortBy: 'arbitrary', limit: 500 }).expect(400);
  await read('/activity').query({ ...dateQuery, from: 'not-a-date' }).expect(400);
  expect(post).not.toHaveBeenCalled();
  post.mockResolvedValueOnce(envelope({ doctors: [{ id: 'b', label: 'Bob' }], pagination: { page: 1, totalPages: 1 } }));
  await read('/options').query({ search: 'Bob', specialization: 'Cardiology' }).expect(200);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('http://profile.test/internal/doctor-reports/options',
    { hospitalId: 'hospital-a', search: 'Bob', specialization: 'cardiology', page: 1 }, expect.anything());
});

test('passes a typed range error through and keeps other upstream failures generic', async () => {
  const error = { response: { status: 400, data: {
    code: 'INVALID_DOCTOR_REPORT_RANGE', message: 'Report dates must be valid calendar dates',
  } } };
  isAxiosError.mockReturnValue(true);
  post.mockResolvedValueOnce(envelope(profiles)).mockRejectedValueOnce(error);
  const { body } = await read('/activity').query({ ...dateQuery, from: '2026-02-30' }).expect(400);
  expect(body.message).toBe(error.response.data.message);
  post.mockRejectedValueOnce(new Error('private upstream URL'));
  const failed = await read('/roster').expect(502);
  expect(failed.body.message).toBe('Could not load doctor reports. Try again.');
});

const download = (filters: object, role = 'HOSPITAL_ADMIN') => request(app).post('/api/reports/doctors/export')
  .set('authorization', 'Bearer fixture')
  .set('x-user-id', admin.userId)
  .set('x-user-role', role)
  .set('x-hospital-id', 'hospital-b')
  .send(filters);

test('activity export matches all table pages and the normalized report filters and sort', async () => {
  const reportProfiles = [
    { doctorId: 'a', name: '=Alice, "Á"', ...cardiology },
    { doctorId: 'b', name: 'Alina', ...cardiology },
    { doctorId: 'c', name: 'Élise', ...cardiology },
  ];
  const reportActivity = {
    ...activity,
    byDoctor: [
      { doctorId: 'a', ...metrics, scheduled: 4, noShow: 1, terminalTotal: 3, completionRate: 1 / 3 },
      { doctorId: 'c', ...metrics },
    ],
  };
  const filters = { ...dateQuery, search: ' li ', specialization: 'Cardiology', status: 'ACTIVE',
    sortBy: 'completionRate', sortDir: 'desc' };

  for (let index = 0; index < 4; index++) {
    post.mockResolvedValueOnce(envelope(reportProfiles)).mockResolvedValueOnce(envelope(reportActivity));
  }
  const tableRows = [];
  for (const page of [1, 2, 3]) {
    const response = await read('/rows').query({ ...filters, page, limit: 1 }).expect(200);
    tableRows.push(response.body.data.rows[0]);
  }
  expect(tableRows.map(({ doctorId }) => doctorId)).toEqual(['c', 'a', 'b']);

  const file = await download(filters).expect(200);
  expect(file.headers['content-type']).toMatch(/^text\/csv/);
  expect(file.headers['content-disposition']).toBe('attachment; filename="doctor-activity-report.csv"');
  expect(file.headers['cache-control']).toBe('no-store');
  expect(file.text.startsWith('\uFEFF')).toBe(true);
  expect(file.text.slice(1).trimEnd().split('\r\n')).toEqual([
    '"Doctor","Specialization","Current doctor status","Scheduled appointments","Completed appointments","Upcoming appointments","Cancelled appointments (retained records)","No-show appointments","Completion rate (%)","Terminal outcomes"',
    '"Élise","Cardiology","Active","3","1","1","1","0","50.0","2"',
    '"\'=Alice, ""Á""","Cardiology","Active","4","1","1","1","1","33.3","3"',
    '"Alina","Cardiology","Active","0","0","0","0","0","","0"',
  ]);
  expect(post.mock.calls.slice(-2)).toEqual(post.mock.calls.slice(0, 2));
  expect(post).toHaveBeenNthCalledWith(7, 'http://profile.test/internal/doctor-reports/profiles',
    { hospitalId: 'hospital-a', doctorId: undefined, specialization: 'cardiology', status: 'ACTIVE', search: 'li' },
    expect.anything());
});

test('activity export accepts a doctor filter and writes a header-only CSV when there are no matches', async () => {
  post.mockResolvedValueOnce(envelope([])).mockResolvedValueOnce(envelope({ ...activity, byDoctor: [] }));
  const file = await download({ ...dateQuery, doctorId: 'not-in-roster' }).expect(200);
  expect(file.text.trim().split('\r\n')).toHaveLength(1);
  expect(post).toHaveBeenNthCalledWith(1, 'http://profile.test/internal/doctor-reports/profiles',
    expect.objectContaining({ doctorId: 'not-in-roster' }), expect.anything());
  expect(post).toHaveBeenNthCalledWith(2, 'http://appointments.test/internal/doctor-reports/activity',
    expect.objectContaining({ doctorIds: [], includeTrend: false }), expect.anything());
});

test('activity export validates its own scope, permissions, dates, and errors', async () => {
  await download({ ...dateQuery, page: 1 }).expect(400);
  await download({ ...dateQuery, limit: 1 }).expect(400);
  await download({ ...dateQuery, hospitalId: 'hospital-b' }).expect(400);
  await download(dateQuery, 'DOCTOR').expect(403);
  get.mockResolvedValueOnce(envelope({ ...admin, permissions: ['doctors'] }));
  await download(dateQuery).expect(403);
  expect(post).not.toHaveBeenCalled();

  isAxiosError.mockReturnValue(true);
  post.mockResolvedValueOnce(envelope(profiles)).mockRejectedValueOnce({ response: {
    status: 400, data: { code: 'INVALID_DOCTOR_REPORT_RANGE', message: 'Report dates must be valid calendar dates' },
  } });
  await download({ ...dateQuery, from: '2026-02-30' }).expect(400);
  post.mockRejectedValueOnce(new Error('private upstream URL'));
  const failure = await download(dateQuery).expect(502);
  expect(failure.headers['content-disposition']).toBeUndefined();
  expect(failure.body.message).toBe('Could not load doctor reports. Try again.');
});

