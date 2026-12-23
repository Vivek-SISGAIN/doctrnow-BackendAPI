/**
 * Run: node --test tests/
 *
 * Date boundaries and access control run without infrastructure. The counting
 * tests need a disposable, migrated Postgres and are skipped unless
 * SUMMARY_TEST_DATABASE_URL points at one. They delete every row in it.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const DB_URL = process.env.SUMMARY_TEST_DATABASE_URL;
process.env.DATABASE_URL = DB_URL || "postgresql://unused:unused@127.0.0.1:1/unused";

// The real queue and scheduler modules open Redis connections on load.
const stub = (request, exports) => {
  const path = require.resolve(request);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};
stub("../src/queue/notification.queue", {
  scheduleAppointmentReminders: async () => {},
  cancelAppointmentReminders: async () => {},
});
stub("../src/service/scheduler.service", {});

const express = require("express");
const axios = require("axios");
const prisma = require("../src/prisma/prisma");
const { getSummaryDateRanges, getRecentMonthRanges } = require("../src/utils/summaryDateRanges");
const { getHospitalSummary, getHospitalTrends } = require("../src/service/hospitalSummary.service");
const routes = require("../src/routes/appointment.routes");

const iso = (range) => [range.from.toISOString(), range.before.toISOString()];

test("days start at Dubai midnight, not UTC midnight", () => {
  // 20:30 UTC on 21 Dec is already 00:30 on 22 Dec in Dubai.
  const ranges = getSummaryDateRanges(new Date("2026-12-21T20:30:00Z"));

  assert.deepEqual(iso(ranges.today), ["2026-12-21T20:00:00.000Z", "2026-12-22T20:00:00.000Z"]);
  assert.deepEqual(iso(ranges.yesterday), ["2026-12-20T20:00:00.000Z", "2026-12-21T20:00:00.000Z"]);
  assert.deepEqual(iso(ranges.next7Days), ["2026-12-21T20:00:00.000Z", "2026-12-28T20:00:00.000Z"]);
  assert.deepEqual(iso(ranges.next30Days), ["2026-12-21T20:00:00.000Z", "2027-01-20T20:00:00.000Z"]);
});

test("the week runs Monday to Sunday", () => {
  const week = ["2026-12-20T20:00:00.000Z", "2026-12-27T20:00:00.000Z"];

  // Monday 21 Dec and Sunday 27 Dec, both midday.
  assert.deepEqual(iso(getSummaryDateRanges(new Date("2026-12-21T08:00:00Z")).currentWeek), week);
  assert.deepEqual(iso(getSummaryDateRanges(new Date("2026-12-27T08:00:00Z")).currentWeek), week);
});

test("month and year boundaries", () => {
  // 00:30 on 1 Jan 2027 in Dubai.
  const ranges = getSummaryDateRanges(new Date("2026-12-31T20:30:00Z"));

  assert.deepEqual(iso(ranges.currentMonth), ["2026-12-31T20:00:00.000Z", "2027-01-31T20:00:00.000Z"]);
  assert.deepEqual(iso(ranges.yesterday), ["2026-12-30T20:00:00.000Z", "2026-12-31T20:00:00.000Z"]);
});

test("refuses to count without a hospital", async () => {
  await assert.rejects(() => getHospitalSummary(""), /hospitalId is required/);
});

// Stands in for profile-service: each test sets whose record it returns.
let record;
let lookupError;
axios.get = async () => {
  if (lookupError) throw lookupError;
  return { data: { data: record } };
};
const adminRecord = (extra) => ({ userId: "u1", hospitalId: "H1", subRole: "MASTER_ADMIN", permissions: [], ...extra });
const own = { "x-user-id": "u1", "x-user-role": "HOSPITAL_ADMIN" };

async function request(headers, query = "", path = "summary") {
  const app = express();
  app.use("/api/appointments", routes);
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ message: err.message }));

  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/appointments/hospital/${path}${query}`, { headers });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

test("month buckets follow Dubai months across a year end", () => {
  // 00:30 on 1 Jan 2027 in Dubai.
  const months = getRecentMonthRanges(new Date("2026-12-31T20:30:00Z"));

  assert.deepEqual(months.map((m) => m.month), ["2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01"]);
  assert.deepEqual(iso(months[5]), ["2026-12-31T20:00:00.000Z", "2027-01-31T20:00:00.000Z"]);
  assert.equal(months[4].before.getTime(), months[5].from.getTime());
});

test("access to the consultation summary and trends", async (t) => {
  const realQuery = prisma.$queryRaw;
  let queried;
  prisma.$queryRaw = async (strings, ...values) => {
    queried = JSON.stringify(values);
    return [{}];
  };
  t.after(() => {
    prisma.$queryRaw = realQuery;
  });

  const call = async (headers, path) => {
    queried = undefined;
    const res = await request(headers, "?hospitalId=H2", path);
    return res.status;
  };

  for (const path of ["summary", "trends"]) {
    record = adminRecord();
    lookupError = undefined;

    assert.equal(await call({ ...own, "x-tenant-id": "H2", "x-hospital-id": "H2" }, path), 200);
    assert.ok(queried.includes("H1") && !queried.includes("H2"), "uses the record's hospital");

    record = adminRecord({ subRole: "ADMIN", permissions: ["consultations"] });
    assert.equal(await call(own, path), 200);

    for (const [headers, answer] of [
      [own, adminRecord({ subRole: "ADMIN", permissions: ["patients"] })],
      [own, adminRecord({ userId: "someone-else" })],
      [own, adminRecord({ hospitalId: "" })],
      [{ "x-user-role": "HOSPITAL_ADMIN", "x-tenant-id": "H1" }, adminRecord()],
      [{ "x-user-id": "u1", "x-user-role": "DOCTOR", "x-tenant-id": "H1" }, adminRecord()],
    ]) {
      record = answer;
      assert.equal(await call(headers, path), 403, path + JSON.stringify([headers, answer]));
      assert.equal(queried, undefined);
    }

    record = adminRecord();
    lookupError = Object.assign(new Error("down"), { response: { status: 500 } });
    assert.equal(await call(own, path), 502);
    assert.equal(queried, undefined);
    lookupError = undefined;
  }
});

test("counts from the database", { skip: !DB_URL && "SUMMARY_TEST_DATABASE_URL not set" }, async (t) => {
  // Tuesday 22 Dec 2026, 12:00 in Dubai.
  const now = new Date("2026-12-22T08:00:00Z");
  let n = 0;

  const add = async (hospitalId, startTime, status, notes) => {
    n += 1;
    const start = new Date(startTime);
    const slot = await prisma.$queryRaw`
      INSERT INTO "slots" ("id", "doctorId", "startTime", "endTime", "status", "updatedAt")
      VALUES (${`slot-${n}`}, ${`doc-${n}`}, ${start.toISOString()}::timestamptz AT TIME ZONE 'UTC',
              ${start.toISOString()}::timestamptz AT TIME ZONE 'UTC', 'BOOKED', now())
      RETURNING "id"`;
    await prisma.$executeRaw`
      INSERT INTO "appointments" ("id", "patientId", "doctorId", "hospitalId", "slotId", "status", "notes", "updatedAt")
      VALUES (${`apt-${n}`}, 'p', ${`doc-${n}`}, ${hospitalId}, ${slot[0].id},
              ${status}::"AppointmentStatus", ${notes ?? null}, now())`;
  };

  t.after(() => prisma.$disconnect());
  await prisma.$executeRaw`DELETE FROM "slots"`;

  await t.test("a hospital with no appointments", async () => {
    const data = await getHospitalSummary("EMPTY", now);

    assert.deepEqual(data.upcoming, { today: 0, next7Days: 0, next30Days: 0 });
    assert.deepEqual(data.completed, { currentWeek: 0, currentMonth: 0 });
    assert.deepEqual(data.todayBreakdown, { booked: 0, completed: 0, cancelled: 0, noShow: 0 });
    assert.deepEqual(data.comparison, { todayCount: 0, yesterdayCount: 0, percentageChange: null });
  });

  // Today, including both edges of the Dubai day.
  await add("H1", "2026-12-21T20:00:00Z", "CONFIRMED");
  await add("H1", "2026-12-22T19:59:59Z", "PENDING");
  await add("H1", "2026-12-22T05:00:00Z", "COMPLETED");
  await add("H1", "2026-12-22T06:00:00Z", "CANCELLED");
  await add("H1", "2026-12-22T06:30:00Z", "CANCELLED", "Knee pain\nRescheduled to new slot");
  await add("H1", "2026-12-22T07:00:00Z", "NO_SHOW");
  // Yesterday: two that count, one cancelled that does not.
  await add("H1", "2026-12-21T19:59:59Z", "COMPLETED");
  await add("H1", "2026-12-21T06:00:00Z", "NO_SHOW");
  await add("H1", "2026-12-21T07:00:00Z", "CANCELLED");
  // Later: inside 7 days, at its edge, inside 30 days, outside 30 days.
  await add("H1", "2026-12-28T19:59:59Z", "CONFIRMED");
  await add("H1", "2026-12-28T20:00:00Z", "CONFIRMED");
  await add("H1", "2027-01-20T19:59:59Z", "PENDING");
  await add("H1", "2027-01-20T20:00:00Z", "CONFIRMED");
  // Earlier this month but before this week, and last month.
  await add("H1", "2026-12-02T06:00:00Z", "COMPLETED");
  await add("H1", "2026-11-30T06:00:00Z", "COMPLETED");
  // Another hospital.
  await add("H2", "2026-12-22T06:00:00Z", "CONFIRMED");

  await t.test("statuses, ranges and reschedules", async () => {
    const data = await getHospitalSummary("H1", now);

    assert.deepEqual(data.upcoming, { today: 2, next7Days: 3, next30Days: 5 });
    // Week: today's and yesterday's completions. Month: those plus 2 Dec.
    assert.deepEqual(data.completed, { currentWeek: 2, currentMonth: 3 });
    assert.deepEqual(data.todayBreakdown, { booked: 2, completed: 1, cancelled: 1, noShow: 1 });
    assert.deepEqual(data.comparison, { todayCount: 4, yesterdayCount: 2, percentageChange: 100 });
  });

  await t.test("the list filters return the rows behind each number", async () => {
    const service = require("../src/service/appointment.service");
    const ranges = getSummaryDateRanges(now);
    const count = (status, range, extra) =>
      prisma.appointment.count({
        where: service.buildWhereClause({
          hospitalId: "H1",
          status,
          startDate: range.from.toISOString(),
          endDate: new Date(range.before.getTime() - 1).toISOString(),
          ...extra,
        }),
      });

    assert.equal(await count("CONFIRMED,PENDING", ranges.next30Days), 5);
    assert.equal(await count("COMPLETED", ranges.currentMonth), 3);
    assert.equal(await count("CANCELLED", ranges.today), 2);
    assert.equal(await count("CANCELLED", ranges.today, { excludeRescheduled: "true" }), 1);
  });

  await t.test("another hospital sees only its own", async () => {
    const data = await getHospitalSummary("H2", now);

    assert.equal(data.upcoming.next30Days, 1);
    assert.equal(data.completed.currentMonth, 0);
  });

  await t.test("a fall gives a negative change", async () => {
    await add("H3", "2026-12-21T06:00:00Z", "COMPLETED");
    await add("H3", "2026-12-21T07:00:00Z", "COMPLETED");
    await add("H3", "2026-12-21T08:00:00Z", "COMPLETED");
    await add("H3", "2026-12-21T09:00:00Z", "COMPLETED");
    await add("H3", "2026-12-22T06:00:00Z", "CONFIRMED");

    assert.equal((await getHospitalSummary("H3", now)).comparison.percentageChange, -75);
  });

  await t.test("large volume is counted in full", async () => {
    await prisma.$executeRaw`
      INSERT INTO "slots" ("id", "doctorId", "startTime", "endTime", "status", "updatedAt")
      SELECT 'bulk-' || i, 'bulk-doc-' || i, '2026-12-22 08:00:00', '2026-12-22 08:30:00', 'BOOKED', now()
      FROM generate_series(1, 15000) i`;
    await prisma.$executeRaw`
      INSERT INTO "appointments" ("id", "patientId", "doctorId", "hospitalId", "slotId", "status", "updatedAt")
      SELECT 'bulk-' || i, 'p', 'bulk-doc-' || i, 'H4', 'bulk-' || i, 'CONFIRMED', now()
      FROM generate_series(1, 15000) i`;

    assert.equal((await getHospitalSummary("H4", now)).upcoming.today, 15000);
  });

  await t.test("monthly trends per Dubai month", async () => {
    // Both edges of November, and the first instant of the oldest month.
    await add("H5", "2026-10-31T20:00:00Z", "COMPLETED");
    await add("H5", "2026-11-30T19:59:59Z", "NO_SHOW");
    await add("H5", "2026-06-30T20:00:00Z", "CONFIRMED");
    await add("H5", "2026-06-30T19:59:59Z", "COMPLETED"); // before the window
    // Rescheduled from November to December: counted once, in December.
    await add("H5", "2026-11-10T06:00:00Z", "CANCELLED", "Rescheduled to new slot");
    await add("H5", "2026-12-28T06:00:00Z", "CONFIRMED");
    await add("H5", "2026-12-05T06:00:00Z", "CANCELLED");
    await add("H5", "2027-01-05T06:00:00Z", "CONFIRMED"); // after the window

    const data = await getHospitalTrends("H5", now);

    assert.equal(data.timezone, "Asia/Dubai");
    assert.deepEqual(
      data.series.map((m) => [m.month, m.scheduled, m.completed]),
      [["2026-07", 1, 0], ["2026-08", 0, 0], ["2026-09", 0, 0], ["2026-10", 0, 0], ["2026-11", 2, 1], ["2026-12", 1, 0]],
    );
  });

  await t.test("the current month agrees with the summary card", async () => {
    const [summary, trends] = await Promise.all([getHospitalSummary("H1", now), getHospitalTrends("H1", now)]);

    assert.equal(trends.series[5].completed, summary.completed.currentMonth);
  });

  await t.test("the route ignores a hospitalId in the query", async () => {
    record = adminRecord({ hospitalId: "EMPTY" });
    const res = await request(own, "?hospitalId=H1");

    assert.equal(res.status, 200);
    assert.equal(res.body.data.upcoming.next30Days, 0);
  });
});
