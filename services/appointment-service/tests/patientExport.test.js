const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const axios = require("axios");
const express = require("express");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.BASE_URL = "http://unused/api/v1/";
const stub = (path) => {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports: {} };
};
stub("../src/queue/notification.queue");
stub("../src/service/scheduler.service");

const prisma = require("../src/prisma/prisma");
const routes = require("../src/routes/appointment.routes");

test("patient CSV route exports every matching patient", async (t) => {
  const hospitalId = randomUUID();
  const profiles = Object.fromEntries(Array.from({ length: 230 }, (_, i) => [`p${i}`, {
    id: `p${i}`,
    firstName: `First${i}`,
    lastName: i === 2 ? '=HYPERLINK("x")' : "Last",
    email: `u${i}@x.test`,
    mobileNumber: `+97150${1000000 + i}`,
    emiratesId: `784-${i}`,
    dateOfBirth: "1990-01-01T00:00:00.000Z",
    createdAt: i < 30 ? "2026-03-10T08:00:00.000Z" : "2025-01-01T08:00:00.000Z",
  }]));
  const allGroups = Object.keys(profiles).map((patientId) => ({
    patientId, _max: { createdAt: new Date("2026-12-01T10:00:00.000Z") },
  }));
  let groups = allGroups;
  let admin = { userId: "admin", hospitalId, subRole: "MASTER_ADMIN" };
  let where;
  let batches = [];
  let profilesFail = false;

  t.mock.method(axios, "get", async () => ({ data: { data: admin } }));
  t.mock.method(axios, "post", async (url, { ids }) => {
    assert.ok(url.endsWith("profiles/patients/bulk"));
    batches.push(ids.length);
    if (profilesFail) throw new Error("down");
    return { data: { data: Object.fromEntries(ids.filter((id) => profiles[id]).map((id) => [id, profiles[id]])) } };
  });
  const originalGroupBy = prisma.appointment.groupBy;
  prisma.appointment.groupBy = async (options) => {
    where = options.where;
    return groups;
  };
  t.after(() => { prisma.appointment.groupBy = originalGroupBy; });

  const app = express();
  app.use(express.json());
  app.use("/appointments", routes);
  app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));

  const request = (body, role = "HOSPITAL_ADMIN") => {
    batches = [];
    return fetch(`http://127.0.0.1:${server.address().port}/appointments/hospital/patients/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-user-id": "admin", "x-user-role": role },
      body: JSON.stringify(body),
    });
  };
  const lines = async (response) => (await response.text()).trimEnd().split("\r\n");

  await t.test("no filters exports all pages in list order", async () => {
    const response = await request({ filters: {} });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/csv/);
    assert.match(response.headers.get("content-disposition"), /filename="patients-\d{4}-\d\d-\d\d\.csv"/);
    const rows = await lines(response);
    assert.equal(rows.length, 231);
    rows.slice(1).forEach((row, i) => assert.ok(row.startsWith(`"p${i}",`)));
    assert.ok(rows[1].includes('"+971501000000"'));
    assert.ok(rows[1].includes('"01/12/2026","10/03/2026"'));
    assert.ok(rows[3].includes("'=HYPERLINK(\"\"x\"\")"));
    assert.deepEqual(batches, [100, 100, 30]);
    assert.deepEqual(where, { hospitalId });
  });

  await t.test("search and inclusive created dates combine", async () => {
    const day = { startDate: "2026-03-09T20:00:00.000Z", endDate: "2026-03-10T19:59:59.999Z" };
    assert.equal((await lines(await request({ filters: day }))).length, 31);
    assert.equal((await lines(await request({ filters: { ...day, search: "U29@" } }))).length, 2);
    const exact = "2026-03-10T08:00:00.000Z";
    assert.equal((await lines(await request({ filters: { startDate: exact, endDate: exact } }))).length, 31);
    assert.equal((await request({ filters: { search: "nobody" } })).status, 422);
  });

  await t.test("rejects bad input, including a client-supplied hospital", async () => {
    for (const body of [{}, { filters: { hospitalId: "other" } }, { filters: { startDate: "soon" } },
      { filters: { startDate: "2026-02-02", endDate: "2026-01-01" } }]) {
      assert.equal((await request(body)).status, 400);
    }
  });

  await t.test("needs the patients permission", async () => {
    admin = { ...admin, subRole: "ADMIN", permissions: ["consultations"] };
    assert.equal((await request({ filters: {} })).status, 403);
    admin = { ...admin, permissions: ["patients"] };
    assert.equal((await request({ filters: {} })).status, 200);
    assert.equal((await request({ filters: {} }, "PATIENT")).status, 403);
  });

  await t.test("selected columns preserve requested order and hospital scope", async () => {
    profiles.p0.firstName = "مريم";
    const response = await request({ filters: {}, fields: ["email", "firstName", "createdAt"] });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const rows = await lines(response);
    assert.equal(rows.length, 231);
    assert.equal(rows[0], '"Email","First Name","Profile Created At"');
    assert.equal(rows[1], '"u0@x.test","مريم","10/03/2026"');
    assert.deepEqual(where, { hospitalId });
    assert.deepEqual(batches, [100, 100, 30]);
  });

  await t.test("all directory fields omit ambiguous last visit and escape formulas", async () => {
    const { DIRECTORY_FIELDS } = require("../src/service/patientExport.service");
    const response = await request({ filters: {}, fields: DIRECTORY_FIELDS });
    assert.equal(response.status, 200);
    const rows = await lines(response);
    assert.equal(rows[0].split(",").length, 14);
    assert.ok(!rows[0].includes("Last Visit"));
    assert.ok(rows[0].includes("Profile Updated At"));
    assert.ok(rows[3].includes("'=HYPERLINK"));
  });

  await t.test("invalid selections fail before profile retrieval", async () => {
    for (const fields of [[], ["id", "id"], ["lastVisit"], ["__proto__"], ["diagnosis"], "id", null]) {
      assert.equal((await request({ filters: {}, fields })).status, 400);
      assert.equal(batches.length, 0);
    }
  });

  await t.test("missing profiles are omitted without unrelated profile leakage", async () => {
    groups = [...allGroups.slice(0, 2), { patientId: "missing", _max: {} }];
    const rows = await lines(await request({ filters: {}, fields: ["id"] }));
    assert.deepEqual(rows, ['"ID"', '"p0"', '"p1"']);
    groups = allGroups;
  });

  await t.test("never sends a partial file", async () => {
    profilesFail = true;
    assert.equal((await request({ filters: {} })).status, 502);
    profilesFail = false;
    groups = Array.from({ length: 5001 }, () => allGroups[0]);
    const response = await request({ filters: {} });
    assert.equal(response.status, 422);
    assert.match((await response.json()).message, /5,000/);
    assert.equal(batches.length, 0);
  });
});
