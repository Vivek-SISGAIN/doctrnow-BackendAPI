const test = require("node:test");
const { PrismaClient } = require("@prisma/client");
const assert = require("node:assert/strict");

const databaseUrl = process.env.DOCTOR_REPORT_TEST_DATABASE_URL;
process.env.DATABASE_URL = databaseUrl || "postgresql://unused:unused@127.0.0.1:1/unused";

const prisma = require("../src/prisma/prisma");
const { getDoctorReportAppointments } = require("../src/service/doctorReport.service");

const february = { from: "2026-02-01", to: "2026-02-01" };
const now = new Date("2026-02-01T10:00:00Z");

test("rejects missing scope, malformed dates, and invalid filter arrays before querying", async () => {
  await assert.rejects(getDoctorReportAppointments("", february), /hospitalId is required/);
  await assert.rejects(getDoctorReportAppointments("H1", { ...february, from: "2026-2-01" }), /YYYY-MM-DD/);
  await assert.rejects(getDoctorReportAppointments("H1", { ...february, to: "2026-02-30" }), /valid calendar/);
  await assert.rejects(getDoctorReportAppointments("H1", { ...february, to: "2026-01-31" }), /before end date/);
  await assert.rejects(getDoctorReportAppointments("H1", { ...february, to: "2027-02-02" }), /366 days/);
  await assert.rejects(getDoctorReportAppointments("H1", { ...february, doctorIds: "d1" }), /doctorIds/);
});

test("empty doctor selection returns zero buckets and a null rate without a database", async () => {
  const result = await getDoctorReportAppointments("H1", { ...february, doctorIds: [] }, now);

  assert.deepEqual(result.range, {
    ...february,
    startAt: "2026-01-31T20:00:00.000Z",
    endBefore: "2026-02-01T20:00:00.000Z",
  });
  assert.deepEqual(result.metrics, {
    scheduled: 0, completed: 0, upcoming: 0, cancelled: 0, noShow: 0, terminalTotal: 0, completionRate: null,
  });
  assert.deepEqual(result.trend, [{ date: "2026-02-01", scheduled: 0, completed: 0 }]);
  assert.deepEqual(result.byDoctor, []);
});

test("weekly and monthly zero buckets follow the Dubai calendar across year end", async () => {
  const weekly = await getDoctorReportAppointments("H1", {
    from: "2026-12-30", to: "2027-02-01", doctorIds: [],
  }, now);
  assert.equal(weekly.granularity, "week");
  assert.deepEqual(weekly.trend.map(({ date }) => date), [
    "2026-12-28", "2027-01-04", "2027-01-11", "2027-01-18", "2027-01-25", "2027-02-01",
  ]);

  const monthly = await getDoctorReportAppointments("H1", {
    from: "2026-11-30", to: "2027-03-02", doctorIds: [],
  }, now);
  assert.equal(monthly.granularity, "month");
  assert.deepEqual(monthly.trend.map(({ date }) => date), [
    "2026-11-01", "2026-12-01", "2027-01-01", "2027-02-01", "2027-03-01",
  ]);
});

test("aggregates scoped rows, buckets and terminal outcomes in Postgres", { skip: !databaseUrl }, async (t) => {
  const fixtureDb = new PrismaClient();
  t.after(() => fixtureDb.$disconnect());

  await fixtureDb.$transaction(async (tx) => {
    // Temporary tables shadow the service tables only within this connection.
    await tx.$executeRaw`CREATE TEMP TABLE slots (id text PRIMARY KEY, "startTime" timestamp NOT NULL) ON COMMIT DROP`;
    await tx.$executeRaw`CREATE TEMP TABLE appointments (
      "slotId" text, "hospitalId" text, "doctorId" text, status text, notes text
    ) ON COMMIT DROP`;
    await tx.$executeRaw`INSERT INTO slots VALUES
      ('first', '2026-01-31 20:00:00'), ('before', '2026-01-31 19:59:59'),
      ('end', '2026-02-01 20:00:00'), ('past', '2026-02-01 09:59:59'),
      ('now', '2026-02-01 10:00:00'), ('future', '2026-02-01 11:00:00')`;
    await tx.$executeRaw`INSERT INTO appointments VALUES
      ('first', 'H1', 'd1', 'COMPLETED', null),
      ('past', 'H1', 'd1', 'PENDING', null),
      ('now', 'H1', 'd1', 'CONFIRMED', null),
      ('future', 'H1', 'd1', 'PENDING', null),
      ('future', 'H1', 'd1', 'CANCELLED', 'Prior notes followed by Rescheduled to new slot'),
      ('past', 'H1', 'former', 'CANCELLED', null),
      ('past', 'H1', 'former', 'NO_SHOW', null),
      ('before', 'H1', 'd1', 'COMPLETED', null),
      ('end', 'H1', 'd1', 'COMPLETED', null),
      ('first', 'H2', 'd1', 'COMPLETED', null),
      ('first', 'unknown', 'd1', 'CANCELLED', null)`;

    const original = prisma.$queryRaw;
    prisma.$queryRaw = (...args) => tx.$queryRaw(...args);
    try {
      const all = await getDoctorReportAppointments("H1", february, now);
      assert.deepEqual(all.metrics, {
        scheduled: 6, completed: 1, upcoming: 2, cancelled: 1, noShow: 1, terminalTotal: 3, completionRate: 1 / 3,
      });
      assert.deepEqual(all.trend, [{ date: "2026-02-01", scheduled: 6, completed: 1 }]);
      assert.deepEqual(all.byDoctor.map(({ doctorId }) => doctorId).sort(), ["d1", "former"]);

      const doctor = await getDoctorReportAppointments("H1", {
        ...february, doctorIds: ["d1", "d1"], includeTrend: false,
      }, now);
      assert.equal(doctor.byDoctor.length, 1);
      assert.equal(doctor.metrics.scheduled, 4);
      assert.equal(doctor.metrics.completionRate, 1);
      assert.deepEqual(doctor.trend, []);

      const weekly = await getDoctorReportAppointments("H1", {
        from: "2026-02-01", to: "2026-03-07",
      }, now);
      assert.deepEqual(weekly.trend[0], { date: "2026-01-26", scheduled: 6, completed: 1 });
      assert.deepEqual(weekly.trend[1], { date: "2026-02-02", scheduled: 1, completed: 1 });

      const monthly = await getDoctorReportAppointments("H1", {
        from: "2026-02-01", to: "2026-05-07",
      }, now);
      assert.deepEqual(monthly.trend[0], { date: "2026-02-01", scheduled: 7, completed: 2 });
      assert.deepEqual(monthly.trend[1], { date: "2026-03-01", scheduled: 0, completed: 0 });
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

  const url = `http://127.0.0.1:${server.address().port}/activity`;
  const body = { hospitalId: "H1", from: "2026-02-30", to: "2026-03-01" };
  const send = (headers = {}) => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  const denied = await send();
  assert.equal(denied.status, 403);
  const invalid = await send({ "x-internal-sig": process.env.INTERNAL_SERVICE_SECRET });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, "INVALID_DOCTOR_REPORT_RANGE");
});
