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

test("dispatchBookingConfirmedNotifications sends 1 Patient, 1 Doctor, 1 Hospital Admin on Pay Later (unpaid) booking", async (t) => {
  const partyCalls = [];
  const hospitalAdminCalls = [];

  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 30, 2026 at 02:00 PM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    partyCalls.push({ role, title, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });
  t.mock.method(schedulerService, "notifyHospitalAdmins", async (hospitalId, title, body, payload) => {
    hospitalAdminCalls.push({ hospitalId, title, type: payload.type });
  });

  await appointmentService.dispatchBookingConfirmedNotifications({
    id: "appt-paylater-1",
    patientId: "pat-1",
    doctorId: "doc-1",
    hospitalId: "hosp-1",
    status: "CONFIRMED",
    paymentStatus: "PENDING",
    slot: { startTime: "2026-12-30T10:00:00.000Z" },
  });

  await new Promise((r) => setImmediate(r));

  assert.equal(partyCalls.filter((c) => c.role === "PATIENT").length, 1);
  assert.equal(partyCalls.filter((c) => c.role === "DOCTOR").length, 1);
  assert.equal(hospitalAdminCalls.length, 1);
  assert.equal(partyCalls[0].sendEmail, true);
  assert.equal(partyCalls[1].sendEmail, true);
});

test("triggerReminder sends PAYMENT_REMINDER with sendEmail=true and 15m/5m/3m/1m/15s reminders without email", async (t) => {
  const sent = [];
  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 30, 2026 at 02:00 PM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    sent.push({ role, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });

  const appt = { id: "appt-rem-1", patientId: "pat-1", doctorId: "doc-1", hospitalId: "hosp-1" };
  await schedulerService.triggerReminder(appt, "PATIENT", "PAYMENT_REMINDER");
  await schedulerService.triggerReminder(appt, "PATIENT", "APPOINTMENT_REMINDER_15");
  await schedulerService.triggerReminder(appt, "PATIENT", "APPOINTMENT_REMINDER_3");
  await schedulerService.triggerReminder(appt, "DOCTOR", "APPOINTMENT_APPROACHING");
  await schedulerService.triggerReminder(appt, "DOCTOR", "APPOINTMENT_REMINDER_1");
  await schedulerService.triggerReminder(appt, "DOCTOR", "APPOINTMENT_STARTING_NOW");

  assert.equal(sent.length, 6);
  assert.equal(sent[0].type, "PAYMENT_REMINDER");
  assert.equal(sent[0].sendEmail, true);
  for (const r of sent.slice(1)) {
    assert.equal(r.sendEmail, false);
  }
});

test("payLaterExpiry cron notifies Patient (with sendEmail=true) when auto-cancelling expired unpaid booking", async (t) => {
  const { processExpiredPayLaterBookings } = require("../src/cron/payLaterExpiry.cron");
  const sent = [];

  const origFindMany = prisma.appointment.findMany;
  const origTx = prisma.$transaction;
  prisma.appointment.findMany = async () => [
    { id: "appt-exp-1", slotId: "slot-exp-1", patientId: "pat-1", doctorId: "doc-1", hospitalId: "hosp-1" },
  ];
  prisma.$transaction = async (fn) =>
    fn({
      appointment: { update: async () => ({ id: "appt-exp-1", slotId: "slot-exp-1", patientId: "pat-1", doctorId: "doc-1", hospitalId: "hosp-1", status: "CANCELLED" }) },
      slot: { update: async () => ({}) },
    });
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    sent.push({ role, title, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });

  try {
    const res = await processExpiredPayLaterBookings();
    assert.equal(res.cancelledCount, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].role, "PATIENT");
    assert.equal(sent[0].type, "APPOINTMENT_CANCELLED");
    assert.equal(sent[0].sendEmail, true);
  } finally {
    prisma.appointment.findMany = origFindMany;
    prisma.$transaction = origTx;
  }
});

test("reschedule() notifies Doctor (1, sendEmail=true) when Patient reschedules, and Patient (1, sendEmail=true) when Doctor reschedules", async (t) => {
  const sent = [];
  const futureStart = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

  t.mock.method(appointmentService, "findById", async () => ({
    id: "appt-old-1",
    patientId: "pat-1",
    doctorId: "doc-1",
    hospitalId: "hosp-1",
    slotId: "slot-old",
    status: "CONFIRMED",
    paymentStatus: "PAID",
    consultationType: "VIDEO",
    reason: "Checkup",
    notes: "",
    extendUsed: false,
    slot: { id: "slot-old", startTime: futureStart },
  }));

  const origTx = prisma.$transaction;
  const origSlotFindUnique = prisma.slot.findUnique;
  const origApptUpdateMany = prisma.appointment.updateMany;
  const origSlotUpdate = prisma.slot.update;
  prisma.slot.findUnique = async () => ({ id: "slot-new", doctorId: "doc-1", status: "AVAILABLE", startTime: futureStart });
  prisma.$transaction = async (fn) =>
    fn({
      slot: {
        findUnique: async () => ({ id: "slot-new", doctorId: "doc-1", status: "AVAILABLE", startTime: futureStart }),
        update: async () => ({}),
      },
      appointment: {
        updateMany: async () => ({ count: 1 }),
        update: async () => ({ id: "appt-old-1", status: "CANCELLED" }),
        create: async () => ({
          id: "appt-new-1",
          patientId: "pat-1",
          doctorId: "doc-1",
          hospitalId: "hosp-1",
          slotId: "slot-new",
          status: "CONFIRMED",
          paymentStatus: "PAID",
          slot: { id: "slot-new", startTime: futureStart },
        }),
      },
    });
  prisma.appointment.updateMany = origApptUpdateMany;
  prisma.slot.update = origSlotUpdate;

  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 31, 2026 at 03:00 PM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    sent.push({ role, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });

  try {
    await appointmentService.reschedule("appt-old-1", "slot-new", "PATIENT");
    await appointmentService.reschedule("appt-old-1", "slot-new", "DOCTOR");
    await new Promise((r) => setImmediate(r));

    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], { role: "DOCTOR", type: "APPOINTMENT_RESCHEDULED", sendEmail: true });
    assert.deepEqual(sent[1], { role: "PATIENT", type: "APPOINTMENT_RESCHEDULED", sendEmail: true });
  } finally {
    prisma.$transaction = origTx;
    prisma.slot.findUnique = origSlotFindUnique;
  }
});

test("complete() notifies Doctor (1) and Patient (1) on consultation completion", async (t) => {
  const sent = [];
  const origUpdateMany = prisma.appointment.updateMany;
  let findCount = 0;
  t.mock.method(appointmentService, "findById", async () => {
    findCount += 1;
    return {
      id: "appt-comp-1",
      patientId: "pat-1",
      doctorId: "doc-1",
      hospitalId: "hosp-1",
      status: findCount % 2 === 1 ? "CONFIRMED" : "COMPLETED",
      slot: { startTime: new Date().toISOString() },
    };
  });
  prisma.appointment.updateMany = async () => ({ count: 1 });
  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 30, 2026 at 02:00 PM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    sent.push({ role, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });

  try {
    await appointmentService.complete("appt-comp-1");
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((s) => s.role).sort(), ["DOCTOR", "PATIENT"]);
    assert.equal(sent[0].type, "APPOINTMENT_COMPLETED");
  } finally {
    prisma.appointment.updateMany = origUpdateMany;
  }
});

test("triggerNoShowCheck notifies Patient (sendEmail=true), Doctor, and Hospital Admin on Patient No-Show; and Patient + Doctor (sendEmail=true) on Provider No-Show", async (t) => {
  const partySent = [];
  const adminSent = [];

  const origUpdateMany = prisma.appointment.updateMany;
  const origFindUnique = prisma.appointment.findUnique;
  prisma.appointment.updateMany = async () => ({ count: 1 });
  prisma.appointment.findUnique = async () => ({
    id: "appt-ns-1",
    patientId: "pat-1",
    doctorId: "doc-1",
    hospitalId: "hosp-1",
    status: "NO_SHOW",
    slot: { startTime: new Date(Date.now() - 20 * 60 * 1000).toISOString() },
  });
  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 30, 2026 at 10:00 AM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    partySent.push({ role, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });
  t.mock.method(schedulerService, "notifyHospitalAdmins", async (hospitalId, title, body, payload) => {
    adminSent.push({ hospitalId, type: payload.type });
  });

  // 1. Patient No-Show (404 from consultation-service)
  t.mock.method(axios, "get", async () => {
    const err = new Error("Not Found");
    err.response = { status: 404 };
    throw err;
  });

  try {
    const res1 = await schedulerService.triggerNoShowCheck({
      id: "appt-ns-1",
      patientId: "pat-1",
      doctorId: "doc-1",
      hospitalId: "hosp-1",
      status: "CONFIRMED",
    });
    assert.equal(res1.outcome, "NO_SHOW");
    assert.equal(partySent.length, 2);
    assert.equal(adminSent.length, 1);
    assert.deepEqual(partySent.find((x) => x.role === "PATIENT"), { role: "PATIENT", type: "APPOINTMENT_NO_SHOW", sendEmail: true });
    assert.deepEqual(partySent.find((x) => x.role === "DOCTOR"), { role: "DOCTOR", type: "APPOINTMENT_NO_SHOW", sendEmail: false });

    // 2. Provider No-Show (patientJoinedAt=true, startedAt=null)
    partySent.length = 0;
    adminSent.length = 0;
    t.mock.method(axios, "get", async () => ({
      data: { data: { patientJoinedAt: new Date().toISOString(), startedAt: null, doctorAuthId: null } },
    }));
    t.mock.method(axios, "post", async () => ({ data: { success: true } }));

    const res2 = await schedulerService.triggerNoShowCheck({
      id: "appt-ns-2",
      patientId: "pat-1",
      doctorId: "doc-1",
      hospitalId: "hosp-1",
      status: "CONFIRMED",
    });
    assert.equal(res2.outcome, "PROVIDER_NO_SHOW");
    assert.equal(partySent.length, 2);
    assert.equal(partySent[0].type, "PROVIDER_NO_SHOW");
    assert.equal(partySent[0].sendEmail, true);
    assert.equal(partySent[1].sendEmail, true);
  } finally {
    prisma.appointment.updateMany = origUpdateMany;
    prisma.appointment.findUnique = origFindUnique;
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

test("dispatchBookingConfirmedNotifications sends 1 Patient, 1 Doctor, 1 Hospital Admin on Pay Later (unpaid) booking", async (t) => {
  const partyCalls = [];
  const hospitalAdminCalls = [];

  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 30, 2026 at 02:00 PM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    partyCalls.push({ role, title, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });
  t.mock.method(schedulerService, "notifyHospitalAdmins", async (hospitalId, title, body, payload) => {
    hospitalAdminCalls.push({ hospitalId, title, type: payload.type });
  });

  await appointmentService.dispatchBookingConfirmedNotifications({
    id: "appt-paylater-1",
    patientId: "pat-1",
    doctorId: "doc-1",
    hospitalId: "hosp-1",
    status: "CONFIRMED",
    paymentStatus: "PENDING",
    slot: { startTime: "2026-12-30T10:00:00.000Z" },
  });

  await new Promise((r) => setImmediate(r));

  assert.equal(partyCalls.filter((c) => c.role === "PATIENT").length, 1);
  assert.equal(partyCalls.filter((c) => c.role === "DOCTOR").length, 1);
  assert.equal(hospitalAdminCalls.length, 1);
  assert.equal(partyCalls[0].sendEmail, true);
  assert.equal(partyCalls[1].sendEmail, true);
});

test("triggerReminder sends PAYMENT_REMINDER with sendEmail=true and 15m/5m/3m/1m/15s reminders without email", async (t) => {
  const sent = [];
  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 30, 2026 at 02:00 PM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    sent.push({ role, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });

  const appt = { id: "appt-rem-1", patientId: "pat-1", doctorId: "doc-1", hospitalId: "hosp-1" };
  await schedulerService.triggerReminder(appt, "PATIENT", "PAYMENT_REMINDER");
  await schedulerService.triggerReminder(appt, "PATIENT", "APPOINTMENT_REMINDER_15");
  await schedulerService.triggerReminder(appt, "PATIENT", "APPOINTMENT_REMINDER_3");
  await schedulerService.triggerReminder(appt, "DOCTOR", "APPOINTMENT_APPROACHING");
  await schedulerService.triggerReminder(appt, "DOCTOR", "APPOINTMENT_REMINDER_1");
  await schedulerService.triggerReminder(appt, "DOCTOR", "APPOINTMENT_STARTING_NOW");

  assert.equal(sent.length, 6);
  assert.equal(sent[0].type, "PAYMENT_REMINDER");
  assert.equal(sent[0].sendEmail, true);
  for (const r of sent.slice(1)) {
    assert.equal(r.sendEmail, false);
  }
});

test("payLaterExpiry cron notifies Patient (with sendEmail=true) when auto-cancelling expired unpaid booking", async (t) => {
  const { processExpiredPayLaterBookings } = require("../src/cron/payLaterExpiry.cron");
  const sent = [];

  const origFindMany = prisma.appointment.findMany;
  const origTx = prisma.$transaction;
  prisma.appointment.findMany = async () => [
    { id: "appt-exp-1", slotId: "slot-exp-1", patientId: "pat-1", doctorId: "doc-1", hospitalId: "hosp-1" },
  ];
  prisma.$transaction = async (fn) =>
    fn({
      appointment: { update: async () => ({ id: "appt-exp-1", slotId: "slot-exp-1", patientId: "pat-1", doctorId: "doc-1", hospitalId: "hosp-1", status: "CANCELLED" }) },
      slot: { update: async () => ({}) },
    });
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    sent.push({ role, title, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });

  try {
    const res = await processExpiredPayLaterBookings();
    assert.equal(res.cancelledCount, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].role, "PATIENT");
    assert.equal(sent[0].type, "APPOINTMENT_CANCELLED");
    assert.equal(sent[0].sendEmail, true);
  } finally {
    prisma.appointment.findMany = origFindMany;
    prisma.$transaction = origTx;
  }
});

test("reschedule() notifies Doctor (1, sendEmail=true) when Patient reschedules, and Patient (1, sendEmail=true) when Doctor reschedules", async (t) => {
  const sent = [];
  const futureStart = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

  t.mock.method(appointmentService, "findById", async () => ({
    id: "appt-old-1",
    patientId: "pat-1",
    doctorId: "doc-1",
    hospitalId: "hosp-1",
    slotId: "slot-old",
    status: "CONFIRMED",
    paymentStatus: "PAID",
    consultationType: "VIDEO",
    reason: "Checkup",
    notes: "",
    extendUsed: false,
    slot: { id: "slot-old", startTime: futureStart },
  }));

  const origTx = prisma.$transaction;
  const origSlotFindUnique = prisma.slot.findUnique;
  const origApptUpdateMany = prisma.appointment.updateMany;
  const origSlotUpdate = prisma.slot.update;
  prisma.slot.findUnique = async () => ({ id: "slot-new", doctorId: "doc-1", status: "AVAILABLE", startTime: futureStart });
  prisma.$transaction = async (fn) =>
    fn({
      slot: {
        findUnique: async () => ({ id: "slot-new", doctorId: "doc-1", status: "AVAILABLE", startTime: futureStart }),
        update: async () => ({}),
      },
      appointment: {
        updateMany: async () => ({ count: 1 }),
        update: async () => ({ id: "appt-old-1", status: "CANCELLED" }),
        create: async () => ({
          id: "appt-new-1",
          patientId: "pat-1",
          doctorId: "doc-1",
          hospitalId: "hosp-1",
          slotId: "slot-new",
          status: "CONFIRMED",
          paymentStatus: "PAID",
          slot: { id: "slot-new", startTime: futureStart },
        }),
      },
    });
  prisma.appointment.updateMany = origApptUpdateMany;
  prisma.slot.update = origSlotUpdate;

  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 31, 2026 at 03:00 PM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    sent.push({ role, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });

  try {
    await appointmentService.reschedule("appt-old-1", "slot-new", "PATIENT");
    await appointmentService.reschedule("appt-old-1", "slot-new", "DOCTOR");
    await new Promise((r) => setImmediate(r));

    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], { role: "DOCTOR", type: "APPOINTMENT_RESCHEDULED", sendEmail: true });
    assert.deepEqual(sent[1], { role: "PATIENT", type: "APPOINTMENT_RESCHEDULED", sendEmail: true });
  } finally {
    prisma.$transaction = origTx;
    prisma.slot.findUnique = origSlotFindUnique;
  }
});

test("complete() notifies Doctor (1) and Patient (1) on consultation completion", async (t) => {
  const sent = [];
  const origUpdateMany = prisma.appointment.updateMany;
  let findCount = 0;
  t.mock.method(appointmentService, "findById", async () => {
    findCount += 1;
    return {
      id: "appt-comp-1",
      patientId: "pat-1",
      doctorId: "doc-1",
      hospitalId: "hosp-1",
      status: findCount % 2 === 1 ? "CONFIRMED" : "COMPLETED",
      slot: { startTime: new Date().toISOString() },
    };
  });
  prisma.appointment.updateMany = async () => ({ count: 1 });
  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 30, 2026 at 02:00 PM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    sent.push({ role, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });

  try {
    await appointmentService.complete("appt-comp-1");
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((s) => s.role).sort(), ["DOCTOR", "PATIENT"]);
    assert.equal(sent[0].type, "APPOINTMENT_COMPLETED");
  } finally {
    prisma.appointment.updateMany = origUpdateMany;
  }
});

test("triggerNoShowCheck notifies Patient (sendEmail=true), Doctor, and Hospital Admin on Patient No-Show; and Patient + Doctor (sendEmail=true) on Provider No-Show", async (t) => {
  const partySent = [];
  const adminSent = [];

  const origUpdateMany = prisma.appointment.updateMany;
  const origFindUnique = prisma.appointment.findUnique;
  prisma.appointment.updateMany = async () => ({ count: 1 });
  prisma.appointment.findUnique = async () => ({
    id: "appt-ns-1",
    patientId: "pat-1",
    doctorId: "doc-1",
    hospitalId: "hosp-1",
    status: "NO_SHOW",
    slot: { startTime: new Date(Date.now() - 20 * 60 * 1000).toISOString() },
  });
  t.mock.method(schedulerService, "fetchAppointmentContext", async () => ({
    doctorName: "Joe Martin",
    patientName: "Nitin Sisgain",
    appointmentTime: "Dec 30, 2026 at 10:00 AM",
  }));
  t.mock.method(schedulerService, "notifyAppointmentParty", async (appt, role, title, body, payload) => {
    partySent.push({ role, type: payload.type, sendEmail: Boolean(payload.sendEmail) });
  });
  t.mock.method(schedulerService, "notifyHospitalAdmins", async (hospitalId, title, body, payload) => {
    adminSent.push({ hospitalId, type: payload.type });
  });

  // 1. Patient No-Show (404 from consultation-service)
  t.mock.method(axios, "get", async () => {
    const err = new Error("Not Found");
    err.response = { status: 404 };
    throw err;
  });

  try {
    const res1 = await schedulerService.triggerNoShowCheck({
      id: "appt-ns-1",
      patientId: "pat-1",
      doctorId: "doc-1",
      hospitalId: "hosp-1",
      status: "CONFIRMED",
    });
    assert.equal(res1.outcome, "NO_SHOW");
    assert.equal(partySent.length, 2);
    assert.equal(adminSent.length, 1);
    assert.deepEqual(partySent.find((x) => x.role === "PATIENT"), { role: "PATIENT", type: "APPOINTMENT_NO_SHOW", sendEmail: true });
    assert.deepEqual(partySent.find((x) => x.role === "DOCTOR"), { role: "DOCTOR", type: "APPOINTMENT_NO_SHOW", sendEmail: false });

    // 2. Provider No-Show (patientJoinedAt=true, startedAt=null)
    partySent.length = 0;
    adminSent.length = 0;
    t.mock.method(axios, "get", async () => ({
      data: { data: { patientJoinedAt: new Date().toISOString(), startedAt: null, doctorAuthId: null } },
    }));
    t.mock.method(axios, "post", async () => ({ data: { success: true } }));

    const res2 = await schedulerService.triggerNoShowCheck({
      id: "appt-ns-2",
      patientId: "pat-1",
      doctorId: "doc-1",
      hospitalId: "hosp-1",
      status: "CONFIRMED",
    });
    assert.equal(res2.outcome, "PROVIDER_NO_SHOW");
    assert.equal(partySent.length, 2);
    assert.equal(partySent[0].type, "PROVIDER_NO_SHOW");
    assert.equal(partySent[0].sendEmail, true);
    assert.equal(partySent[1].sendEmail, true);
  } finally {
    prisma.appointment.updateMany = origUpdateMany;
    prisma.appointment.findUnique = origFindUnique;
  }
});
