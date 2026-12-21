jest.mock('../../services/appointment-service/src/prisma/prisma', () => ({
  appointment: { findFirst: jest.fn(), create: jest.fn(({ data }) => data) },
  slot: { update: jest.fn() },
  $transaction: jest.fn(),
}));
jest.mock('../../services/appointment-service/src/service/slot.service', () => ({
  findById: jest.fn(), unlockSlot: jest.fn(),
}));
jest.mock('../../services/appointment-service/src/service/scheduler.service', () => ({}));
jest.mock('../../services/appointment-service/src/queue/notification.queue', () => ({}));

delete process.env.INSURANCE_MIN_ADVANCE_HOURS;
const db = require('../../services/appointment-service/src/prisma/prisma');
const slots = require('../../services/appointment-service/src/service/slot.service');
const appointments = require('../../services/appointment-service/src/service/appointment.service');
const { insuranceEligibility } = require('../../services/appointment-service/src/utils/insuranceEligibility');
const now = Date.UTC(2026, 11, 21, 12);
const hour = 3600000;
const booking = { slotId: 'slot', policySnapshot: { paymentMode: 'INSURANCE' } };
const slot = ms => ({ status: 'AVAILABLE', startTime: new Date(now + ms) });

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(now);
  db.$transaction.mockImplementation(fn => fn(db));
});
afterEach(() => jest.useRealTimers());

test.each([6 * hour, 6 * hour + 1])('insurance eligible with %i ms left', async ms => {
  slots.findById.mockResolvedValue(slot(ms));
  expect(insuranceEligibility(slot(ms).startTime)).toEqual({ minimumHours: 6, cutoff: now + ms - 6 * hour, eligible: true });
  await appointments.create(booking);
  expect(db.slot.update).toHaveBeenCalledWith({ where: { id: 'slot' }, data: { status: 'BLOCKED' } });
});

test('server slot overrides client time even one millisecond inside cutoff', async () => {
  slots.findById.mockResolvedValue(slot(6 * hour - 1));
  await expect(appointments.create({ ...booking, startTime: slot(12 * hour).startTime })).rejects.toThrow(/6 hours/);
  expect(db.$transaction).not.toHaveBeenCalled();
});

test('insurance reschedule cannot bypass the lead time', async () => {
  jest.spyOn(appointments, 'findById').mockResolvedValue({ ...booking, slot: slot(12 * hour) });
  slots.findById.mockResolvedValue(slot(hour));
  await expect(appointments.reschedule('a', 'b')).rejects.toThrow(/6 hours/);
  expect(db.$transaction).not.toHaveBeenCalled();
});

test('self-pay remains available within the insurance cutoff', async () => {
  slots.findById.mockResolvedValue(slot(hour));
  await appointments.create({ slotId: 'slot', paymentMethod: 'card' });
  expect(db.slot.update).toHaveBeenCalledWith({ where: { id: 'slot' }, data: { status: 'BOOKED' } });
});

test('configured advance hours control eligibility', () => {
  process.env.INSURANCE_MIN_ADVANCE_HOURS = '8';
  jest.isolateModules(() => {
    const policy = require('../../services/appointment-service/src/utils/insuranceEligibility');
    expect(policy.insuranceEligibility(slot(7 * hour).startTime).eligible).toBe(false);
    expect(policy.insuranceEligibility(slot(8 * hour).startTime).eligible).toBe(true);
  });
  delete process.env.INSURANCE_MIN_ADVANCE_HOURS;
});

test('patient endpoint returns only the eligibility window for this slot', async () => {
  jest.useRealTimers();
  const app = require('express')();
  app.use('/slots', require('../../services/appointment-service/src/routes/slot.routes'));
  const startTime = new Date(Date.now() + 7 * hour);
  slots.findById.mockResolvedValue({ startTime, appointments: [{ patientId: 'private' }] });
  const { body } = await require('supertest')(app).get('/slots/s/insurance-eligibility').expect(200);
  expect(body.data).toEqual({ cutoff: startTime.getTime() - 6 * hour, eligible: true, minimumHours: 6 });
});
