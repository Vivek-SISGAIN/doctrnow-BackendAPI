const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

process.env.PROFILE_SERVICE_URL = "http://unused-profile:5000";
process.env.NOTIFICATION_SERVICE_URL = "http://unused-notif:3008";
process.env.BASE_URL = "http://unused-gw:8080/api/v1";

const { notifyRefundCompleted } = require("../src/utils/notificationClient");

test("notifyRefundCompleted sends REFUND_COMPLETED to Patient, Hospital Admin, and Super Admin", async (t) => {
  const sent = [];

  t.mock.method(axios, "get", async (url) => {
    if (url.includes("/patients/pat-1")) {
      return { data: { data: { userId: "auth-patient-1" } } };
    }
    if (url.includes("hospital-admins/hospital/id/hosp-1")) {
      return { data: { data: [{ userId: "auth-hosp-admin-1" }] } };
    }
    if (url.includes("super-admins")) {
      return { data: { data: [{ userId: "auth-super-admin-1" }] } };
    }
    return { data: {} };
  });

  t.mock.method(axios, "post", async (url, body) => {
    sent.push({ url, body });
    return { data: { success: true } };
  });

  await notifyRefundCompleted({
    transaction: {
      id: "txn-1",
      patientId: "pat-1",
      hospitalId: "hosp-1",
      appointmentId: "appt-1",
      grossAmount: 500,
    },
    refundAmount: 250,
  });

  assert.equal(sent.length, 3);
  const byRole = Object.fromEntries(sent.map((s) => [s.body.payload.targetRole, s.body]));
  assert.equal(byRole.PATIENT.userId, "auth-patient-1");
  assert.match(byRole.PATIENT.body, /AED 250\.00/);
  assert.equal(byRole.HOSPITAL_ADMIN.userId, "auth-hosp-admin-1");
  assert.equal(byRole.SUPER_ADMIN.userId, "auth-super-admin-1");
  assert.equal(byRole.PATIENT.payload.type, "REFUND_COMPLETED");
});
