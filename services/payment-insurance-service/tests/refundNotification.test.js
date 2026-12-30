const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

process.env.PROFILE_SERVICE_URL = "http://unused-profile:5000";
process.env.NOTIFICATION_SERVICE_URL = "http://unused-notif:3008";
process.env.BASE_URL = "http://unused-gw:8080/api/v1";

const {
  notifyRefundCompleted,
  notifyHospitalInsuranceRequest,
} = require("../src/utils/notificationClient");

test("notifyRefundCompleted sends REFUND_COMPLETED to Patient, Hospital Admin, and Super Admin", async (t) => {
  const sent = [];

  t.mock.method(axios, "get", async (url) => {
    if (url.includes("/patients/pat-1")) {
      return { data: { data: { userId: "auth-patient-1", email: "nitinpunia23@gmail.com" } } };
    }
    if (url.includes("hospital-admins/hospital/id/hosp-1")) {
      return { data: { data: [{ userId: "auth-hosp-admin-1", email: "info@doctrnow.com" }] } };
    }
    if (url.includes("super-admins")) {
      return { data: { data: [{ userId: "auth-super-admin-1", email: "superadmin@doctornow.com" }] } };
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
  assert.deepEqual(byRole.PATIENT.channels, ["IN_APP", "PUSH", "EMAIL"]);
  assert.equal(byRole.PATIENT.payload.to, "nitinpunia23@gmail.com");
  assert.deepEqual(byRole.HOSPITAL_ADMIN.channels, ["IN_APP", "PUSH", "EMAIL"]);
  assert.equal(byRole.HOSPITAL_ADMIN.payload.to, "info@doctrnow.com");
  assert.deepEqual(byRole.SUPER_ADMIN.channels, ["IN_APP", "PUSH", "EMAIL"]);
  assert.equal(byRole.SUPER_ADMIN.payload.to, "superadmin@doctornow.com");
});

test("notifyHospitalInsuranceRequest sends IN_APP + PUSH to Hospital Admin on new request and resubmission", async (t) => {
  const sent = [];

  t.mock.method(axios, "get", async (url) => {
    if (url.includes("hospital-admins/hospital/id/hosp-9")) {
      return { data: { data: [{ userId: "auth-hosp-admin-9" }] } };
    }
    return { data: {} };
  });

  t.mock.method(axios, "post", async (url, body) => {
    sent.push({ url, body });
    return { data: { success: true } };
  });

  await notifyHospitalInsuranceRequest({
    verification: {
      id: "ver-1",
      appointmentId: "appt-9",
      hospitalId: "hosp-9",
      insurerName: "Daman",
      memberCardId: "DM-1234",
      status: "VERIFICATION_PENDING",
    },
    isResubmission: false,
  });

  await notifyHospitalInsuranceRequest({
    verification: {
      id: "ver-1",
      appointmentId: "appt-9",
      hospitalId: "hosp-9",
      insurerName: "Daman",
      memberCardId: "DM-1234",
      status: "VERIFICATION_PENDING",
    },
    isResubmission: true,
  });

  assert.equal(sent.length, 2);
  assert.equal(sent[0].body.userId, "auth-hosp-admin-9");
  assert.equal(sent[0].body.title, "New Insurance Verification Request");
  assert.equal(sent[0].body.payload.type, "INSURANCE_VERIFICATION_REQUEST");
  assert.deepEqual(sent[0].body.channels, ["IN_APP", "PUSH"]);
  assert.equal(sent[1].body.title, "Insurance Details Resubmitted");
  assert.equal(sent[1].body.payload.type, "INSURANCE_VERIFICATION_RESUBMITTED");
  assert.deepEqual(sent[1].body.channels, ["IN_APP", "PUSH"]);
});

test("applyVerificationResult sends Insurance Verification Update (IN_APP + PUSH + EMAIL) to Patient", async (t) => {
  process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
  const prisma = require("../src/config/prismaClient");
  const insuranceService = require("../src/services/insuranceVerification.service");
  const sent = [];

  t.mock.method(axios, "get", async (url) => {
    if (url.includes("/patients/pat-ins-1")) {
      return { data: { data: { userId: "auth-pat-ins-1", email: "nitinpunia23@gmail.com" } } };
    }
    return { data: {} };
  });
  t.mock.method(axios, "post", async (url, body) => {
    sent.push({ url, body });
    return { data: { success: true } };
  });
  t.mock.method(axios, "patch", async () => ({ data: { success: true } }));

  const origFind = prisma.insuranceVerification.findUnique;
  const origTx = prisma.$transaction;
  prisma.insuranceVerification.findUnique = async () => ({
    id: "ver-ins-1",
    patientId: "pat-ins-1",
    hospitalId: "hosp-1",
    appointmentId: "appt-ins-1",
    status: "VERIFICATION_PENDING",
    grossAmount: 500,
    patientShareAmount: 100,
    coveredAmount: 400,
  });
  prisma.$transaction = async (fn) =>
    fn({
      insuranceVerification: {
        update: async () => ({
          id: "ver-ins-1",
          patientId: "pat-ins-1",
          hospitalId: "hosp-1",
          appointmentId: "appt-ins-1",
          status: "INSURANCE_APPROVED",
          eligibilityResult: "ELIGIBLE",
          networkResult: "IN_NETWORK",
          telehealthCoverageResult: "COVERED",
          grossAmount: 500,
          patientShareAmount: 100,
          coveredAmount: 400,
        }),
      },
      insuranceVerificationAuditLog: { create: async () => ({}) },
    });

  try {
    await insuranceService.applyVerificationResult(
      "ver-ins-1",
      { status: "INSURANCE_APPROVED", eligibilityResult: "ELIGIBLE", networkResult: "IN_NETWORK", telehealthCoverageResult: "COVERED", coveredAmount: 400, patientShareAmount: 100 },
      { userId: "hosp-admin-1", role: "HOSPITAL_ADMIN" }
    );
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.userId, "auth-pat-ins-1");
    assert.equal(sent[0].body.title, "Insurance Verification Update");
    assert.deepEqual(sent[0].body.channels, ["IN_APP", "PUSH", "EMAIL"]);
    assert.equal(sent[0].body.payload.to, "nitinpunia23@gmail.com");
  } finally {
    prisma.insuranceVerification.findUnique = origFind;
    prisma.$transaction = origTx;
  }
});
