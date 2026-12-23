'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const axios = require('axios');
const hpp = require('hpp');
const router = require('../src/routes/insurance.routes');
const insuranceVerificationService = require('../src/services/insuranceVerification.service');

async function createQueueHarness(t) {
  // Permission lookup in profile-service.
  t.mock.method(axios, 'get', async () => ({
    data: { data: { userId: 'u1', hospitalId: 'hospital-1', subRole: 'MASTER_ADMIN' } },
  }));
  const data = { items: [], pagination: { page: 1, limit: 20, total: 0 } };
  const listForHospital = t.mock.method(insuranceVerificationService, 'listForHospital', async () => data);
  const app = express();
  app.use(hpp());
  app.use('/api/insurance', router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, 'listening');

  const url = 'http://127.0.0.1:' + server.address().port + '/api/insurance/verifications/hospital';
  const get = (query = '', headers = { 'x-user-id': 'u1', 'x-user-role': 'HOSPITAL_ADMIN', 'x-tenant-id': 'hospital-1' }) =>
    fetch(url + query, { headers: { ...headers, connection: 'close' } });

  return { data, get, listForHospital };
}

test('keeps the no-date response and forwards existing filters and valid Dubai date bounds', async (t) => {
  const { data, get, listForHospital } = await createQueueHarness(t);
  const baseline = await get();
  assert.equal(baseline.status, 200);
  assert.deepEqual(await baseline.json(), { success: true, data });
  assert.deepEqual(listForHospital.mock.calls[0].arguments, [
    'hospital-1', { status: undefined, page: undefined, limit: undefined },
  ]);

  const filtered = await get('?status=APPROVED&page=2&limit=15&startDate=2026-12-21&endDate=2026-12-21&hospitalId=other');
  assert.equal(filtered.status, 200);
  assert.deepEqual(await filtered.json(), { success: true, data });
  assert.deepEqual(listForHospital.mock.calls[1].arguments, [
    'hospital-1',
    {
      status: 'APPROVED',
      page: '2',
      limit: '15',
      createdAtFrom: new Date('2026-12-20T20:00:00.000Z'),
      createdAtBefore: new Date('2026-12-21T20:00:00.000Z'),
    },
  ]);

  for (const [query, property, expected] of [
    ['?startDate=2026-12-21', 'createdAtFrom', '2026-12-20T20:00:00.000Z'],
    ['?endDate=2026-12-21', 'createdAtBefore', '2026-12-21T20:00:00.000Z'],
    ['?' + 'x=1&'.repeat(1000) + 'startDate=2026-12-21', 'createdAtFrom', '2026-12-20T20:00:00.000Z'],
  ]) {
    const response = await get(query);
    assert.equal(response.status, 200);
    await response.json();
    const call = listForHospital.mock.calls.at(-1);
    assert.deepEqual(call.arguments, [
      'hospital-1', { status: undefined, page: undefined, limit: undefined, [property]: new Date(expected) },
    ]);
  }
});

test('rejects invalid, repeated and structured date queries through HPP before accessing the service', async (t) => {
  const { get, listForHospital } = await createQueueHarness(t);
  const invalidQueries = [
    '?startDate=',
    '?endDate=%20',
    '?startDate=2026-2-01',
    '?endDate=2026-02-29',
    '?startDate=2026-12-21T00%3A00%3A00Z',
    '?startDate=2026-12-22&endDate=2026-12-21',
    '?startDate=2026-12-21&startDate=2026-12-21',
    '?endDate=2026-12-21&%65ndDate=2026-12-22',
    '?startDate%5B%5D=2026-12-21',
    '?endDate%5Bvalue%5D=2026-12-21',
    '?startDate=2026-12-21&startDate%5B0%5D=2026-12-21',
    '?' + 'x=1&'.repeat(1000) + 'startDate=invalid',
  ];
  for (const query of invalidQueries) {
    const response = await get(query);
    assert.equal(response.status, 400, query);
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ['message', 'success']);
    assert.equal(body.success, false);
    assert.match(body.message, /startDate|endDate/);
  }
  assert.equal(listForHospital.mock.callCount(), 0);
});

test('authorization still rejects non-hospital roles and missing tenant context before date validation', async (t) => {
  const { get, listForHospital } = await createQueueHarness(t);
  for (const headers of [
    {},
    { 'x-user-role': 'PATIENT', 'x-tenant-id': 'hospital-1' },
    { 'x-user-role': 'HOSPITAL_ADMIN' },
  ]) {
    const response = await get('?startDate=invalid', headers);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).success, false);
  }
  assert.equal(listForHospital.mock.callCount(), 0);
});
