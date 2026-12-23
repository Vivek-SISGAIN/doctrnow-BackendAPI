'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const axios = require('axios');
const prisma = require('../src/config/prismaClient');
const router = require('../src/routes/insurance.routes');
const service = require('../src/services/insuranceVerification.service');

const hours = (n) => new Date(Date.UTC(2026, 11, 22, 12) + n * 3600000);
const row = (id, status, extra = {}) => ({
  id, status, hospitalId: 'H1', createdAt: hours(0), slaDueAt: hours(4),
  patientName: 'Synthetic', insurerName: 'Synthetic', requestedStartTime: null,
  emiratesId: 'secret', memberCardId: 'secret', ...extra,
});

// Stands in for findMany: applies where, orderBy, take and select.
function stubRows(t, rows) {
  const real = prisma.insuranceVerification.findMany;
  const calls = [];
  prisma.insuranceVerification.findMany = async (args) => {
    calls.push(args);
    const { where, orderBy, take, select } = args;
    return rows
      .filter((r) => r.hospitalId === where.hospitalId && where.status.in.includes(r.status))
      .sort((a, b) => {
        for (const rule of orderBy) {
          const [key, direction] = Object.entries(rule)[0];
          if (a[key] < b[key]) return direction === 'asc' ? -1 : 1;
          if (a[key] > b[key]) return direction === 'asc' ? 1 : -1;
        }
        return 0;
      })
      .slice(0, take)
      .map((r) => Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])));
  };
  t.after(() => { prisma.insuranceVerification.findMany = real; });
  return calls;
}

const ids = (items) => items.map((item) => item.id);

test('deadline requests come first, then the others oldest first', async (t) => {
  stubRows(t, [
    row('recheck-old', 'RECHECK_REQUIRED', { createdAt: hours(-90), slaDueAt: hours(-86) }),
    row('received', 'INSURANCE_DETAILS_RECEIVED', { createdAt: hours(-5) }),
    row('due-later', 'VERIFICATION_PENDING', { slaDueAt: hours(3) }),
    row('overdue', 'AUTHORIZATION_PENDING', { slaDueAt: hours(-30) }),
    row('tie-b', 'ELIGIBLE_COVERAGE_PENDING', { slaDueAt: hours(1) }),
    row('tie-a', 'VERIFICATION_PENDING', { slaDueAt: hours(1) }),
  ]);

  const items = await service.getHospitalQueue('H1', 10);

  assert.deepEqual(ids(items), ['overdue', 'tie-a', 'tie-b', 'due-later', 'recheck-old', 'received']);
  assert.equal(items[4].slaDueAt, null);
  assert.equal(items[5].slaDueAt, null);
});

test('closed requests and other hospitals are left out', async (t) => {
  stubRows(t, [
    ...['COVERED_NO_AUTH_REQUIRED', 'APPROVED', 'NOT_ELIGIBLE', 'OUT_OF_NETWORK_NOT_COVERED', 'REJECTED']
      .map((status) => row(status, status, { slaDueAt: hours(-99) })),
    row('theirs', 'VERIFICATION_PENDING', { hospitalId: 'H2' }),
    row('ours', 'VERIFICATION_PENDING'),
  ]);

  assert.deepEqual(ids(await service.getHospitalQueue('H1', 10)), ['ours']);
});

test('the most urgent record survives the limit, and only queue fields are read', async (t) => {
  const many = Array.from({ length: 40 }, (_, i) => row(`r${i}`, 'VERIFICATION_PENDING', { slaDueAt: hours(10 + i) }));
  const calls = stubRows(t, [...many, row('urgent', 'AUTHORIZATION_PENDING', { slaDueAt: hours(-1) })]);

  const items = await service.getHospitalQueue('H1', 5);

  assert.deepEqual(ids(items), ['urgent', 'r0', 'r1', 'r2', 'r3']);
  assert.equal(calls.length, 1);
  assert.ok(!('emiratesId' in items[0]) && !('memberCardId' in items[0]));
});

test('refuses to read without a hospital', async () => {
  await assert.rejects(() => service.getHospitalQueue('', 5), /hospitalId is required/);
});

test('the endpoint checks permission and the limit', async (t) => {
  let admin = { userId: 'u1', hospitalId: 'H1', subRole: 'MASTER_ADMIN' };
  t.mock.method(axios, 'get', async () => ({ data: { data: admin } }));
  const queue = t.mock.method(service, 'getHospitalQueue', async () => []);
  const app = express();
  app.use('/api/insurance', router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const get = async (query = '') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/insurance/verifications/hospital/queue${query}`, {
      headers: { 'x-user-id': 'u1', 'x-user-role': 'HOSPITAL_ADMIN', 'x-tenant-id': 'H1', connection: 'close' },
    });
    return { status: res.status, body: await res.json() };
  };

  assert.deepEqual(await get('?hospitalId=H2'), { status: 200, body: { success: true, data: { items: [] } } });
  assert.deepEqual(queue.mock.calls[0].arguments, ['H1', 5]);
  for (const query of ['?limit=0', '?limit=11', '?limit=1.5', '?limit=all', '?limit=', '?limit=2&limit=3']) {
    assert.equal((await get(query)).status, 400, query);
  }
  admin = { ...admin, subRole: 'ADMIN', permissions: ['patients'] };
  assert.equal((await get()).status, 403);
  assert.equal(queue.mock.callCount(), 1);
});
