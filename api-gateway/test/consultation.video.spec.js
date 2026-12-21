const express = require('express');
const request = require('supertest');

jest.mock('../../services/consultation-service/src/prisma/prisma', () => ({
  consultation: { create: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
  $executeRawUnsafe: jest.fn(),
}));
jest.mock('../../services/consultation-service/src/utils/socket', () => ({
  emitToRoom: jest.fn(), emitToDoctorRoom: jest.fn(),
  CONSULTATION_EVENTS: {
    PATIENT_JOINED_LOBBY: 'lobby', CONSENT_ACCEPTED: 'accepted',
    CONSENT_REQUESTED: 'requested', CALL_ENDED: 'ended',
  },
}));
jest.mock('../../services/consultation-service/src/utils/profile-client', () => ({
  getPatientProfile: async () => ({ firstName: 'Test' }),
}));
jest.mock('../../services/consultation-service/src/utils/appointment-client', () => ({
  getAppointmentById: async () => ({ consultationType: 'VIDEO' }),
}));

const db = require('../../services/consultation-service/src/prisma/prisma');
const socket = require('../../services/consultation-service/src/utils/socket');
const router = require('../../services/consultation-service/src/routes/consultation.routes');
const app = express();
app.use(express.json());
app.use('/api/consultations', router);
app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ message: err.message }));

const participants = {
  patientId: '11111111-1111-4111-8111-111111111111',
  doctorId: '22222222-2222-4222-8222-222222222222',
};
const post = (action, body = {}, role = 'patient') =>
  request(app).post('/api/consultations/appointment/a/' + action)
    .set('x-user-role', role.toUpperCase()).set('x-user-id', role + '-auth').send(body);
const lobby = () => post('join-lobby', participants).expect(200);
let row;
let outbound;

beforeEach(() => {
  row = null;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  outbound = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({}) });
  db.consultation.findUnique.mockImplementation(({ where }) =>
    row && Object.entries(where).every(([k, v]) => row[k] === v) ? { ...row } : null);
  db.consultation.create.mockImplementation(({ data }) => {
    row = { id: 'c', ...data };
    return { ...row };
  });
  db.consultation.update.mockImplementation(({ where, data }) => {
    if (where.id !== row.id) throw Error('Unknown consultation');
    Object.assign(row, data);
    return { ...row };
  });
});

test('invalid lobby data cannot create a session', async () => {
  await post('join-lobby', { patientId: participants.patientId }).expect(400);
  expect(db.consultation.create).not.toHaveBeenCalled();
  expect(socket.emitToDoctorRoom).not.toHaveBeenCalled();
});

test('retrying the lobby reuses the channel without completing the appointment', async () => {
  for (let i = 0; i < 2; i++) {
    const { body } = await lobby();
    expect(body.data).toMatchObject({ channelName: 'appointment-a', status: 'PENDING', id: 'c' });
  }
  expect(db.consultation.create).toHaveBeenCalledTimes(1);
  expect(socket.emitToDoctorRoom).toHaveBeenCalledWith(participants.doctorId, 'lobby',
    { appointmentId: 'a', consultationId: 'c' });
  expect(outbound).not.toHaveBeenCalled();
});

test.each(['start', 'end'])('%s without a consultation returns 400', async action => {
  await post(action).expect(400);
  expect(outbound).not.toHaveBeenCalled();
  expect(socket.emitToRoom).not.toHaveBeenCalled();
});

test.each(['patient', 'doctor'])('consent, start and end by %s', async endedBy => {
  await lobby();
  await post('request-consent', {}, 'doctor').expect(200);
  await post('accept-consent').expect(200);
  expect(row).toMatchObject({ consentRequestedAt: expect.any(Date), consentAcceptedAt: expect.any(Date) });
  await post('start', {}, 'doctor').expect(200);
  expect(row.status).toBe('IN_PROGRESS');
  expect(JSON.parse(outbound.mock.calls[0][1].body)).toMatchObject({
    consultationId: 'c', patientId: 'patient-auth', doctorId: 'doctor-auth',
  });
  row.startedAt = new Date(Date.now() - 60000);
  const { body } = await post('end', { endedBy }, endedBy).expect(200);
  expect(body.data.status).toBe('COMPLETED');
  expect(body.data.duration).toBeGreaterThanOrEqual(60);
  expect(outbound.mock.calls.map(([url]) => new URL(url).pathname.split('/').slice(-2).join('/')))
    .toEqual(['session/create', 'session/start', 'a/complete', 'session/end']);
  expect(JSON.parse(outbound.mock.calls[3][1].body)).toEqual({
    consultationId: 'c', endStatus: 'COMPLETED', postMessageLimit: 5, endedAt: body.data.endedAt,
  });
  expect(socket.emitToRoom.mock.calls.map(call => call[1])).toEqual(['requested', 'accepted', 'ended']);
  expect(socket.emitToRoom).toHaveBeenLastCalledWith('a', 'ended', expect.objectContaining({ endedBy }));
});

test('failed completion write sends no downstream completion or socket event', async () => {
  await lobby();
  await post('start', {}, 'doctor').expect(200);
  outbound.mockClear();
  db.consultation.update.mockRejectedValueOnce(new Error('write failed'));
  await post('end', { endedBy: 'patient' }).expect(400);
  expect(row.status).toBe('IN_PROGRESS');
  expect(outbound).not.toHaveBeenCalled();
  expect(socket.emitToRoom).not.toHaveBeenCalled();
});

// Characterize the existing quick-leave policy separately from normal completion.
test('explicit end during the lobby currently completes even an unstarted visit', async () => {
  await lobby();
  expect(row.status).toBe('PENDING');
  expect(row.startedAt).toBeUndefined();
  const { body } = await post('end', { endedBy: 'patient' }).expect(200);
  expect(body.data.status).toBe('COMPLETED');
  expect(outbound).toHaveBeenCalledWith(expect.stringMatching(/appointments\/a\/complete$/),
    expect.objectContaining({ method: 'POST' }));
});

describe('feedback window', () => {
  const now = Date.UTC(2026, 11, 21, 12);
  const day = 86400000;
  beforeEach(() => {
    row = { id: 'c', patientAuthId: 'patient-auth', status: 'COMPLETED', reviewedAt: null,
      endedAt: new Date(now - day + 1) };
    db.consultation.updateMany.mockImplementation(({ where, data }) => {
      if (where.reviewedAt !== row.reviewedAt || row.endedAt <= where.endedAt.gt) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(now);
  });
  afterEach(() => jest.useRealTimers());
  const review = () => request(app).patch('/api/consultations/c/review')
    .set('x-user-id', 'patient-auth').set('x-user-role', 'PATIENT').send({ rating: 5 });

  test('accepts just before 24 hours and rejects duplicate', async () => {
    await review().expect(200);
    expect(row.rating).toBe(5);
    await review().expect(409);
  });
  test.each([day, day + 1, null])('rejects late or undated feedback (%s)', async elapsed => {
    row.endedAt = elapsed ? new Date(now - elapsed) : null;
    await review().expect(410);
    expect(db.consultation.updateMany).not.toHaveBeenCalled();
  });
  test('concurrent review cannot overwrite the first submission', async () => {
    db.consultation.updateMany.mockResolvedValueOnce({ count: 0 });
    await review().expect(409);
  });
  test('repeated end does not reset the feedback window', async () => {
    row.appointmentId = 'a';
    const endedAt = row.endedAt;
    await post('end').expect(200);
    expect(row.endedAt).toEqual(endedAt);
  });
});
