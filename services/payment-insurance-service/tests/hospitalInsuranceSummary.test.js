'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const axios = require('axios');
const router = require('../src/routes/insurance.routes');
const prisma = require('../src/config/prismaClient');
const insuranceVerificationService = require('../src/services/insuranceVerification.service');

const NOW = new Date('2026-12-22T08:00:00.000Z');
const PAST = new Date(NOW.getTime() - 1);
const FUTURE = new Date(NOW.getTime() + 1);

const row = (status, slaDueAt = FUTURE, hospitalId = 'hospital-1') => ({ hospitalId, status, slaDueAt });

// Evaluates the subset of Prisma `where` used by the summary against in-memory rows.
function matches(record, where) {
  return Object.entries(where).every(([field, condition]) => {
    if (condition && condition.in) return condition.in.includes(record[field]);
    if (condition && condition.lt) return record[field] !== null && record[field] < condition.lt;
    return record[field] === condition;
  });
}

function stubCount(t, implementation) {
  const delegate = prisma.insuranceVerification;
  const original = delegate.count;
  const calls = [];
  delegate.count = async (args) => {
    calls.push(args);
    return implementation(args);
  };
  t.after(() => { delegate.count = original; });
  return calls;
}

const stubRows = (t, rows) => stubCount(t, ({ where }) => rows.filter((record) => matches(record, where)).length);

test('returns genuine zeros when the hospital has no verifications', async (t) => {
  stubRows(t, []);
  assert.deepEqual(await insuranceVerificationService.getHospitalSummary('hospital-1', NOW), {
    pendingCount: 0,
    urgentCount: 0,
  });
});

test('counts only unresolved statuses as pending', async (t) => {
  const expected = {
    INSURANCE_DETAILS_RECEIVED: 1,
    VERIFICATION_PENDING: 1,
    ELIGIBLE_COVERAGE_PENDING: 1,
    AUTHORIZATION_PENDING: 1,
    RECHECK_REQUIRED: 1,
    COVERED_NO_AUTH_REQUIRED: 0,
    APPROVED: 0,
    NOT_ELIGIBLE: 0,
    OUT_OF_NETWORK_NOT_COVERED: 0,
    REJECTED: 0,
  };
  const rows = [];
  stubRows(t, rows);
  for (const [status, pendingCount] of Object.entries(expected)) {
    rows.splice(0, rows.length, row(status));
    const summary = await insuranceVerificationService.getHospitalSummary('hospital-1', NOW);
    assert.equal(summary.pendingCount, pendingCount, status);
  }
});

test('counts as urgent only SLA-bound statuses whose deadline has passed', async (t) => {
  const rows = [];
  stubRows(t, rows);
  const urgent = async (record) => {
    rows.splice(0, rows.length, record);
    return (await insuranceVerificationService.getHospitalSummary('hospital-1', NOW)).urgentCount;
  };

  for (const status of ['VERIFICATION_PENDING', 'ELIGIBLE_COVERAGE_PENDING', 'AUTHORIZATION_PENDING']) {
    assert.equal(await urgent(row(status, PAST)), 1, status);
    assert.equal(await urgent(row(status, NOW)), 0, status + ' exactly at the deadline');
    assert.equal(await urgent(row(status, FUTURE)), 0, status);
    assert.equal(await urgent(row(status, null)), 0, status + ' without a deadline');
  }
  for (const status of ['RECHECK_REQUIRED', 'INSURANCE_DETAILS_RECEIVED', 'APPROVED', 'REJECTED']) {
    assert.equal(await urgent(row(status, PAST)), 0, status);
  }
});

test('counts every matching record for the requested hospital only, without paging', async (t) => {
  const calls = stubRows(t, [
    ...Array.from({ length: 250 }, () => row('VERIFICATION_PENDING')),
    ...Array.from({ length: 3 }, () => row('AUTHORIZATION_PENDING', PAST)),
    row('VERIFICATION_PENDING', PAST, 'hospital-2'),
  ]);
  assert.deepEqual(await insuranceVerificationService.getHospitalSummary('hospital-1', NOW), {
    pendingCount: 253,
    urgentCount: 3,
  });
  assert.equal(calls.length, 2);
  for (const args of calls) {
    assert.deepEqual(Object.keys(args), ['where']);
    assert.equal(args.where.hospitalId, 'hospital-1');
  }
});

test('refuses to count without a hospital ID', async (t) => {
  const calls = stubRows(t, [row('VERIFICATION_PENDING')]);
  await assert.rejects(insuranceVerificationService.getHospitalSummary(undefined, NOW), /hospitalId/);
  assert.equal(calls.length, 0);
});

async function createHarness(t) {
  // Permission lookup in profile-service.
  t.mock.method(axios, 'get', async () => ({
    data: { data: { userId: 'u1', hospitalId: 'hospital-1', subRole: 'MASTER_ADMIN' } },
  }));
  const app = express();
  app.use('/api/insurance', router);
  app.use((error, req, res, next) => res.status(500).json({ success: false })); // eslint-disable-line no-unused-vars
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/insurance/verifications/hospital/summary';
  return (headers = { 'x-user-id': 'u1', 'x-user-role': 'HOSPITAL_ADMIN', 'x-tenant-id': 'hospital-1' }, query = '') =>
    fetch(url + query, { headers: { ...headers, connection: 'close' } });
}

test('serves counts only, scoped to the tenant header and not the query', async (t) => {
  const notYetDue = new Date(Date.now() + 60 * 60 * 1000);
  const calls = stubRows(t, [
    row('VERIFICATION_PENDING', notYetDue),
    row('VERIFICATION_PENDING', notYetDue, 'hospital-2'),
  ]);
  const get = await createHarness(t);
  const response = await get(undefined, '?hospitalId=hospital-2');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, data: { pendingCount: 1, urgentCount: 0 } });
  assert.ok(calls.every((args) => args.where.hospitalId === 'hospital-1'));
});

test('rejects non-hospital roles and missing tenant context without querying', async (t) => {
  const calls = stubRows(t, []);
  const get = await createHarness(t);
  for (const headers of [
    {},
    { 'x-user-role': 'PATIENT', 'x-tenant-id': 'hospital-1' },
    { 'x-user-role': 'SUPER_ADMIN', 'x-tenant-id': 'hospital-1' },
    { 'x-user-role': 'HOSPITAL_ADMIN' },
  ]) {
    assert.equal((await get(headers)).status, 403);
  }
  assert.equal(calls.length, 0);
});

test('reports a database failure as an error rather than zero counts', async (t) => {
  stubCount(t, () => { throw new Error('database unavailable'); });
  const get = await createHarness(t);
  const response = await get();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { success: false });
});
