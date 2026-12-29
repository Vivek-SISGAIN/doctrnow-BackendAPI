const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

process.env.NODE_ENV = "test";
process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.BASE_URL = "http://unused/api/v1/";

// Stub ioredis before loading scheduler.service so no live Redis connection is attempted
const ioredisId = require.resolve("ioredis");
require.cache[ioredisId] = {
  id: ioredisId,
  filename: ioredisId,
  loaded: true,
  exports: class FakeIORedis {
    on() {}
    connect() {
      return Promise.resolve();
    }
    publish() {
      return Promise.resolve(1);
    }
  },
};

const prisma = require("../src/prisma/prisma");
const schedulerService = require("../src/service/scheduler.service");
const { sweepMissedNoShows } = require("../src/cron/noShowSweep.cron");

const stubProp = (t, obj, prop, fn) => {
  const original = obj[prop];
  obj[prop] = fn;
  t.after(() => {
    obj[prop] = original;
  });
};

const baseAppointment = (overrides = {}) => ({
  id: "apt-1",
  doctorId: "doc-1",
  patientId: "pat-1",
  hospitalId: "hosp-1",
  status: "CONFIRMED",
  slot: { startTime: new Date(Date.now() - 20 * 60 * 1000).toISOString() },
  ...overrides,
});

test("triggerNoShowCheck marks NO_SHOW when no consultation record exists", async (t) => {
  const apt = baseAppointment();
  let updatedData = null;
  const notifications = [];

  stubProp(t, axios, "get", async () => ({ data: { success: true, data: null } }));
  stubProp(t, prisma.appointment, "updateMany", async ({ data }) => {
    updatedData = data;
    return { count: 1 };
  });
  stubProp(t, prisma.appointment, "findUnique", async () => ({ ...apt, ...updatedData }));
  stubProp(t, schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin",
    appointmentTime: "29 Dec 2026, 10:30 AM",
  }));
  stubProp(t, schedulerService, "notifyAppointmentParty", async (_a, role, title) => {
    notifications.push({ role, title });
  });

  const res = await schedulerService.triggerNoShowCheck(apt);
  assert.equal(res.outcome, "NO_SHOW");
  assert.deepEqual(updatedData, { status: "NO_SHOW", cancellationReasonCode: "PATIENT_NO_SHOW" });
  assert.equal(notifications.length, 2);
});

test("triggerNoShowCheck marks PROVIDER_NO_SHOW and refunds when patient waited alone", async (t) => {
  const apt = baseAppointment();
  let updatedData = null;
  let refundCalled = false;

  stubProp(t, axios, "get", async () => ({
    data: {
      success: true,
      data: {
        status: "PENDING",
        patientJoinedAt: new Date().toISOString(),
        startedAt: null,
        doctorAuthId: null,
      },
    },
  }));
  stubProp(t, axios, "post", async (url) => {
    if (url.includes("process-cancellation")) refundCalled = true;
    return { data: { success: true } };
  });
  stubProp(t, prisma.appointment, "updateMany", async ({ data }) => {
    updatedData = data;
    return { count: 1 };
  });
  stubProp(t, prisma.appointment, "findUnique", async () => ({ ...apt, ...updatedData }));
  stubProp(t, schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin",
    appointmentTime: "29 Dec 2026, 10:30 AM",
  }));
  stubProp(t, schedulerService, "notifyAppointmentParty", async () => {});

  const res = await schedulerService.triggerNoShowCheck(apt);
  assert.equal(res.outcome, "PROVIDER_NO_SHOW");
  assert.equal(updatedData.status, "CANCELLED");
  assert.equal(updatedData.cancellationReasonCode, "PROVIDER_NO_SHOW");
  assert.equal(refundCalled, true);
});

test("triggerNoShowCheck skips when consultation is IN_PROGRESS or startedAt is set", async (t) => {
  const apt = baseAppointment();
  let updateCalled = false;

  stubProp(t, axios, "get", async () => ({
    data: {
      success: true,
      data: { status: "IN_PROGRESS", startedAt: new Date().toISOString() },
    },
  }));
  stubProp(t, prisma.appointment, "updateMany", async () => {
    updateCalled = true;
    return { count: 1 };
  });

  const res = await schedulerService.triggerNoShowCheck(apt);
  assert.equal(res.outcome, "IN_PROGRESS");
  assert.equal(updateCalled, false);
});

test("triggerNoShowCheck syncs COMPLETED when consultation already ended", async (t) => {
  const apt = baseAppointment();
  let updatedData = null;

  stubProp(t, axios, "get", async () => ({
    data: {
      success: true,
      data: { status: "COMPLETED", endedAt: new Date().toISOString() },
    },
  }));
  stubProp(t, prisma.appointment, "updateMany", async ({ data }) => {
    updatedData = data;
    return { count: 1 };
  });

  const res = await schedulerService.triggerNoShowCheck(apt);
  assert.equal(res.outcome, "COMPLETED");
  assert.deepEqual(updatedData, { status: "COMPLETED" });
});

test("triggerNoShowCheck is idempotent when another worker already claimed the appointment", async (t) => {
  const apt = baseAppointment();
  let notifyCount = 0;

  stubProp(t, axios, "get", async () => ({ data: { success: true, data: null } }));
  stubProp(t, prisma.appointment, "updateMany", async () => ({ count: 0 }));
  stubProp(t, schedulerService, "notifyAppointmentParty", async () => {
    notifyCount += 1;
  });

  const res = await schedulerService.triggerNoShowCheck(apt);
  assert.equal(res.outcome, "ALREADY_HANDLED");
  assert.equal(notifyCount, 0);
});

test("triggerNoShowCheck defers on transient consultation-service errors", async (t) => {
  const apt = baseAppointment();
  let updateCalled = false;

  stubProp(t, axios, "get", async () => {
    const err = new Error("Service Unavailable");
    err.response = { status: 503 };
    throw err;
  });
  stubProp(t, prisma.appointment, "updateMany", async () => {
    updateCalled = true;
    return { count: 1 };
  });

  await assert.rejects(() => schedulerService.triggerNoShowCheck(apt), /Service Unavailable/);
  assert.equal(updateCalled, false);
});

test("sweepMissedNoShows processes batch and isolates per-appointment errors", async (t) => {
  const candidates = [
    baseAppointment({ id: "apt-ok" }),
    baseAppointment({ id: "apt-err" }),
    baseAppointment({ id: "apt-done" }),
  ];

  stubProp(t, prisma.appointment, "findMany", async () => candidates);
  stubProp(t, schedulerService, "triggerNoShowCheck", async (appt) => {
    if (appt.id === "apt-err") throw new Error("transient");
    if (appt.id === "apt-done") return { outcome: "COMPLETED" };
    return { outcome: "NO_SHOW" };
  });

  const summary = await sweepMissedNoShows({ now: new Date("2026-12-29T11:52:00Z") });
  assert.deepEqual(summary, {
    skipped: false,
    checked: 3,
    noShowCount: 1,
    providerNoShowCount: 0,
    completedCount: 1,
  });
});
