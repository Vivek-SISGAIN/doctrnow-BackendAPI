'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { generateQrMatrix } = require('../src/utils/qrMatrix');
const prescriptionPdfService = require('../src/service/prescription-pdf.service');

// Use direct module mocks via require.cache
const prismaPath = path.resolve(__dirname, '../src/prisma/prisma.js');
const docSvcPath = path.resolve(__dirname, '../src/service/prescription-document.service.js');
const notifSvcPath = path.resolve(__dirname, '../src/service/prescription-notification.service.js');
const s3SvcPath = path.resolve(__dirname, '../src/service/s3.service.js');

const mockMedications = [
  {
    id: 'med-amox',
    genericName: 'Amoxicillin',
    brandNames: ['Amoxil'],
    drugClass: 'Penicillin Antibiotic',
    contraindications: ['Penicillin hypersensitivity'],
    interactingClasses: ['Anticoagulant'],
    isControlled: false,
    isDiscontinued: false,
  },
  {
    id: 'med-ibu',
    genericName: 'Ibuprofen',
    brandNames: ['Brufen'],
    drugClass: 'NSAID',
    contraindications: ['Active peptic ulcer', 'Pregnancy (3rd trimester)'],
    interactingClasses: ['Anticoagulant'],
    isControlled: false,
    isDiscontinued: false,
  },
  {
    id: 'med-warf',
    genericName: 'Warfarin',
    brandNames: ['Coumadin'],
    drugClass: 'Anticoagulant',
    contraindications: ['Pregnancy'],
    interactingClasses: ['NSAID'],
    isControlled: false,
    isDiscontinued: false,
  },
  {
    id: 'med-ator',
    genericName: 'Atorvastatin',
    brandNames: ['Lipitor'],
    drugClass: 'Statin',
    contraindications: ['Active liver disease'],
    interactingClasses: ['Macrolide Antibiotic'],
    isControlled: false,
    isDiscontinued: false,
  },
  {
    id: 'med-azith',
    genericName: 'Azithromycin',
    brandNames: ['Zithromax'],
    drugClass: 'Macrolide Antibiotic',
    contraindications: ['QT prolongation'],
    interactingClasses: ['Statin'],
    isControlled: false,
    isDiscontinued: false,
  },
];

let emailCalls = [];
let archivedIds = [];
let createdRevisions = [];

const mockPrisma = {
  medication: {
    findMany: async () => mockMedications,
    upsert: async () => ({}),
  },
  doctorFavoriteMedication: {
    findMany: async () => [],
    findUnique: async () => null,
    create: async () => ({}),
    delete: async () => ({}),
  },
  prescriptionMedication: {
    findMany: async () => [],
  },
  prescription: {
    findUnique: async ({ where }) => {
      if (where.id === 'rx-1' || where.rxId === 'RX-2026-1222-001') {
        return {
          id: 'rx-1',
          rxId: 'RX-2026-1222-001',
          appointmentId: 'appt-1',
          consultationId: 'cons-1',
          patientId: 'pat-1',
          doctorId: 'doc-1',
          diagnosis: 'Acute Pharyngitis',
          icd10Code: 'J02.9',
          secondaryDiagnoses: [],
          clinicalNotes: null,
          followUpDays: 7,
          recommendedTests: ['CBC'],
          medicalCertificate: { issued: true, restDays: 2, fitToResumeDate: '2026-12-25', notes: 'Rest advised' },
          version: 1,
          parentPrescriptionId: null,
          isArchived: false,
          lifecycle: 'SENT',
          medications: [],
          precautions: [],
          dietRecommendations: [],
        };
      }
      if (where.id === 'rx-2') {
        return {
          id: 'rx-2',
          rxId: 'RX-2026-1222-001-V2',
          appointmentId: 'appt-1',
          consultationId: 'cons-1',
          patientId: 'pat-1',
          doctorId: 'doc-1',
          diagnosis: 'Acute Pharyngitis',
          version: 2,
          lifecycle: 'SIGNED',
          isArchived: false,
        };
      }
      return null;
    },
    findMany: async () => [
      {
        id: 'rx-1',
        createdAt: new Date('2026-12-22T10:00:00Z'),
        medications: [
          { name: 'Paracetamol', interactionOverrideNote: null },
          { name: 'Ibuprofen', interactionOverrideNote: 'Monitor GI symptoms' },
        ],
      },
    ],
    update: async ({ where, data }) => ({ id: where.id, ...data, medications: [], precautions: [], dietRecommendations: [] }),
    $transaction: null,
  },
  $transaction: async (fn) =>
    fn({
      prescription: {
        update: async ({ where, data }) => {
          if (data.isArchived) archivedIds.push(where.id);
          return { id: where.id, ...data };
        },
        create: async ({ data }) => {
          createdRevisions.push(data);
          return { id: 'rx-2', ...data };
        },
      },
    }),
};

const mockDocSvc = {
  buildDocumentModel: async (id) => ({
    prescription: {
      id,
      rxId: id === 'rx-2' ? 'RX-2026-1222-001-V2' : 'RX-2026-1222-001',
      version: id === 'rx-2' ? 2 : 1,
      diagnosis: 'Acute Pharyngitis',
      createdAt: new Date('2026-12-22T10:00:00Z'),
      signedAt: new Date('2026-12-22T10:05:00Z'),
      precautions: ['Drink warm fluids'],
      dietRecommendations: ['Soft diet'],
    },
    facility: { name: 'General Hospital', license: 'DHA-FAC-123' },
    doctor: { name: 'Dr. Joe', specialty: 'Dermatology', license: 'DHA-DOC-456', medicalDegree: 'MBBS' },
    patient: { patient: 'Nitin Sisgain', name: 'Nitin Sisgain', email: 'patient@test.com', age: 31, gender: 'Male', emiratesId: '784-1995-1234567-1' },
    medications: [{ name: 'Paracetamol', strength: '500mg', dosage: '1 tablet', frequency: 'TDS', timing: 'After food', duration: '5 days', totalQuantity: 15, isControlled: false }],
  }),
};

const mockNotifSvc = {
  sendPrescriptionEmail: async (payload) => {
    emailCalls.push(payload);
    return { success: true };
  },
  sendPrescriptionInAppNotification: async () => ({ success: true }),
};

const mockS3Svc = {
  uploadPdf: async (rxId) => `prescriptions/${rxId}.pdf`,
};

require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: mockPrisma };
require.cache[docSvcPath] = { id: docSvcPath, filename: docSvcPath, loaded: true, exports: mockDocSvc };
require.cache[notifSvcPath] = { id: notifSvcPath, filename: notifSvcPath, loaded: true, exports: mockNotifSvc };
require.cache[s3SvcPath] = { id: s3SvcPath, filename: s3SvcPath, loaded: true, exports: mockS3Svc };

const medicationService = require('../src/service/medication.service');
const prescriptionService = require('../src/service/prescription.service');
const adherenceService = require('../src/service/adherence.service');

test('generates valid QR matrix for prescription verification', () => {
  const matrix = generateQrMatrix('RX:RX-2026-1222-001|V:1|LIC:DHA-DOC-456');
  assert.ok(Array.isArray(matrix) && matrix.length >= 21);
  assert.equal(matrix.length, matrix[0].length);
});

test('generates Prescription PDF with QR code and Medical Certificate PDF', async () => {
  const model = await mockDocSvc.buildDocumentModel('rx-1');
  const rxPdf = await prescriptionPdfService.generate(model);
  assert.ok(Buffer.isBuffer(rxPdf));
  assert.equal(rxPdf.subarray(0, 5).toString('utf8'), '%PDF-');

  const certPdf = await prescriptionPdfService.generateMedicalCertificate(model, {
    issued: true,
    restDays: 2,
    fitToResumeDate: '2026-12-25',
    notes: 'Rest advised',
  });
  assert.ok(Buffer.isBuffer(certPdf));
  assert.equal(certPdf.subarray(0, 5).toString('utf8'), '%PDF-');
});

test('checkSafety detects CRITICAL allergy, CRITICAL drug interaction, and MAJOR interaction', async () => {
  const allergyRes = await medicationService.checkSafety({
    medications: [{ name: 'Amoxicillin' }],
    allergies: ['Penicillin'],
  });
  assert.equal(allergyRes.hasCritical, true);
  assert.ok(allergyRes.warnings.some((w) => w.level === 'CRITICAL' && w.type === 'DRUG_ALLERGY'));

  const interactionRes = await medicationService.checkSafety({
    medications: [{ name: 'Ibuprofen' }, { name: 'Warfarin' }],
  });
  assert.equal(interactionRes.hasCritical, true);
  assert.ok(interactionRes.warnings.some((w) => w.level === 'CRITICAL' && w.type === 'DRUG_INTERACTION'));

  const majorRes = await medicationService.checkSafety({
    medications: [{ name: 'Atorvastatin' }],
    currentMedications: ['Azithromycin'],
  });
  assert.equal(majorRes.hasMajor, true);
  assert.ok(majorRes.warnings.some((w) => w.level === 'MAJOR'));
});

test('revise archives v1 and issues v2 prescription', async () => {
  archivedIds = [];
  createdRevisions = [];

  await prescriptionService.revise(
    'rx-1',
    {
      revisionReason: 'Adjusted dosage for renal function',
      medications: [{ name: 'Paracetamol', strength: '500mg', dosage: '1 tablet', frequency: 'BD', duration: '5 days' }],
    },
    'doc-1'
  );

  assert.deepEqual(archivedIds, ['rx-1']);
  assert.equal(createdRevisions.length, 1);
  assert.equal(createdRevisions[0].version, 2);
  assert.equal(createdRevisions[0].parentPrescriptionId, 'rx-1');
  assert.equal(createdRevisions[0].revisionReason, 'Adjusted dosage for renal function');
});

test('emailToPharmacy sends prescription PDF to chosen pharmacy email', async () => {
  emailCalls = [];
  const res = await prescriptionService.emailToPharmacy('rx-1', {
    recipientEmail: 'orders@dubaipharmacy.ae',
    pharmacyName: 'Dubai Care Pharmacy',
  });

  assert.equal(res.sent, true);
  assert.equal(emailCalls.length, 1);
  assert.equal(emailCalls[0].to, 'orders@dubaipharmacy.ae');
  assert.ok(Buffer.isBuffer(emailCalls[0].pdfBuffer));
});

test('getDoctorAnalytics aggregates total, average meds, and override counts', async () => {
  const stats = await prescriptionService.getDoctorAnalytics('doc-1');
  assert.equal(stats.totalPrescriptions, 1);
  assert.equal(stats.avgMedicationsPerPrescription, 2);
  assert.equal(stats.overrideWarningsCount, 1);
  assert.equal(stats.mostPrescribedMedications.length, 2);
});

test('DHA Telehealth Hard Block rejects controlled substances in checkSafety and create', async () => {
  const safety = await medicationService.checkSafety({
    medications: [{ name: 'Alprazolam', isControlled: true }],
  });
  assert.equal(safety.hasCritical, true);
  assert.ok(
    safety.warnings.some((w) => w.level === 'CRITICAL' && w.type === 'CONTROLLED_SUBSTANCE_PROHIBITED')
  );

  await assert.rejects(
    () =>
      prescriptionService.create({
        patientId: 'pat-1',
        doctorId: 'doc-1',
        medications: [
          {
            name: 'Alprazolam',
            strength: '0.5mg',
            dosage: '1',
            frequency: 'once-daily',
            duration: '5-days',
            isControlled: true,
          },
        ],
      }),
    /Controlled substances cannot be prescribed via teleconsultation/i
  );
});

test('logAuditEvent safely records prescription actions without throwing', async () => {
  const res = await prescriptionService.logAuditEvent({
    prescriptionId: 'rx-1',
    rxId: 'RX-2026-1222-001',
    actorId: 'doc-1',
    actorRole: 'DOCTOR',
    action: 'SIGN',
  });
  assert.equal(res, null); // mocked prisma has no prescriptionAuditLog table; must degrade safely
  const logs = await prescriptionService.getAuditLogs('rx-1');
  assert.deepEqual(logs, []);
});

test('verifyByRxId returns sanitized authenticity data and masks patient name', async () => {
  const verified = await prescriptionService.verifyByRxId('RX-2026-1222-001');
  assert.equal(verified.valid, true);
  assert.equal(verified.status, 'ACTIVE');
  assert.equal(verified.rxId, 'RX-2026-1222-001');
  assert.ok(!verified.patient.maskedName.includes('Patient')); // masked
  assert.ok(Array.isArray(verified.medications));

  const missing = await prescriptionService.verifyByRxId('RX-DOES-NOT-EXIST');
  assert.equal(missing.valid, false);
  assert.equal(missing.status, 'NOT_FOUND');
});

test('adherenceService derives reminder schedules from frequency, timing, and duration', () => {
  const bd = adherenceService.deriveSchedule('twice-daily', 'After Food', '5-days');
  assert.deepEqual(bd.reminderTimes, ['09:00', '21:00']);
  assert.equal(bd.days, 5);
  assert.equal(bd.totalExpectedDoses, 10);

  const bedtime = adherenceService.deriveSchedule('once-daily', 'Bedtime', '7-days');
  assert.deepEqual(bedtime.reminderTimes, ['21:00']);
  assert.equal(bedtime.totalExpectedDoses, 7);

  const prn = adherenceService.deriveSchedule('as-needed', 'Anytime', '30-days');
  assert.deepEqual(prn.reminderTimes, []);
});

test('importMedications persists UAE regulatory codes (EDE/DDC/DDSC/ROA) and restrictionReason', async () => {
  const prisma = require('../src/prisma/prisma');
  let capturedUpsert = null;
  const origUpsert = prisma.medication.upsert;
  prisma.medication.upsert = async (args) => {
    capturedUpsert = args;
    return { id: 'med-uae-1', ...args.create };
  };

  try {
    const res = await medicationService.importMedications(
      [
        {
          genericName: 'Paracetamol',
          drugClass: 'Analgesic / Antipyretic',
          formsAndStrengths: [{ form: 'Tablet', strengths: ['500mg'] }],
          edeReference: 'EDE-PAR-01',
          ddcCode: 'DDC-10001',
          ddscCode: 'DDSC-50001',
          routeOfAdministration: 'Oral',
          restrictionReason: null,
        },
      ],
      'UAE-REG-v1'
    );

    assert.equal(res.imported, 1);
    assert.equal(capturedUpsert.create.edeReference, 'EDE-PAR-01');
    assert.equal(capturedUpsert.create.ddcCode, 'DDC-10001');
    assert.equal(capturedUpsert.create.ddscCode, 'DDSC-50001');
    assert.equal(capturedUpsert.create.routeOfAdministration, 'Oral');
    assert.equal(capturedUpsert.update.ddcCode, 'DDC-10001');
  } finally {
    prisma.medication.upsert = origUpsert;
  }
});

test('prescriptionPdfService generates bilingual EN/AR PDF with medication route', async () => {
  const buf = await prescriptionPdfService.generate({
    facility: { name: 'DoctrNow Medical Center', address: 'Dubai, UAE', phone: '+97141234567', email: 'info@doctrnow.ae', license: 'DHA-F-001' },
    prescription: {
      rxId: 'RX-2026-1223-999',
      diagnosis: 'Acute Pharyngitis',
      consultationDate: '2026-12-23',
      consultationTime: '2026-12-23T12:00:00Z',
      medications: [
        { name: 'Paracetamol', strength: '500mg', route: 'Oral', dosage: '1', frequency: 'twice-daily', timing: 'After Food', duration: '5-days', totalQuantity: 10 },
      ],
      precautions: ['Stay hydrated'],
      dietRecommendations: ['Warm liquids'],
      sentAt: '2026-12-23T12:05:00Z',
    },
    patient: { patient: 'Test Patient', mrn: 'MRN-1', age: 30, gender: 'Male', emiratesId: '784-1996-1234567-1', bloodGroup: 'O+', allergies: [] },
    doctor: { name: 'Dr. Joe Martin', specialty: 'General Physician', license: 'DHA-D-101' },
    vitals: { bp: '120/80', pulse: '72' },
    notes: 'Follow up if fever persists.',
  });

  assert.ok(Buffer.isBuffer(buf));
  assert.ok(buf.slice(0, 5).toString() === '%PDF-');
  assert.ok(buf.length > 5000);
});
