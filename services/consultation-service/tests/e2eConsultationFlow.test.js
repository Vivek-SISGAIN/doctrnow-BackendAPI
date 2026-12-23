'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const prismaPath = path.resolve(__dirname, '../src/prisma/prisma.js');
const vitalsPath = path.resolve(__dirname, '../src/service/consultation-vitals.service.js');

let updatedConsultations = [];
let fetchCalls = [];

const mockPrisma = {
  consultation: {
    findUnique: async ({ where }) => {
      if (where.appointmentId === 'appt-e2e-1') {
        return {
          id: 'cons-e2e-1',
          appointmentId: 'appt-e2e-1',
          patientId: 'pat-1',
          doctorId: 'doc-1',
          status: 'IN_PROGRESS',
          startedAt: new Date(Date.now() - 5 * 60 * 1000),
          createdAt: new Date(Date.now() - 10 * 60 * 1000),
        };
      }
      return null;
    },
    update: async ({ where, data }) => {
      updatedConsultations.push({ where, data });
      return {
        id: where.id,
        appointmentId: 'appt-e2e-1',
        patientId: 'pat-1',
        doctorId: 'doc-1',
        status: data.status,
        endedAt: data.endedAt,
        duration: data.duration,
        notes: [],
        vitals: null,
      };
    },
  },
};

require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: mockPrisma };
require.cache[vitalsPath] = { id: vitalsPath, filename: vitalsPath, loaded: true, exports: {} };

process.env.APPOINTMENT_SERVICE_URL = 'http://localhost:3003';
process.env.INTERNAL_SERVICE_SECRET = 'test_secret';

const originalFetch = global.fetch;
global.fetch = async (url, init) => {
  fetchCalls.push({ url, init });
  return { ok: true, status: 200, text: async () => '' };
};

const consultationService = require('../src/service/consultation.service.js');

test('endByAppointment marks consultation COMPLETED and calls appointment-service directly (not gateway)', async () => {
  updatedConsultations = [];
  fetchCalls = [];

  const result = await consultationService.endByAppointment('appt-e2e-1', 'doctor');

  assert.equal(result.consultation.status, 'COMPLETED');
  assert.equal(result.endedBy, 'doctor');
  assert.equal(updatedConsultations.length, 1);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'http://localhost:3003/api/appointments/appt-e2e-1/complete');
  assert.equal(fetchCalls[0].init.method, 'POST');
});

test('consultation review controller accepts rating on COMPLETED consultation', async () => {
  let reviewUpdateCalled = false;
  mockPrisma.consultation.findUnique = async () => ({
    id: 'cons-e2e-1',
    appointmentId: 'appt-e2e-1',
    patientId: 'pat-1',
    doctorId: 'doc-1',
    status: 'COMPLETED',
    reviewedAt: null,
    endedAt: new Date(),
  });
  mockPrisma.consultation.updateMany = async ({ data }) => {
    reviewUpdateCalled = true;
    assert.equal(data.rating, 5);
    assert.equal(data.comment, 'Great doctor');
    return { count: 1 };
  };

  const { submitReview } = require('../src/controllers/consultation.controller.js');
  let responseStatus = null;
  let responseBody = null;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const req = {
    headers: { 'x-user-id': 'pat-1', 'x-user-role': 'PATIENT' },
    params: { id: 'cons-e2e-1' },
    body: { rating: 5, comment: 'Great doctor', isAnonymous: false },
  };
  const res = {
    status(code) {
      responseStatus = code;
      return this;
    },
    json(payload) {
      responseBody = payload;
      resolveDone();
      return this;
    },
  };

  submitReview(req, res, (err) => {
    if (err) {
      resolveDone();
      throw err;
    }
  });
  await done;

  assert.equal(reviewUpdateCalled, true);
  assert.equal(responseStatus, 200);
  assert.equal(responseBody.success, true);
});

test.after(() => {
  global.fetch = originalFetch;
});
