/**
 * Run: node --test tests/*.test.js
 *
 * Access control runs without infrastructure. The counting tests need a
 * disposable Postgres with this service's schema and are skipped unless
 * SUMMARY_TEST_DATABASE_URL points at one. They delete every doctor and
 * hospital admin in it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB_URL = process.env.SUMMARY_TEST_DATABASE_URL;
process.env.DATABASE_URL = DB_URL || 'postgresql://unused:unused@127.0.0.1:1/unused';

const express = require('express');
const prisma = require('../src/prisma/prisma');
const routes = require('../src/routes/doctor.routes');

async function request(headers, query = '') {
  const app = express();
  app.use('/api/doctors', routes);
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ message: err.message }));

  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/doctors/summary${query}`, { headers });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

const as = (userId, role = 'HOSPITAL_ADMIN') => ({ 'x-user-id': userId, 'x-user-role': role });

test('rejects a caller without a hospital-admin identity', async () => {
  const denied = [
    {},
    { 'x-user-id': 'u1' },
    { 'x-user-role': 'HOSPITAL_ADMIN', 'x-tenant-id': 'H1' },
    as('u1', 'DOCTOR'),
    as('u1', 'PATIENT'),
    as('u1', 'SUPER_ADMIN'),
  ];

  for (const headers of denied) {
    assert.equal((await request(headers)).status, 403, JSON.stringify(headers));
  }
});

test('counts from the database', { skip: !DB_URL && 'SUMMARY_TEST_DATABASE_URL not set' }, async (t) => {
  let n = 0;
  const doctor = (hospitalId, status, assignedHospitalIds = [hospitalId]) => {
    n += 1;
    return {
      userId: `d${n}`, fullName: `Doctor ${n}`, email: `d${n}@t.local`, mobile: `5${n}`, gender: 'MALE',
      nationality: 'x', emiratesId: `de${n}`, licenseNumber: `L${n}`, licenseType: 'DHA',
      licenseExpiry: new Date('2030-01-01'), yearsOfExperience: 1, medicalDegree: 'm', university: 'u',
      primarySpecialization: 'x', profileImage: '', professionalBio: 'b', schedule: {},
      videoConsultationFee: 1, phoneConsultationFee: 1, followUpFee: 1, hospitalSharePercent: 70,
      platformSharePercent: 30, hospitalId, status, assignedHospitalIds,
    };
  };
  const admin = (userId, hospitalId, subRole, permissions = []) => ({
    userId, hospitalId, subRole, permissions, fullName: userId, email: `${userId}@t.local`,
    phoneNumber: userId, gender: 'MALE', nationality: 'x', emiratesId: `ae-${userId}`,
    hospitalName: 'h', profileImage: '', position: 'p',
  });

  t.after(() => prisma.$disconnect());
  await prisma.doctor.deleteMany();
  await prisma.hospitalAdmin.deleteMany();

  await prisma.hospitalAdmin.createMany({
    data: [
      admin('master', 'H1', 'MASTER_ADMIN'),
      admin('other', 'H2', 'MASTER_ADMIN'),
      admin('empty', 'H9', 'MASTER_ADMIN'),
      admin('allowed', 'H1', 'ADMIN', ['doctors']),
      admin('denied', 'H1', 'ADMIN', ['consultations']),
    ],
  });
  await prisma.doctor.createMany({
    data: [
      doctor('H1', 'ACTIVE'),
      doctor('H1', 'ACTIVE', []), // primary only
      doctor('H2', 'ACTIVE', ['H1']), // assigned only
      doctor('H1', 'ACTIVE', ['H1', 'H1']), // linked twice
      doctor('H1', 'PENDING'),
      doctor('H1', 'PENDING'),
      doctor('H1', 'ON_LEAVE'),
      doctor('H1', 'INACTIVE'),
      doctor('H2', 'PENDING'),
    ],
  });

  const summary = async (userId, extraHeaders = {}, query = '') => {
    const res = await request({ ...as(userId), ...extraHeaders }, query);
    assert.equal(res.status, 200, userId);
    return res.body.data;
  };
  const h1 = { totalRegistered: 8, active: 4, onLeave: 1, pendingActivation: 2 };

  await t.test('each status, with inactive only in the total', async () => {
    assert.deepEqual(await summary('master'), h1);
  });

  await t.test('another hospital sees its own, including a visiting doctor once', async () => {
    assert.deepEqual(await summary('other'), { totalRegistered: 2, active: 1, onLeave: 0, pendingActivation: 1 });
  });

  await t.test('a hospital with no doctors gets zeros', async () => {
    assert.deepEqual(await summary('empty'), { totalRegistered: 0, active: 0, onLeave: 0, pendingActivation: 0 });
  });

  await t.test('spoofed tenant headers and query are ignored', async () => {
    const spoof = { 'x-tenant-id': 'H2', 'x-hospital-id': 'H2' };

    assert.deepEqual(await summary('master', spoof, '?hospitalId=H2'), h1);
  });

  await t.test('sub-admins need the doctors permission', async () => {
    assert.deepEqual(await summary('allowed'), h1);
    assert.equal((await request(as('denied'))).status, 403);
    assert.equal((await request(as('nobody'))).status, 403);
  });

  await t.test('large numbers are counted in full', async () => {
    await prisma.doctor.createMany({ data: Array.from({ length: 5000 }, () => doctor('H9', 'ACTIVE')) });

    assert.equal((await summary('empty')).active, 5000);
  });
});
