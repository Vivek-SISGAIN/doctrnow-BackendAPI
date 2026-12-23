/**
 * Run: node --test tests/
 *
 * Access rules run without infrastructure. The counting tests need a disposable
 * Postgres with this service's schema and are skipped unless
 * SUMMARY_TEST_DATABASE_URL points at one. They delete every slot and
 * appointment in it.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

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
const prisma = require("../src/prisma/prisma");
const { getPatientSummary } = require("../src/service/patientSummary.service");
const routes = require("../src/routes/appointment.routes");

const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, "127.0.0.1", () => resolve(server));
  });
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

test("refuses to count without a hospital", async () => {
  await assert.rejects(() => getPatientSummary(""), /hospitalId is required/);
});

test("access to the patient summary", async (t) => {
  let profile;
  const profileService = await listen((req, res) => {
    res.statusCode = profile.status || 200;
    res.end(JSON.stringify({ success: true, data: profile.data }));
  });
  process.env.PROFILE_SERVICE_URL = urlOf(profileService);

  const app = express();
  app.use("/api/appointments", routes);
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ message: err.message }));
  const server = await listen(app);
  t.after(() => {
    server.close();
    profileService.close();
  });

  const realQuery = prisma.$queryRaw;
  let queried;
  prisma.$queryRaw = async (strings, ...values) => {
    queried = values;
    return [{ served: 3, new_now: 1, returning: 2, new_before: 0, patient_days: 0 }];
  };
  t.after(() => {
    prisma.$queryRaw = realQuery;
  });

  const admin = (extra) => ({ data: { userId: "u1", hospitalId: "H1", subRole: "MASTER_ADMIN", permissions: [], ...extra } });
  const own = { "x-user-id": "u1", "x-user-role": "HOSPITAL_ADMIN" };
  const call = async (headers, answer = admin()) => {
    profile = answer;
    queried = undefined;
    const res = await fetch(`${urlOf(server)}/api/appointments/hospital/patient-summary?hospitalId=H2`, { headers });
    return { status: res.status, body: await res.json(), queried };
  };

  await t.test("uses the hospital on the admin's record, not the one the client sends", async () => {
    const res = await call({ ...own, "x-tenant-id": "H2", "x-hospital-id": "H2" });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.totalServed, 3);
    assert.ok(res.queried.includes("H1"));
    assert.ok(!res.queried.includes("H2"));
  });

  await t.test("allows a sub-admin with the patients permission", async () => {
    assert.equal((await call(own, admin({ subRole: "ADMIN", permissions: ["patients"] }))).status, 200);
  });

  await t.test("refuses everyone else without touching the data", async () => {
    const refused = [
      [{ ...own, "x-user-role": "DOCTOR" }],
      [{ ...own, "x-user-role": "SUPER_ADMIN" }],
      [{ "x-user-role": "HOSPITAL_ADMIN", "x-tenant-id": "H1" }],
      [own, admin({ subRole: "ADMIN", permissions: ["doctors"] })],
      [own, admin({ userId: "someone-else" })],
      [own, admin({ hospitalId: "" })],
      [own, { status: 404 }],
    ];

    for (const [headers, answer] of refused) {
      const res = await call(headers, answer);
      assert.equal(res.status, 403, JSON.stringify([headers, answer]));
      assert.equal(res.queried, undefined);
    }
  });

  await t.test("a failed permission lookup is an error, not zero patients", async () => {
    const res = await call(own, { status: 500 });

    assert.equal(res.status, 502);
    assert.equal(res.body.data, undefined);
    assert.equal(res.queried, undefined);
  });
});

test("counts from the database", { skip: !DB_URL && "SUMMARY_TEST_DATABASE_URL not set" }, async (t) => {
  t.after(() => prisma.$disconnect());
  await prisma.appointment.deleteMany();
  await prisma.slot.deleteMany();

  let n = 0;
  const visit = async (hospitalId, patientId, startTime, status = "COMPLETED", extra = {}) => {
    const slot = await prisma.slot.create({
      data: { doctorId: `d${(n += 1)}`, startTime: new Date(startTime), endTime: new Date(startTime) },
    });
    await prisma.appointment.create({
      data: { hospitalId, patientId, doctorId: slot.doctorId, slotId: slot.id, status, ...extra },
    });
  };
  // 14:00 in Dubai on 22 December.
  const now = new Date("2026-12-22T10:00:00Z");
  const summary = (hospitalId, at = now) => getPatientSummary(hospitalId, at);
  const figures = (totalServed, newThisMonth, returningThisMonth, newGrowthPercent, averagePerDay) =>
    ({ totalServed, newThisMonth, returningThisMonth, newGrowthPercent, averagePerDay });

  await t.test("a hospital with no patients", async () => {
    assert.deepEqual(await summary("H1"), figures(0, 0, 0, null, 0));
  });

  await t.test("only completed visits count, each patient once", async () => {
    await visit("H1", "repeat", "2026-12-02T08:00:00Z");
    await visit("H1", "repeat", "2026-12-03T08:00:00Z");
    await visit("H1", "family", "2026-12-03T08:00:00Z", "COMPLETED", { familyMemberId: "child" });
    await visit("H1", "family", "2026-12-03T09:00:00Z");
    for (const status of ["PENDING", "CONFIRMED", "CANCELLED", "NO_SHOW"]) {
      await visit("H1", status, "2026-12-04T08:00:00Z", status);
    }
    await visit("H1", "future", "2026-12-30T08:00:00Z");

    // Both are new. Patient-days: repeat 2, family 1, over 22 days.
    assert.deepEqual(await summary("H1"), figures(2, 2, 0, null, 0.1));
  });

  await t.test("new and returning follow the whole history at that hospital", async () => {
    await visit("H2", "old-and-back", "2025-03-01T08:00:00Z");
    await visit("H2", "old-and-back", "2026-12-05T08:00:00Z");
    await visit("H2", "old-only", "2026-05-01T08:00:00Z");
    await visit("H2", "brand-new", "2026-12-06T08:00:00Z");
    await visit("H2", "repeat", "2026-12-07T08:00:00Z"); // also seen at H1

    assert.deepEqual(await summary("H2"), figures(4, 2, 1, null, 0.1));
  });

  await t.test("days, months and years change at Dubai midnight", async () => {
    await visit("H3", "november", "2026-11-30T19:59:59Z");
    await visit("H3", "december", "2026-11-30T20:00:00Z");

    // 30 November is after the 22nd, so it is outside the comparison window.
    assert.deepEqual(await summary("H3"), figures(2, 1, 0, null, 0));
    assert.equal((await summary("H3", new Date("2026-12-31T20:00:00Z"))).newThisMonth, 0);
  });

  await t.test("growth compares the same days of last month", async () => {
    await visit("H4", "a", "2026-11-05T08:00:00Z");
    await visit("H4", "b", "2026-11-22T08:00:00Z");
    await visit("H4", "late", "2026-11-23T08:00:00Z"); // after the same day last month
    for (const id of ["c", "d", "e"]) await visit("H4", id, "2026-12-10T08:00:00Z");

    assert.equal((await summary("H4")).newGrowthPercent, 50);
  });

  await t.test("a short previous month stays inside that month", async () => {
    await visit("H5", "feb", "2027-02-28T08:00:00Z");
    await visit("H5", "mar", "2027-03-01T08:00:00Z");

    assert.equal((await summary("H5", new Date("2027-03-31T10:00:00Z"))).newGrowthPercent, 0);
  });

  await t.test("large numbers are counted in full", async () => {
    const ids = Array.from({ length: 3000 }, (_, i) => `bulk-${i}`);
    await prisma.slot.createMany({
      data: ids.map((id) => ({ id, doctorId: id, startTime: new Date("2026-12-10T08:00:00Z"), endTime: new Date("2026-12-10T08:00:00Z") })),
    });
    await prisma.appointment.createMany({
      data: ids.map((id) => ({ hospitalId: "H6", patientId: id, doctorId: id, slotId: id, status: "COMPLETED" })),
    });

    assert.equal((await summary("H6")).totalServed, 3000);
  });
});
