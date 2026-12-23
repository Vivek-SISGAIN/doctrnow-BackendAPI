'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const axios = require('axios');
const prisma = require('../src/config/prismaClient');
const router = require('../src/routes/insurance.routes');
const service = require('../src/services/insuranceVerification.service');

const OWN = { 'x-user-id': 'u1', 'x-user-role': 'HOSPITAL_ADMIN', 'x-tenant-id': 'H1' };
const admin = (extra) => ({ userId: 'u1', hospitalId: 'H1', subRole: 'MASTER_ADMIN', permissions: [], ...extra });
const actor = { userId: 'u1', role: 'HOSPITAL_ADMIN' };
const approve = { eligibilityResult: 'PASSED', networkResult: 'PASSED', telehealthCoverageResult: 'PASSED', patientShareAmount: 10 };
const PENDING = ['INSURANCE_DETAILS_RECEIVED', 'VERIFICATION_PENDING', 'ELIGIBLE_COVERAGE_PENDING', 'AUTHORIZATION_PENDING', 'RECHECK_REQUIRED'];
const CLOSED = ['COVERED_NO_AUTH_REQUIRED', 'APPROVED', 'NOT_ELIGIBLE', 'OUT_OF_NETWORK_NOT_COVERED', 'REJECTED'];
const DENIED = CLOSED.slice(2);

// Replaces a Prisma delegate method (not a plain property) for one test.
const fake = (t, object, name, impl) => {
  const real = object[name];
  const calls = [];
  object[name] = async (...args) => {
    calls.push(args);
    return impl(...args);
  };
  t.after(() => { object[name] = real; });
  return calls;
};

async function serve(t, answer) {
  t.mock.method(axios, 'get', async () => {
    if (answer.error) throw Object.assign(new Error('lookup'), { response: { status: answer.error } });
    return { data: { data: answer.admin } };
  });
  const app = express();
  app.use(express.json());
  app.use('/api/insurance', router);
  app.use((error, req, res, next) => res.status(500).json({})); // eslint-disable-line no-unused-vars
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/insurance/verifications`;
  return async (method, path, headers = OWN) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...headers, connection: 'close', 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(approve),
    });
    return res.status;
  };
}

const ACTIONS = [['GET', '/hospital'], ['GET', '/hospital/summary'], ['GET', '/v1'], ['PATCH', '/v1/hospital-decision'], ['POST', '/v1/recheck']];

function stubData(t, record = { id: 'v1', hospitalId: 'H1', status: 'APPROVED' }) {
  t.mock.method(service, 'listForHospital', async () => ({}));
  t.mock.method(service, 'getHospitalSummary', async () => ({}));
  return {
    getById: t.mock.method(service, 'getById', async (id, { hospitalId }) => {
      if (hospitalId !== record.hospitalId) throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
      return { verification: record };
    }),
    decide: t.mock.method(service, 'applyVerificationResult', async () => ({})),
    recheck: t.mock.method(service, 'requestRecheck', async () => ({})),
  };
}

test('every hospital endpoint refuses callers without the insurance module', async (t) => {
  const answer = { admin: admin({ subRole: 'ADMIN', permissions: ['patients'] }) };
  const stubs = stubData(t);
  const call = await serve(t, answer);

  for (const [method, path] of ACTIONS) {
    assert.equal(await call(method, path), 403, `${method} ${path}`);
  }
  answer.admin = admin({ hospitalId: 'H2' });
  assert.equal(await call('POST', '/v1/recheck'), 403);
  answer.admin = admin();
  for (const headers of [{ ...OWN, 'x-user-id': '' }, { ...OWN, 'x-user-role': 'DOCTOR' }, {}]) {
    assert.equal(await call('POST', '/v1/recheck', headers), 403, JSON.stringify(headers));
  }
  assert.equal(stubs.recheck.mock.callCount(), 0);
  assert.equal(stubs.decide.mock.callCount(), 0);
});

test('allows a sub-admin with the insurance module', async (t) => {
  stubData(t);
  const call = await serve(t, { admin: admin({ subRole: 'ADMIN', permissions: ['insurance_claims'] }) });
  for (const [method, path] of ACTIONS) {
    assert.equal(await call(method, path), 200, `${method} ${path}`);
  }
});

test('a failed permission lookup is an error and changes nothing', async (t) => {
  const stubs = stubData(t);
  const call = await serve(t, { error: 500 });
  assert.equal(await call('POST', '/v1/recheck'), 502);
  assert.equal(stubs.recheck.mock.callCount(), 0);
});

test('another hospital cannot recheck', async (t) => {
  const stubs = stubData(t, { id: 'v1', hospitalId: 'H2', status: 'APPROVED' });
  const call = await serve(t, { admin: admin() });
  assert.equal(await call('POST', '/v1/recheck'), 403);
  assert.equal(stubs.recheck.mock.callCount(), 0);
});

test('denied verifications cannot be reopened', async (t) => {
  const record = { id: 'v1', hospitalId: 'H1', status: 'REJECTED' };
  const stubs = stubData(t, record);
  const call = await serve(t, { admin: admin() });
  for (const status of DENIED) {
    record.status = status;
    assert.equal(await call('POST', '/v1/recheck'), 409, status);
  }
  assert.equal(stubs.recheck.mock.callCount(), 0);
});

test('only pending verifications can be decided', async (t) => {
  let status;
  fake(t, prisma.insuranceVerification, 'findUnique', () => ({ id: 'v1', status }));
  const reached = new Error('reached the update');
  const writes = fake(t, prisma, '$transaction', () => { throw reached; });

  for (status of CLOSED) {
    await assert.rejects(() => service.applyVerificationResult('v1', approve, actor), { statusCode: 409 }, status);
  }
  assert.equal(writes.length, 0);
  for (status of PENDING) {
    await assert.rejects(() => service.applyVerificationResult('v1', approve, actor), reached, status);
  }
});

test('the second of two simultaneous decisions is refused', async (t) => {
  fake(t, prisma.insuranceVerification, 'findUnique', () => ({ id: 'v1', status: 'VERIFICATION_PENDING' }));
  let where;
  fake(t, prisma, '$transaction', (run) => run({
    insuranceVerification: {
      update: async (args) => {
        where = args.where;
        throw Object.assign(new Error('No record found'), { code: 'P2025' });
      },
    },
  }));

  await assert.rejects(() => service.applyVerificationResult('v1', approve, actor), { statusCode: 409 });
  assert.deepEqual(where, { id: 'v1', status: 'VERIFICATION_PENDING' });
});
