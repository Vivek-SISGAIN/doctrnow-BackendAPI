/**
 * Run: node --test tests/
 *
 * Access rules run without infrastructure. The event tests need a disposable,
 * migrated Postgres and are skipped unless ACTIVITY_TEST_DATABASE_URL points at
 * one. They delete every transaction and insurance verification in it.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');

const DB_URL = process.env.ACTIVITY_TEST_DATABASE_URL;
process.env.DATABASE_URL = DB_URL || 'postgresql://unused:unused@127.0.0.1:1/unused';
process.env.STRIPE_SECRET_KEY = 'sk_test_unused';

const express = require('express');
const axios = require('axios');
const prisma = require('../src/config/prismaClient');
const { getRecentActivity } = require('../src/services/recentActivity.service');
const routes = require('../src/routes/stripe.routes');

test('the endpoint follows the admin record, permissions and limit', async (t) => {
  let admin;
  t.mock.method(axios, 'get', async () => ({ data: { data: admin } }));
  const queried = [];
  const delegates = [prisma.transaction, prisma.refund, prisma.insuranceVerificationAuditLog];
  const real = delegates.map((d) => d.findMany);
  delegates.forEach((d, i) => {
    d.findMany = async (args) => {
      queried.push(['money', 'money', 'insurance'][i]);
      assert.equal(args.where.hospitalId ?? args.where.transaction?.hospitalId ?? args.where.verification?.hospitalId, 'H1');
      return [];
    };
  });
  t.after(() => delegates.forEach((d, i) => { d.findMany = real[i]; }));

  const app = express();
  app.use('/api/payments/stripe', routes);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const own = { 'x-user-id': 'u1', 'x-user-role': 'HOSPITAL_ADMIN', 'x-tenant-id': 'H1' };
  const get = async (query = '', headers = own) => {
    queried.length = 0;
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/payments/stripe/hospital/recent-activity${query}`, {
      headers: { ...headers, connection: 'close' },
    });
    return { status: res.status, sources: [...new Set(queried)].sort() };
  };
  const record = (extra) => ({ userId: 'u1', hospitalId: 'H1', subRole: 'MASTER_ADMIN', permissions: [], ...extra });
  const sub = (...permissions) => record({ subRole: 'ADMIN', permissions });

  for (const [who, sources] of [
    [record(), ['insurance', 'money']],
    [sub('revenue'), ['money']],
    [sub('insurance_claims'), ['insurance']],
    [sub('patients'), []],
  ]) {
    admin = who;
    assert.deepEqual(await get('?hospitalId=H2'), { status: 200, sources }, JSON.stringify(who));
  }

  admin = record();
  for (const query of ['?limit=0', '?limit=11', '?limit=1.5', '?limit=all', '?limit=']) {
    assert.deepEqual(await get(query), { status: 400, sources: [] }, query);
  }
  assert.equal((await get('', { ...own, 'x-user-role': 'DOCTOR' })).status, 403);
  assert.equal((await get('', { ...own, 'x-user-id': '' })).status, 403);
  admin = record({ hospitalId: 'H2' });
  assert.deepEqual(await get(), { status: 403, sources: [] });
});

test('refuses to read without a hospital', async () => {
  await assert.rejects(() => getRecentActivity('', { money: true, insurance: true, limit: 6 }), /hospitalId is required/);
});

test('events from the database', { skip: !DB_URL && 'ACTIVITY_TEST_DATABASE_URL not set' }, async (t) => {
  t.after(() => prisma.$disconnect());
  await prisma.refund.deleteMany();
  await prisma.transaction.deleteMany();
  await prisma.insuranceVerification.deleteMany();

  const at = (minute) => new Date(Date.UTC(2026, 11, 22, 8, minute));
  const pay = (id, hospitalId, minute) =>
    prisma.transaction.create({
      data: {
        id, appointmentId: `a-${id}`, patientId: 'p', hospitalId, grossAmount: '450', commissionAmount: '0',
        patientName: 'Synthetic Payer', paidAt: minute === null ? null : at(minute),
      },
    });
  const refund = (id, transactionId, minute, status = 'PROCESSED') =>
    prisma.refund.create({
      data: { id, transactionId, amount: '100.5', reason: 'r', reasonCategory: 'ADMIN_MANUAL', status, processedAt: at(minute) },
    });
  const verification = async (hospitalId, logs) => {
    const v = await prisma.insuranceVerification.create({
      data: {
        appointmentId: `v-${hospitalId}`, patientId: 'p', hospitalId, doctorId: 'd', slotId: 's', consultationType: 'VIDEO',
        insurerName: 'Synthetic', memberCardId: 'secret-card', emiratesId: 'secret-eid', patientName: 'Synthetic Insured',
      },
    });
    for (const [id, previousStatus, newStatus, changedByRole, minute] of logs) {
      await prisma.insuranceVerificationAuditLog.create({
        data: {
          id, verificationId: v.id, previousStatus, newStatus, changedByRole, changedBy: 'x',
          verificationSource: 'MANUAL_CONFIRMATION', reason: 'secret-reason', createdAt: at(minute),
        },
      });
    }
    return v;
  };

  await pay('paid', 'H1', 10);
  await pay('unpaid', 'H1', null);
  await pay('theirs', 'H2', 59);
  await refund('refunded', 'paid', 20);
  await refund('pending-refund', 'paid', 58, 'PENDING');
  await refund('their-refund', 'theirs', 57);
  const mine = await verification('H1', [
    ['details', null, 'INSURANCE_DETAILS_RECEIVED', 'PATIENT', 1],
    ['received', 'INSURANCE_DETAILS_RECEIVED', 'VERIFICATION_PENDING', 'SYSTEM', 2],
    ['left-pending', 'VERIFICATION_PENDING', 'VERIFICATION_PENDING', 'HOSPITAL_ADMIN', 3],
    ['waiting', 'VERIFICATION_PENDING', 'AUTHORIZATION_PENDING', 'HOSPITAL_ADMIN', 4],
    ['approved', 'AUTHORIZATION_PENDING', 'APPROVED', 'HOSPITAL_ADMIN', 15],
    ['recheck', 'APPROVED', 'RECHECK_REQUIRED', 'SYSTEM', 25],
    ['resubmitted', 'RECHECK_REQUIRED', 'VERIFICATION_PENDING', 'PATIENT', 30],
    ['rejected', 'VERIFICATION_PENDING', 'REJECTED', 'SYSTEM', 35],
  ]);
  await verification('H2', [['their-rejection', 'VERIFICATION_PENDING', 'REJECTED', 'SYSTEM', 56]]);

  const ids = (items) => items.map((item) => item.id);
  const all = { money: true, insurance: true, limit: 10 };

  await t.test('newest first across sources, one hospital, no intermediate steps', async () => {
    const items = await getRecentActivity('H1', all);

    assert.deepEqual(ids(items), [
      'insurance:rejected', 'insurance:resubmitted', 'insurance:recheck', 'refund:refunded',
      'insurance:approved', 'payment:paid', 'insurance:received',
    ]);
    assert.deepEqual(items.map((item) => item.type), [
      'INSURANCE_REJECTED', 'INSURANCE_RECEIVED', 'INSURANCE_RECHECK', 'REFUND_COMPLETED',
      'INSURANCE_APPROVED', 'PAYMENT_RECEIVED', 'INSURANCE_RECEIVED',
    ]);
    assert.deepEqual(items[3], {
      id: 'refund:refunded', type: 'REFUND_COMPLETED', occurredAt: '2026-12-22T08:20:00.000Z',
      entityId: 'paid', name: 'Synthetic Payer', amount: '100.50',
    });
    assert.equal(items[0].entityId, mine.id);
    assert.ok(!JSON.stringify(items).includes('secret'));
  });

  await t.test('each permission sees only its source, and the limit applies after that', async () => {
    assert.deepEqual(ids(await getRecentActivity('H1', { money: true, insurance: false, limit: 6 })), ['refund:refunded', 'payment:paid']);
    assert.deepEqual(ids(await getRecentActivity('H1', { money: false, insurance: true, limit: 2 })), ['insurance:rejected', 'insurance:resubmitted']);
    assert.deepEqual(await getRecentActivity('H1', { money: false, insurance: false, limit: 6 }), []);
    assert.deepEqual(await getRecentActivity('H3', all), []);
  });

  await t.test('equal times are ordered by ID', async () => {
    await pay('tie-b', 'H4', 40);
    await pay('tie-a', 'H4', 40);

    assert.deepEqual(ids(await getRecentActivity('H4', all)), ['payment:tie-a', 'payment:tie-b']);
    assert.deepEqual(ids(await getRecentActivity('H4', { ...all, limit: 1 })), ['payment:tie-a']);
  });
});
