const test = require('node:test');
const { PrismaClient } = require('@prisma/client');
const assert = require('node:assert/strict');

const databaseUrl = process.env.DOCTOR_REPORT_TEST_DATABASE_URL;
process.env.DATABASE_URL = databaseUrl || 'postgresql://unused:unused@127.0.0.1:1/unused';

const prisma = require('../src/prisma/prisma');
const { getDoctorReportRoster, getDoctorReportProfiles, getDoctorReportOptions } = require('../src/service/doctorReport.service');

test('roster reporting requires explicit hospital scope and rejects invalid statuses', async () => {
  await assert.rejects(getDoctorReportRoster(''), /hospitalId is required/);
  await assert.rejects(getDoctorReportProfiles(' '), /hospitalId is required/);
  await assert.rejects(getDoctorReportProfiles('H1', { status: 'UNKNOWN' }), /Invalid doctor status/);
});

test('groups and filters the scoped roster in Postgres', { skip: !databaseUrl }, async (t) => {
  const fixtureDb = new PrismaClient();
  t.after(() => fixtureDb.$disconnect());

  await fixtureDb.$transaction(async (tx) => {
    await tx.$executeRaw`CREATE TEMP TABLE doctor (
      id text PRIMARY KEY, "fullName" text, "hospitalId" text, "assignedHospitalIds" text[],
      "primarySpecialization" text, status text
    ) ON COMMIT DROP`;
    await tx.$executeRaw`INSERT INTO doctor VALUES
      ('d1', 'Alice Smith', 'H1', ARRAY['H1', 'H1'], 'Cardiology', 'ACTIVE'),
      ('d2', 'Bob 100%', 'H2', ARRAY['H1'], E'\\t  cardiology\\n', 'INACTIVE'),
      ('d3', 'Carol Doe', 'H1', ARRAY[]::text[], 'Neurology', 'ON_LEAVE'),
      ('d4', 'Dave Doe', 'H1', ARRAY[]::text[], ' ', 'PENDING'),
      ('d5', 'Alice Elsewhere', 'H2', ARRAY[]::text[], 'Dermatology', 'ACTIVE')`;

    const original = prisma.$queryRaw;
    prisma.$queryRaw = (...args) => tx.$queryRaw(...args);
    try {
      const { specializations, ...counts } = await getDoctorReportRoster('H1', new Date('2026-02-01T10:00:00Z'));
      assert.deepEqual(counts, {
        asOf: '2026-02-01T10:00:00.000Z', total: 4, active: 1, inactive: 1,
        onLeave: 1, pending: 1, specializationCount: 2,
      });
      assert.deepEqual(specializations.map(({ key, doctorCount }) => [key, doctorCount]), [
        ['cardiology', 2], ['neurology', 1], [null, 1],
      ]);

      const rows = await getDoctorReportProfiles('H1', { specialization: 'CARDIOLOGY' });
      assert.deepEqual(rows.map(({ doctorId }) => doctorId), ['d1', 'd2']);
      assert.deepEqual(await getDoctorReportProfiles('H1', { doctorId: 'd5' }), []);
      assert.deepEqual((await getDoctorReportProfiles('H1', { specialization: null })).map(({ doctorId }) => doctorId), ['d4']);
      assert.deepEqual((await getDoctorReportProfiles('H1', { status: 'INACTIVE', search: ' 100% ' }))
        .map(({ doctorId }) => doctorId), ['d2']);
      assert.equal((await getDoctorReportRoster('H3')).total, 0);
      assert.deepEqual(await getDoctorReportOptions('H1', { page: 1, specialization: 'cardiology' }), {
        doctors: [{ id: 'd1', label: 'Alice Smith' }, { id: 'd2', label: 'Bob 100%' }],
        pagination: { page: 1, totalPages: 1 },
      });
      assert.deepEqual(await getDoctorReportOptions('H1', { page: 2 }), {
        doctors: [], pagination: { page: 2, totalPages: 1 },
      });
    } finally {
      prisma.$queryRaw = original;
    }
  });
});

test('internal report route verifies caller signature before validation', async (t) => {
  const express = require("express");
  const routes = require("../src/routes/doctorReport.routes");
  const oldSecret = process.env.INTERNAL_SERVICE_SECRET;
  process.env.INTERNAL_SERVICE_SECRET = "doctor-report-test-signature";
  const server = express().use(express.json()).use(routes).listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    if (oldSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = oldSecret;
  });
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });

  const url = `http://127.0.0.1:${server.address().port}/roster`;
  const body = { hospitalId: "" };
  const send = (headers = {}) => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  const denied = await send();
  assert.equal(denied.status, 403);
  const invalid = await send({ "x-internal-sig": process.env.INTERNAL_SERVICE_SECRET });
  assert.equal(invalid.status, 400);
});
