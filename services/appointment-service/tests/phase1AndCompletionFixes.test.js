const test = require("node:test");
const assert = require("node:assert/strict");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.BASE_URL = "http://unused/api/v1/";

const stub = (path) => {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports: {} };
};
stub("../src/queue/notification.queue");
stub("../src/service/scheduler.service");

const { calculateAgeYears, isPediatricSpecialty } = require("../src/utils/pediatricEligibility");
const { buildAppointmentIcs } = require("../src/utils/icsBuilder");
const prisma = require("../src/prisma/prisma");
const appointmentService = require("../src/service/appointment.service");

test("calculateAgeYears computes exact age across birthday boundaries", () => {
  const ref = new Date("2026-12-29T12:00:00Z");
  assert.equal(calculateAgeYears("2009-01-15", ref), 17);
  assert.equal(calculateAgeYears("2008-12-29", ref), 18);
  assert.equal(calculateAgeYears("2008-12-30", ref), 17);
  assert.equal(calculateAgeYears(null, ref), null);
});

test("isPediatricSpecialty matches pediatric specialists and rejects adult-only specialties", () => {
  assert.equal(isPediatricSpecialty({ primarySpecialization: "Pediatrics" }), true);
  assert.equal(isPediatricSpecialty({ primarySpecialization: "Paediatric Cardiology" }), true);
  assert.equal(isPediatricSpecialty({ department: "Neonatology" }), true);
  assert.equal(isPediatricSpecialty({ primarySpecialization: "Dermatology" }), false);
  assert.equal(isPediatricSpecialty({ primarySpecialization: "Cardiology" }), false);
});

test("buildAppointmentIcs produces valid RFC 5545 VCALENDAR with UTC timestamps and escaped text", () => {
  const ics = buildAppointmentIcs(
    {
      id: "appt-123",
      status: "CONFIRMED",
      consultationType: "VIDEO",
      reason: "Fever, cough; follow-up",
      slot: {
        startTime: "2026-12-29T10:00:00.000Z",
        endTime: "2026-12-29T10:30:00.000Z",
      },
    },
    { fullName: "Joe Martin", primarySpecialization: "Dermatology" }
  );

  assert.match(ics, /BEGIN:VCALENDAR/);
  assert.match(ics, /BEGIN:VEVENT/);
  assert.match(ics, /DTSTART:20261229T100000Z/);
  assert.match(ics, /DTEND:20261229T103000Z/);
  assert.match(ics, /SUMMARY:DoctorNow Consultation - Dr\. Joe Martin \(Dermatology\)/);
  assert.match(ics, /Fever\\, cough\\; follow-up/);
  assert.match(ics, /STATUS:CONFIRMED/);
  assert.match(ics, /END:VCALENDAR/);
});

test("applyPaymentOutcome('PAID') does not downgrade a COMPLETED appointment back to CONFIRMED", async (t) => {
  const completedAppt = {
    id: "appt-completed-1",
    slotId: "slot-1",
    status: "COMPLETED",
    paymentStatus: "PAID",
    slot: { id: "slot-1", status: "BOOKED" },
  };

  t.mock.method(appointmentService, "findById", async () => completedAppt);
  let transactionCalled = false;
  const origTx = prisma.$transaction;
  prisma.$transaction = async () => {
    transactionCalled = true;
    return completedAppt;
  };

  try {
    const result = await appointmentService.applyPaymentOutcome("appt-completed-1", "PAID");
    assert.equal(result.status, "COMPLETED");
    assert.equal(transactionCalled, false);
  } finally {
    prisma.$transaction = origTx;
  }
});

test("reschedule() enforces 4-hour policySnapshot cutoff for PATIENT", async (t) => {
  const twoHoursFromNow = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  t.mock.method(appointmentService, "findById", async () => ({
    id: "appt-resched-1",
    status: "CONFIRMED",
    paymentStatus: "PAID",
    policySnapshot: { freeCancellationHours: 4 },
    slot: { id: "slot-old", startTime: twoHoursFromNow },
  }));

  await assert.rejects(
    () => appointmentService.reschedule("appt-resched-1", "slot-new", "PATIENT"),
    /Cannot reschedule within 4 hours/
  );
});
