const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:1/unused";
process.env.API_BASE_URL = "http://unused/api/v1";

const prisma = require("../src/prisma/prisma");
const patientService = require("../src/service/patient.service");
const { buildExportCsv, collectPatientExportBundle } = require("../src/utils/gdprExport");
const { anonymizeCurrentPatient } = require("../src/controllers/patient.controller");

test("buildExportCsv formats all GDPR sections and neutralizes formula injection", () => {
  const csv = buildExportCsv({
    patient: {
      id: "pat-1",
      mrn: "MRN-1",
      firstName: "=CMD()",
      lastName: "Tester",
      email: "a@b.com",
      mobileNumber: "+971500000000",
      dateOfBirth: "1995-05-23",
      gender: "MALE",
      nationality: "UAE",
      emiratesId: "784-1995-1234567-1",
      bloodGroup: "O_POS",
      status: "ACTIVE",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    familyMembers: [{ id: "fm-1", firstName: "Child", lastName: "One", relationshipType: "SON" }],
    appointments: [{ id: "apt-1", status: "COMPLETED" }],
    consultations: [{ id: "con-1", diagnosis: "Mild flu" }],
    prescriptions: [{ id: "rx-1", rxId: "RX-001" }],
    documents: [{ id: "doc-1", name: "Report.pdf", type: "LAB_REPORT" }],
    payments: [{ id: "pay-1", amount: 500, currency: "AED", status: "PAID" }],
  });

  assert.match(csv, /# PATIENT_PROFILE/);
  assert.match(csv, /# FAMILY_MEMBERS/);
  assert.match(csv, /# APPOINTMENTS/);
  assert.match(csv, /# CONSULTATIONS/);
  assert.match(csv, /# PRESCRIPTIONS/);
  assert.match(csv, /# DOCUMENTS/);
  assert.match(csv, /# PAYMENTS/);
  assert.match(csv, /'=CMD\(\)/);
  assert.match(csv, /'\+971500000000/);
});

test("collectPatientExportBundle degrades gracefully when downstream services are unreachable", async (t) => {
  const origFm = prisma.familyMember.findMany;
  prisma.familyMember.findMany = async () => [{ id: "fm-1", firstName: "Ali", lastName: "Khan" }];
  t.mock.method(axios, "get", async () => {
    throw new Error("ECONNREFUSED");
  });

  try {
    const bundle = await collectPatientExportBundle(
      { id: "pat-1", firstName: "Nitin", lastName: "Test", email: "n@test.com" },
      { gatewayUrl: "http://unused/api/v1", authHeader: "Bearer x", internalKey: "k" }
    );
    assert.equal(bundle.patient.id, "pat-1");
    assert.equal(bundle.familyMembers.length, 1);
    assert.deepEqual(bundle.appointments, []);
    assert.deepEqual(bundle.prescriptions, []);
  } finally {
    prisma.familyMember.findMany = origFm;
  }
});

test("patientService.anonymize scrubs Patient and FamilyMember PII while preserving clinical ID", async () => {
  let fmUpdateArgs = null;
  let patUpdateArgs = null;
  const origTx = prisma.$transaction;
  prisma.$transaction = async (fn) =>
    fn({
      familyMember: {
        updateMany: async (args) => {
          fmUpdateArgs = args;
          return { count: 1 };
        },
      },
      patient: {
        update: async (args) => {
          patUpdateArgs = args;
          return { id: args.where.id, ...args.data };
        },
      },
    });

  try {
    const res = await patientService.anonymize("12345678-abcd-ef01-2345-67890abcdef0");
    assert.equal(fmUpdateArgs.data.firstName, "Anonymized");
    assert.equal(fmUpdateArgs.data.emiratesId, null);
    assert.equal(patUpdateArgs.data.status, "ANONYMIZED");
    assert.equal(res.firstName, "Anonymized");
    assert.match(res.email, /^anonymized_12345678-abcd-ef01-2345-67890abcdef0@deleted\.doctrnow\.local$/);
    assert.match(res.emiratesId, /^ANON-/);
  } finally {
    prisma.$transaction = origTx;
  }
});

test("anonymizeCurrentPatient blocks erasure when confirmation !== DELETE or upcoming appointments exist", async (t) => {
  const nextCalls = [];
  const resMock = { status: () => ({ json: () => {} }) };

  await anonymizeCurrentPatient(
    { headers: { "x-user-id": "user-1" }, body: { confirmation: "WRONG" } },
    resMock,
    (err) => nextCalls.push(err)
  );
  assert.equal(nextCalls[0].statusCode, 400);

  t.mock.method(patientService, "findByUserId", async () => ({
    id: "pat-1",
    userId: "user-1",
    status: "ACTIVE",
  }));
  t.mock.method(axios, "get", async () => ({
    data: {
      data: [
        {
          id: "apt-upcoming",
          status: "CONFIRMED",
          slot: { startTime: new Date(Date.now() + 3600 * 1000).toISOString() },
        },
      ],
    },
  }));

  const conflictCalls = [];
  await anonymizeCurrentPatient(
    { headers: { "x-user-id": "user-1" }, body: { confirmation: "DELETE" } },
    resMock,
    (err) => conflictCalls.push(err)
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(conflictCalls[0].statusCode, 409);
});
