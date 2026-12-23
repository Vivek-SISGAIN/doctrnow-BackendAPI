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

test("appointment CSV route exports the selected scope", async (t) => {
  const hospitalId = randomUUID();
  const doctorId = randomUUID();
  const patientId = randomUUID();
  const rows = Array.from({ length: 47 }, () => ({
    id: randomUUID(),
    doctorId,
    patientId,
    status: "CONFIRMED",
    paymentStatus: "PAID",
    reason: '=HYPERLINK("test")',
  }));

  const app = express();
  app.use(express.json());
  app.use("/appointments", routes);
  app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));

  const originalFindMany = prisma.appointment.findMany;
  const originalGet = axios.get;
  const originalPost = axios.post;
  let query;
  let resultRows = rows;
  prisma.appointment.findMany = async (options) => {
    query = options;
    return options.where.id ? resultRows.filter((row) => options.where.id.in.includes(row.id)) : resultRows;
  };
  axios.get = async () => ({ data: { data: { userId: "admin", hospitalId, subRole: "MASTER_ADMIN" } } });
  axios.post = async () => ({ data: { data: {} } });
  t.after(() => {
    prisma.appointment.findMany = originalFindMany;
    axios.get = originalGet;
    axios.post = originalPost;
  });

  const request = (body) => fetch("http://127.0.0.1:" + server.address().port + "/appointments/hospital/export", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-user-id": "admin",
      "x-user-role": "HOSPITAL_ADMIN",
    },
    body: JSON.stringify(body),
  });

  await t.test("all data uses the applied filters without table pagination", async () => {
    const response = await request({
      scope: "all",
      filters: { status: "CONFIRMED", paymentStatus: "PAID", doctorId, search: doctorId.slice(0, 5),
        startDate: "2026-12-01T00:00:00.000Z", excludeRescheduled: true },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/csv/);
    assert.match(response.headers.get("content-disposition"), /attachment; filename="appointments-/);
    const lines = (await response.text()).trimEnd().split("\r\n");
    assert.equal(lines.length, 48);
    for (const [index, row] of rows.entries()) assert.ok(lines[index + 1].startsWith('"' + row.id + '",'));
    assert.ok(lines[1].includes("'=HYPERLINK(\"\"test\"\")"));
    assert.equal(query.where.hospitalId, hospitalId);
    assert.equal(query.where.doctorId, doctorId);
    assert.equal(query.where.status, "CONFIRMED");
    assert.equal(query.where.paymentStatus, "PAID");
    assert.deepEqual(query.where.OR[0], { id: { contains: doctorId.slice(0, 5) } });
    assert.equal(query.where.slot.startTime.gte.toISOString(), "2026-12-01T00:00:00.000Z");
    assert.ok(query.where.AND);
    assert.equal(query.skip, undefined);
  });

  await t.test("loaded data preserves the exact displayed IDs and order", async () => {
    const selected = rows.slice(10, 20).reverse().map((row) => row.id);
    const response = await request({ scope: "loaded", appointmentIds: selected });
    assert.equal(response.status, 200);
    const lines = (await response.text()).trimEnd().split("\r\n");
    assert.equal(lines.length, 11);
    for (const [index, id] of selected.entries()) assert.ok(lines[index + 1].startsWith('"' + id + '",'));
    assert.deepEqual(query.where, { hospitalId, id: { in: selected } });
  });

  await t.test("a missing loaded ID fails instead of downloading a partial file", async () => {
    const response = await request({ scope: "loaded", appointmentIds: [rows[0].id, randomUUID()] });
    assert.equal(response.status, 409);
  });

  await t.test("rejects an oversized result before profile lookup", async () => {
    resultRows = Array.from({ length: 5001 }, () => rows[0]);
    const response = await request({ scope: "all", filters: {} });
    assert.equal(response.status, 422);
    assert.match((await response.json()).message, /5,000/);
  });

  await t.test("patient name narrows the appointment list and CSV before pagination", async () => {
    const matchingPatientId = randomUUID();
    const matchingRow = { ...rows[46], patientId: matchingPatientId };
    const candidates = [...rows.slice(0, 46), matchingRow];
    const profiles = {
      [patientId]: { firstName: "Other", lastName: "Patient" },
      [matchingPatientId]: { firstName: "Taylor", lastName: "Example" },
    };
    const originalCount = prisma.appointment.count;
    const queries = [];
    const matchingRows = (where) => candidates.filter((row) =>
      !where.patientId || where.patientId.in.includes(row.patientId),
    );
    prisma.appointment.findMany = async (options) => {
      queries.push(options);
      const records = matchingRows(options.where);
      if (options.distinct) {
        return [...new Set(records.map((row) => row.patientId))].map((id) => ({ patientId: id }));
      }
      const start = options.skip ?? 0;
      return records.slice(start, start + options.take);
    };
    prisma.appointment.count = async ({ where }) => matchingRows(where).length;
    axios.post = async (url, { ids }) => {
      if (url.includes("patients/bulk")) {
        return { data: { data: Object.fromEntries(ids.map((id) => [id, profiles[id]])) } };
      }
      if (url.includes("doctors/bulk")) {
        return { data: { data: { [doctorId]: { fullName: "Doctor Example" } } } };
      }
      return { data: { data: {} } };
    };

    try {
      const queryString = new URLSearchParams({
        patientName: "YLoR EX", page: "1", limit: "10", doctorId, status: "CONFIRMED",
        hospitalId: "ignored-client-scope",
      });
      const list = await fetch(
        "http://127.0.0.1:" + server.address().port + "/appointments?" + queryString,
        { headers: { "x-user-id": "admin", "x-user-role": "HOSPITAL_ADMIN" } },
      );
      assert.equal(list.status, 200);
      const { data, pagination } = await list.json();
      assert.deepEqual(data.map(({ id }) => id), [matchingRow.id]);
      assert.equal(pagination.total, 1);

      const csv = await request({
        scope: "all",
        filters: { patientName: "YLoR EX", doctorId, status: "CONFIRMED" },
      });
      assert.equal(csv.status, 200);
      const lines = (await csv.text()).trimEnd().split("\r\n");
      assert.equal(lines.length, 2);
      assert.ok(lines[1].startsWith('"' + matchingRow.id + '",'));
      assert.deepEqual(queries[0].where, { doctorId, hospitalId, status: "CONFIRMED" });
      assert.deepEqual(queries[1].where.patientId, { in: [matchingPatientId] });
      assert.deepEqual(queries[1].where, queries[3].where);

      const empty = await request({ scope: "all", filters: { patientName: "Unmatched" } });
      assert.equal(empty.status, 200);
      assert.equal((await empty.text()).trimEnd().split("\r\n").length, 1);
    } finally {
      prisma.appointment.count = originalCount;
    }
  });
});
