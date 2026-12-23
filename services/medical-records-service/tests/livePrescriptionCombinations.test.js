require('dotenv').config();
process.env.PRESCRIPTION_EMAIL_ENABLED = 'false';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const prisma = require('../src/prisma/prisma');
const medicationService = require('../src/service/medication.service');
const prescriptionService = require('../src/service/prescription.service');
const prescriptionPdfService = require('../src/service/prescription-pdf.service');
const {
  createPrescriptionSchema,
  revisePrescriptionSchema,
} = require('../src/validations/prescription.validation');

// Live IDs from the screenshot's Patient (Nitin sisgain) & Doctor (Dr. Joe Martin)
const LIVE_PATIENT_ID = '6ec4ae1c-bdba-461f-a511-f828c43cd84d';
const LIVE_DOCTOR_ID = '74f0f7b9-a829-4fe4-bb8a-b9f9acb7020b';

const createdIdsToCleanup = [];
let keptLivePrescriptionId = null;

after(async () => {
  if (createdIdsToCleanup.length > 0) {
    await prisma.prescription.deleteMany({
      where: { id: { in: createdIdsToCleanup } },
    });
  }
  await prisma.$disconnect();
});

test('1. Live DB Medication Search covers all Drug Class, Form, Generic/Brand & Favorite filters', async () => {
  const drugClasses = [
    'Analgesic',
    'NSAID',
    'Antibiotic',
    'Antihistamine',
    'Proton Pump Inhibitor',
    'Antidiabetic',
    'ACE Inhibitor',
    'Calcium Channel Blocker',
    'Beta Blocker',
    'Statin',
    'Bronchodilator',
  ];

  for (const dc of drugClasses) {
    const res = await medicationService.search({
      drugClass: dc,
      doctorId: LIVE_DOCTOR_ID,
    });
    assert.ok(res.length > 0, `Expected medications for drugClass=${dc}, got 0`);
  }

  // Test the exact case from the screenshot: drugClass='Analgesic' + q='p'
  const analgesicP = await medicationService.search({
    q: 'p',
    drugClass: 'Analgesic',
    form: 'Tablet',
    doctorId: LIVE_DOCTOR_ID,
  });
  assert.ok(
    analgesicP.some((m) => m.genericName === 'Paracetamol'),
    'Expected Paracetamol when searching q="p" with drugClass="Analgesic" & form="Tablet"'
  );

  // Test all Form filters
  for (const form of ['Tablet', 'Capsule', 'Syrup', 'Inhaler']) {
    const res = await medicationService.search({ form, doctorId: LIVE_DOCTOR_ID });
    assert.ok(res.length > 0, `Expected medications for form=${form}`);
  }

  // Test Generic vs Brand search
  const genericHit = await medicationService.search({
    q: 'Paracetamol',
    brandOrGeneric: 'GENERIC',
    doctorId: LIVE_DOCTOR_ID,
  });
  assert.ok(genericHit.some((m) => m.genericName === 'Paracetamol'));

  const brandHit = await medicationService.search({
    q: 'Panadol',
    brandOrGeneric: 'BRAND',
    doctorId: LIVE_DOCTOR_ID,
  });
  assert.ok(brandHit.some((m) => m.genericName === 'Paracetamol'));

  // Test Favorites toggle roundtrip
  const paracetamol = genericHit[0];
  const toggledOn = await medicationService.toggleFavorite(LIVE_DOCTOR_ID, paracetamol.id);
  const favs = await medicationService.getFavorites(LIVE_DOCTOR_ID);
  assert.equal(
    favs.some((f) => f.id === paracetamol.id),
    toggledOn.isFavorite
  );
  // Restore original favorite state
  await medicationService.toggleFavorite(LIVE_DOCTOR_ID, paracetamol.id);
});

test('2. Every Dosage, Frequency, Duration, Timing, Form & Follow-Up dropdown combination validates & persists', async () => {
  const dosages = ['0.5', '1', '2', '5ml', '10ml', '2 puffs'];
  const frequencies = ['once-daily', 'twice-daily', 'three-times', 'four-times', 'as-needed'];
  const durations = ['3-days', '5-days', '7-days', '10-days', '14-days', '30-days', '90-days'];
  const timings = ['Before Food', 'After Food', 'With Food', 'Empty Stomach', 'Bedtime', 'Anytime'];
  const forms = ['Tablet', 'Capsule', 'Syrup', 'Suspension', 'Inhaler', 'Injection', 'Cream', 'Ointment', 'Drops', 'Sachet'];
  const followUps = [undefined, 3, 5, 7, 14, 30, 90];

  const maxLen = Math.max(
    dosages.length,
    frequencies.length,
    durations.length,
    timings.length,
    forms.length,
    followUps.length
  );

  // Build payloads covering every single option across all dropdowns
  for (let i = 0; i < maxLen; i++) {
    const dosage = dosages[i % dosages.length];
    const frequency = frequencies[i % frequencies.length];
    const duration = durations[i % durations.length];
    const timing = timings[i % timings.length];
    const type = forms[i % forms.length];
    const followUpDays = followUps[i % followUps.length];

    const payload = {
      patientId: LIVE_PATIENT_ID,
      doctorId: LIVE_DOCTOR_ID,
      diagnosis: `Combo Test #${i + 1}`,
      icd10Code: 'J06.9',
      secondaryDiagnoses: ['Allergic Rhinitis'],
      clinicalNotes: `Automated matrix combination ${i + 1}`,
      ...(followUpDays !== undefined ? { followUpDays } : {}),
      recommendedTests: ['CBC', 'HbA1c'],
      medications: [
        {
          name: 'Paracetamol',
          strength: '500mg',
          type,
          dosage,
          frequency,
          duration,
          timing,
          totalQuantity: i + 1,
          sortOrder: 0,
          instructions: 'Take with plenty of water',
          isControlled: false,
        },
      ],
      precautions: ['Stay well hydrated'],
      dietRecommendations: ['Light, soft meals'],
    };

    const { error } = createPrescriptionSchema.validate(payload);
    assert.equal(error, undefined, `Validation failed for combo #${i + 1}: ${error?.message}`);

    const created = await prescriptionService.create(payload);
    createdIdsToCleanup.push(created.id);
    assert.equal(created.medications[0].dosage, dosage);
    assert.equal(created.medications[0].frequency, frequency);
    assert.equal(created.medications[0].duration, duration);
    assert.equal(created.medications[0].timing, timing);
    assert.equal(created.medications[0].type, type);
  }
});

test('3. Create & Sign a realistic Live Prescription for Nitin sisgain (Asthma J45.3 + Multi-Med + Labs + Med Cert + QR PDF)', async () => {
  // Fetch real DB medications for Asthma + Fever
  const [salbutamol] = await medicationService.search({ q: 'Salbutamol', doctorId: LIVE_DOCTOR_ID });
  const [paracetamol] = await medicationService.search({ q: 'Paracetamol', doctorId: LIVE_DOCTOR_ID });
  assert.ok(salbutamol, 'Salbutamol must exist in seeded DB');
  assert.ok(paracetamol, 'Paracetamol must exist in seeded DB');

  const payload = {
    patientId: LIVE_PATIENT_ID,
    doctorId: LIVE_DOCTOR_ID,
    diagnosis: 'Asthma (Mild Persistent)',
    icd10Code: 'J45.3',
    secondaryDiagnoses: ['Allergic Rhinitis'],
    clinicalNotes: 'Mild expiratory wheeze; advised inhaler technique and trigger avoidance.',
    followUpDays: 14,
    recommendedTests: ['CBC', 'IgE Level'],
    medicalCertificate: {
      issued: true,
      restDays: 2,
      fitToResumeDate: '2026-12-24',
      notes: 'Advised rest and avoidance of dust/cold air exposure.',
    },
    medications: [
      {
        medicationId: salbutamol.id,
        name: salbutamol.genericName,
        strength: '100mcg/puff',
        type: 'Inhaler',
        dosage: '2 puffs',
        frequency: 'as-needed',
        duration: '30-days',
        timing: 'Anytime',
        totalQuantity: 1,
        sortOrder: 0,
        instructions: 'Rinse mouth after use',
        isControlled: false,
      },
      {
        medicationId: paracetamol.id,
        name: paracetamol.genericName,
        strength: '500mg',
        type: 'Tablet',
        dosage: '1',
        frequency: 'twice-daily',
        duration: '5-days',
        timing: 'After Food',
        totalQuantity: 10,
        sortOrder: 1,
        instructions: 'Take with plenty of water',
        isControlled: false,
      },
    ],
    precautions: ['Avoid cold drinks and dust exposure', 'Carry rescue inhaler at all times'],
    dietRecommendations: ['Warm fluids', 'Light, soft meals'],
  };

  const { error } = createPrescriptionSchema.validate(payload);
  assert.equal(error, undefined);

  const created = await prescriptionService.create(payload);
  keptLivePrescriptionId = created.id;
  assert.equal(created.diagnosis, 'Asthma (Mild Persistent)');
  assert.equal(created.icd10Code, 'J45.3');
  assert.equal(created.medications.length, 2);

  // Sign the live prescription so it is finalized and viewable in Doctor & Patient portals
  const signed = await prescriptionService.sign(created.id, LIVE_DOCTOR_ID);
  assert.equal(signed.lifecycle, 'SIGNED');

  // Verify PDF generation with QR code & Medical Certificate PDF both succeed
  const docModel = {
    prescription: signed,
    patient: { name: 'Nitin sisgain', mrn: 'MRN-LIVE', age: '31', gender: 'MALE', bloodGroup: 'A+' },
    doctor: { name: 'Dr. Joe Martin', specialty: 'Dermatology', license: 'DHA-98765' },
    facility: { name: 'DoctrNow Clinic' },
  };
  const rxPdf = await prescriptionPdfService.generate(docModel);
  assert.ok(Buffer.isBuffer(rxPdf) && rxPdf.slice(0, 4).toString() === '%PDF');

  const medCertPdf = await prescriptionPdfService.generateMedicalCertificate(
    docModel,
    signed.medicalCertificate
  );
  assert.ok(Buffer.isBuffer(medCertPdf) && medCertPdf.slice(0, 4).toString() === '%PDF');
});

test('4. Live Revision (v1 -> v2) archives v1 and links parentPrescriptionId', async () => {
  assert.ok(keptLivePrescriptionId, 'Live prescription from test 3 must exist');

  const revisePayload = {
    revisionReason: 'Adjusted paracetamol duration to 3 days per patient feedback',
    diagnosis: 'Asthma (Mild Persistent)',
    icd10Code: 'J45.3',
    followUpDays: 7,
    medications: [
      {
        name: 'Paracetamol',
        strength: '500mg',
        type: 'Tablet',
        dosage: '1',
        frequency: 'twice-daily',
        duration: '3-days',
        timing: 'After Food',
        totalQuantity: 6,
        sortOrder: 0,
        isControlled: false,
      },
    ],
    precautions: ['Carry rescue inhaler at all times'],
    dietRecommendations: ['Warm fluids'],
  };

  const { error } = revisePrescriptionSchema.validate(revisePayload);
  assert.equal(error, undefined);

  const v2 = await prescriptionService.revise(keptLivePrescriptionId, revisePayload, LIVE_DOCTOR_ID);
  assert.equal(v2.version, 2);
  assert.equal(v2.parentPrescriptionId, keptLivePrescriptionId);

  const v1Archived = await prisma.prescription.findUnique({ where: { id: keptLivePrescriptionId } });
  assert.equal(v1Archived.isArchived, true);

  // Clean up test-created v1 and v2 so DB stays tidy
  createdIdsToCleanup.push(v2.id, keptLivePrescriptionId);
});
