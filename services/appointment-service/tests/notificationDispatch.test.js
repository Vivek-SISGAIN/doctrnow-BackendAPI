const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.BASE_URL = "http://unused/api/v1/";
process.env.PROFILE_SERVICE_URL = "http://unused-profile:5000";
process.env.NOTIFICATION_SERVICE_URL = "http://unused-notif:3008";

const stub = (path, exportsObj = {}) => {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports: exportsObj };
};
stub("../src/queue/notification.queue", {
  scheduleAppointmentReminders: async () => {},
  schedulePayLaterReminders: async () => {},
  cancelAppointmentReminders: async () => {},
});

const prisma = require("../src/prisma/prisma");
const schedulerService = require("../src/service/scheduler.service");
const appointmentService = require("../src/service/appointment.service");

test.after(() => {
  setTimeout(() => process.exit(0), 50).unref();
});

test("notifyHospitalAdmins resolves admin userIds and dispatches HOSPITAL_ADMIN notification without resolveAuthUserId", async (t) => {
  const posted = [];
  t.mock.method(axios, "get", async (url) => {
    if (url.includes("hospital-admins/hospital/id/hosp-1")) {
      return { data: { data: [{ userId: "hosp-admin-user-1" }, { userId: "hosp-admin-user-2" }] } };
    }
    throw new Error("Unexpected GET " + url);
  });
  t.mock.method(axios, "post", async (url, body) => {
    posted.push({ url, body });
    return { data: { success: true } };
  });

  await schedulerService.notifyHospitalAdmins("hosp-1", "New Appointment Booked", "Body text", {
    appointmentId: "appt-1",
    type: "APPOINTMENT_BOOKED",
  });

  assert.equal(posted.length, 2);
  assert.deepEqual(
    posted.map((p) => p.body.userId).sort(),
    ["hosp-admin-user-1", "hosp-admin-user-2"]
  );
  assert.equal(posted[0].body.payload.targetRole, "HOSPITAL_ADMIN");
});

test("dispatchBookingConfirmedNotifications notifies Patient, Doctor, and Hospital Admin on PAID booking", async (t) => {
  const partyCalls = [];
  const hospitalAdminCalls = [];

  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 29, 2026 at 1:30 PM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    partyCalls.push({ role, title, type: payload.type });
  });
  t.mock.method(schedulerService, "notifyHospitalAdmins", async (hospitalId, title, body, payload) => {
    hospitalAdminCalls.push({ hospitalId, title, type: payload.type });
  });

  await appointmentService.dispatchBookingConfirmedNotifications({
    id: "appt-paid-1",
    patientId: "pat-1",
    doctorId: "doc-1",
    hospitalId: "hosp-1",
    status: "CONFIRMED",
    paymentStatus: "PAID",
    slot: { startTime: "2026-12-29T13:30:00.000Z" },
  });

  await new Promise((r) => setImmediate(r));

  assert.ok(partyCalls.some((c) => c.role === "PATIENT" && c.type === "APPOINTMENT_BOOKED"));
  assert.ok(partyCalls.some((c) => c.role === "DOCTOR" && c.type === "APPOINTMENT_BOOKED"));
  assert.ok(partyCalls.some((c) => c.role === "PATIENT" && c.type === "PAYMENT_DONE"));
  assert.ok(hospitalAdminCalls.some((c) => c.hospitalId === "hosp-1" && c.type === "APPOINTMENT_BOOKED"));
  assert.ok(hospitalAdminCalls.some((c) => c.hospitalId === "hosp-1" && c.type === "PAYMENT_DONE"));
});

test("cancel() notifies Doctor, Patient, and Hospital Admin on patient cancellation", async (t) => {
  const partyCalls = [];
  const hospitalAdminCalls = [];

  const mockAppt = {
    id: "appt-cancel-1",
    patientId: "pat-1",
    doctorId: "doc-1",
    hospitalId: "hosp-1",
    slotId: "slot-1",
    status: "CONFIRMED",
    paymentStatus: "PAID",
    slot: { id: "slot-1", startTime: new Date(Date.now() + 10 * 3600 * 1000).toISOString() },
  };

  t.mock.method(appointmentService, "findById", async () => mockAppt);
  const origTx = prisma.$transaction;
  prisma.$transaction = async (fn) =>
    fn({
      appointment: {
        update: async () => ({ ...mockAppt, status: "CANCELLED" }),
      },
      slot: {
        update: async () => ({}),
      },
    });

  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 29, 2026 at 11:00 PM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    partyCalls.push({ role, title, type: payload.type });
  });
  t.mock.method(schedulerService, "notifyHospitalAdmins", async (hospitalId, title, body, payload) => {
    hospitalAdminCalls.push({ hospitalId, title, type: payload.type });
  });

  try {
    await appointmentService.cancel("appt-cancel-1", "Change of plans", "PATIENT");
    await new Promise((r) => setImmediate(r));

    assert.ok(partyCalls.some((c) => c.role === "DOCTOR" && c.type === "APPOINTMENT_CANCELLED"));
    assert.ok(partyCalls.some((c) => c.role === "PATIENT" && c.type === "APPOINTMENT_CANCELLED"));
    assert.ok(hospitalAdminCalls.some((c) => c.hospitalId === "hosp-1" && c.type === "APPOINTMENT_CANCELLED"));
  } finally {
    prisma.$transaction = origTx;
  }
});

test("sendImmediateNotification sends once to resolved auth userId (no duplicate send to profileId)", async (t) => {
  const posted = [];
  t.mock.method(schedulerService, "resolveAuthUserId", async () => "auth-user-99");
  t.mock.method(axios, "post", async (url, body) => {
    posted.push({ url, body });
    return { data: { success: true } };
  });

  await schedulerService.sendImmediateNotification(
    "patient-profile-99",
    "Appointment Confirmed",
    "Body",
    { targetRole: "PATIENT" }
  );

  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.userId, "auth-user-99");
});

test("markNoShow rejects CANCELLED/COMPLETED, skips notifications if already NO_SHOW, and notifies once on CONFIRMED", async (t) => {
  const notifyCalls = [];
  t.mock.method(appointmentService, "_notifyNoShow", (appt) => {
    notifyCalls.push(appt.id);
  });

  // 1. CANCELLED -> rejects, no notification
  t.mock.method(appointmentService, "findById", async () => ({
    id: "appt-cancelled",
    status: "CANCELLED",
  }));
  await assert.rejects(() => appointmentService.markNoShow("appt-cancelled"), /cancelled/i);
  assert.equal(notifyCalls.length, 0);

  // 2. Already NO_SHOW -> returns idempotently, no notification
  t.mock.method(appointmentService, "findById", async () => ({
    id: "appt-already-noshow",
    status: "NO_SHOW",
  }));
  const resAlready = await appointmentService.markNoShow("appt-already-noshow");
  assert.equal(resAlready.status, "NO_SHOW");
  assert.equal(notifyCalls.length, 0);

  // 3. CONFIRMED -> atomically claims and notifies once
  let findCall = 0;
  t.mock.method(appointmentService, "findById", async () => {
    findCall += 1;
    return {
      id: "appt-confirmed",
      status: findCall === 1 ? "CONFIRMED" : "NO_SHOW",
      hospitalId: "hosp-1",
    };
  });
  const origUpdateMany = prisma.appointment.updateMany;
  prisma.appointment.updateMany = async () => ({ count: 1 });
  try {
    const resOk = await appointmentService.markNoShow("appt-confirmed");
    assert.equal(resOk.status, "NO_SHOW");
    assert.deepEqual(notifyCalls, ["appt-confirmed"]);
  } finally {
    prisma.appointment.updateMany = origUpdateMany;
  }
});

test("applyPaymentOutcome(PAID) is idempotent on NO_SHOW + PAID and never flips NO_SHOW back to CONFIRMED", async (t) => {
  let txCalled = false;
  t.mock.method(appointmentService, "findById", async () => ({
    id: "appt-noshow-paid",
    status: "NO_SHOW",
    paymentStatus: "PAID",
    slotId: "slot-1",
  }));
  const origTx = prisma.$transaction;
  prisma.$transaction = async () => {
    txCalled = true;
    throw new Error("Should not update NO_SHOW + PAID appointment");
  };

  try {
    const res = await appointmentService.applyPaymentOutcome("appt-noshow-paid", "PAID");
    assert.equal(res.status, "NO_SHOW");
    assert.equal(txCalled, false);
  } finally {
    prisma.$transaction = origTx;
  }
});
