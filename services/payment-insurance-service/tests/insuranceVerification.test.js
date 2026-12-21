'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const prisma = require('../src/config/prismaClient');
const insuranceVerificationService = require('../src/services/insuranceVerification.service');
const externalApiAdapter = require('../src/services/insuranceAdapters/externalApi.adapter');

describe('Insurance Verification Service (Phase 1 & API Adapter)', () => {
  const originalEnv = { ...process.env };
  const originalTx = prisma.$transaction;
  const originalFindUnique = prisma.insuranceVerification.findUnique;
  let axiosGetStub;
  let axiosPostStub;
  let axiosPatchStub;

  beforeEach(() => {
    process.env.APPOINTMENT_SERVICE_URL = 'http://appointment.local';
    process.env.PROFILE_SERVICE_URL = 'http://profile.local';
    process.env.SUPER_ADMIN_SERVICE_URL = 'http://superadmin.local';
    process.env.NOTIFICATION_SERVICE_URL = 'http://notification.local';
    process.env.INTERNAL_SERVICE_SECRET = 'test_secret';

    axiosGetStub = null;
    axiosPostStub = null;
    axiosPatchStub = null;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    prisma.$transaction = originalTx;
    prisma.insuranceVerification.findUnique = originalFindUnique;
    if (axiosGetStub) axiosGetStub.mock.restore();
    if (axiosPostStub) axiosPostStub.mock.restore();
    if (axiosPatchStub) axiosPatchStub.mock.restore();
  });

  const { mock } = require('node:test');

  it('rejects initiateVerification without patient consent', async () => {
    await assert.rejects(
      () =>
        insuranceVerificationService.initiateVerification({
          patientId: 'p1',
          emiratesId: '784-1990-1234567-1',
          hospitalId: 'h1',
          doctorId: 'd1',
          slotId: 's1',
          consultationType: 'VIDEO',
          insurerName: 'Daman',
          memberCardId: 'CARD-1',
          patientConsentGiven: false,
        }),
      (err) => err.statusCode === 400 && /consent/i.test(err.message)
    );
  });

  it('rejects initiateVerification without emiratesId or alternateIdReason', async () => {
    await assert.rejects(
      () =>
        insuranceVerificationService.initiateVerification({
          patientId: 'p1',
          hospitalId: 'h1',
          doctorId: 'd1',
          slotId: 's1',
          consultationType: 'VIDEO',
          insurerName: 'Daman',
          memberCardId: 'CARD-1',
          patientConsentGiven: true,
        }),
      (err) => err.statusCode === 400 && /emiratesId/i.test(err.message)
    );
  });

  it('unwraps downstream 400 message when slot lock fails', async () => {
    axiosGetStub = mock.method(axios, 'get', async (url) => {
      if (url.includes('/patients/me')) return { data: { data: { id: 'profile-1', firstName: 'A', lastName: 'B' } } };
      if (url.includes('/doctors/')) return { data: { data: { fullName: 'Dr. Test', primarySpecialization: 'GP' } } };
      return { data: { data: { officialName: 'City Hospital' } } };
    });

    axiosPostStub = mock.method(axios, 'post', async (url) => {
      if (url.includes('/lock')) {
        const err = new Error('Request failed with status code 400');
        err.response = { status: 400, data: { message: 'Slot is not available for locking' } };
        throw err;
      }
      return { data: {} };
    });

    await assert.rejects(
      () =>
        insuranceVerificationService.initiateVerification(
          {
            patientId: 'auth-1',
            emiratesId: '784-1990-1234567-1',
            hospitalId: 'h1',
            doctorId: 'd1',
            slotId: 's1',
            consultationType: 'VIDEO',
            insurerName: 'Daman',
            memberCardId: 'CARD-1',
            patientConsentGiven: true,
          },
          { userId: 'auth-1', userRole: 'PATIENT' }
        ),
      (err) => err.statusCode === 400 && err.message === 'Slot is not available for locking'
    );
  });

  it('initiates verification, creates PENDING appointment, blocks slot, and writes audit logs', async () => {
    const postCalls = [];
    const patchCalls = [];
    let auditLogsCreated = [];

    axiosGetStub = mock.method(axios, 'get', async (url) => {
      if (url.includes('/patients/me')) return { data: { data: { id: 'profile-1', firstName: 'Ahmed', lastName: 'Ali' } } };
      if (url.includes('/doctors/')) return { data: { data: { fullName: 'Dr. Sarah', primarySpecialization: 'GP' } } };
      return { data: { data: { officialName: 'City Hospital' } } };
    });

    axiosPostStub = mock.method(axios, 'post', async (url, body) => {
      postCalls.push({ url, body });
      if (url.includes('/api/appointments')) {
        return { data: { data: { id: 'appt-123' } } };
      }
      return { data: { success: true } };
    });

    axiosPatchStub = mock.method(axios, 'patch', async (url, body) => {
      patchCalls.push({ url, body });
      return { data: { success: true } };
    });

    prisma.$transaction = async (fn) => {
      return fn({
        insuranceVerification: {
          create: async ({ data }) => ({ id: 'ver-123', ...data }),
        },
        insuranceVerificationAuditLog: {
          createMany: async ({ data }) => {
            auditLogsCreated = data;
          },
        },
      });
    };

    const result = await insuranceVerificationService.initiateVerification(
      {
        patientId: 'auth-1',
        emiratesId: '784-1990-1234567-1',
        hospitalId: 'h1',
        doctorId: 'd1',
        slotId: 's1',
        consultationType: 'VIDEO',
        insurerName: 'Daman',
        memberCardId: 'CARD-1',
        patientConsentGiven: true,
      },
      { userId: 'auth-1', userRole: 'PATIENT' }
    );

    assert.equal(result.verification.id, 'ver-123');
    assert.equal(result.verification.patientId, 'profile-1');
    assert.equal(result.verification.status, 'VERIFICATION_PENDING');
    assert.ok(result.verification.slaDueAt instanceof Date);
    assert.equal(auditLogsCreated.length, 2);
    assert.equal(auditLogsCreated[0].newStatus, 'INSURANCE_DETAILS_RECEIVED');
    assert.equal(auditLogsCreated[1].newStatus, 'VERIFICATION_PENDING');
    assert.ok(
      postCalls.some(
        (c) =>
          c.url.includes('/api/appointments') &&
          c.body.patientId === 'profile-1' &&
          c.body.policySnapshot?.paymentMode === 'INSURANCE'
      )
    );
  });

  it('marks OUT_OF_NETWORK_NOT_COVERED if telehealth fails even when member is active, and releases slot', async () => {
    const patchCalls = [];
    const postCalls = [];

    prisma.insuranceVerification.findUnique = async () => ({
      id: 'ver-1',
      appointmentId: 'appt-1',
      patientId: 'profile-1',
      status: 'VERIFICATION_PENDING',
      verificationSource: 'MANUAL_CONFIRMATION',
    });

    prisma.$transaction = async (fn) =>
      fn({
        insuranceVerification: {
          update: async ({ data }) => ({
            id: 'ver-1',
            appointmentId: 'appt-1',
            patientId: 'profile-1',
            currency: 'aed',
            ...data,
          }),
        },
        insuranceVerificationAuditLog: { create: async () => ({}), createMany: async () => ({ count: 2 }) },
      });

    axiosPatchStub = mock.method(axios, 'patch', async (url, body) => {
      patchCalls.push({ url, body });
      return { data: { success: true } };
    });
    axiosPostStub = mock.method(axios, 'post', async (url, body) => {
      postCalls.push({ url, body });
      return { data: { success: true } };
    });

    const res = await insuranceVerificationService.applyVerificationResult(
      'ver-1',
      {
        eligibilityResult: 'PASSED',
        networkResult: 'PASSED',
        telehealthCoverageResult: 'FAILED',
        denialReason: 'Plan covers in-person only, not telehealth.',
      },
      { userId: 'hosp-admin-1', role: 'HOSPITAL_ADMIN' }
    );

    assert.equal(res.verification.status, 'OUT_OF_NETWORK_NOT_COVERED');
    assert.ok(patchCalls.some((c) => c.url.includes('/payment-outcome') && c.body.outcome === 'FAILED'));
    assert.ok(postCalls.some((c) => c.url.includes('/api/notifications') && Array.isArray(c.body.userIds)));
  });

  it('auto-confirms appointment when APPROVED with 0 AED patient share', async () => {
    const patchCalls = [];

    prisma.insuranceVerification.findUnique = async () => ({
      id: 'ver-2',
      appointmentId: 'appt-2',
      patientId: 'profile-1',
      status: 'VERIFICATION_PENDING',
      verificationSource: 'MANUAL_CONFIRMATION',
    });

    prisma.$transaction = async (fn) =>
      fn({
        insuranceVerification: {
          update: async ({ data }) => ({
            id: 'ver-2',
            appointmentId: 'appt-2',
            patientId: 'profile-1',
            currency: 'aed',
            ...data,
          }),
        },
        insuranceVerificationAuditLog: { create: async () => ({}), createMany: async () => ({ count: 2 }) },
      });

    axiosPatchStub = mock.method(axios, 'patch', async (url, body) => {
      patchCalls.push({ url, body });
      return { data: { success: true } };
    });
    axiosPostStub = mock.method(axios, 'post', async () => ({ data: { success: true } }));

    const res = await externalApiAdapter.handleExternalVerificationCallback('ver-2', 'HIS', {
      memberEligible: true,
      inNetwork: true,
      telehealthCovered: true,
      preAuthRequired: true,
      preAuthStatus: 'APPROVED',
      patientShareAmount: 0,
      coveredAmount: 250,
      authNumber: 'AUTH-99',
    });

    assert.equal(res.verification.status, 'APPROVED');
    assert.equal(res.verification.verificationSource, 'PROVIDER_HIS');
    assert.equal(res.patientSummary.isConfirmedWithoutPayment, true);
    assert.ok(patchCalls.some((c) => c.url.includes('/payment-outcome') && c.body.outcome === 'PAID'));
  });

  it('accepts custom "Other" insurerName when hospital has no listed providers and routes to VERIFICATION_PENDING', async () => {
    let createdData = null;

    axiosGetStub = mock.method(axios, 'get', async (url) => {
      if (url.includes('/patients/me')) {
        return { data: { data: { id: 'profile-1', firstName: 'Nitin', lastName: 'Sisgain' } } };
      }
      if (url.includes('/doctors/')) {
        return { data: { data: { fullName: 'Dr. Joe', primarySpecialization: 'Dermatology' } } };
      }
      return { data: { data: { officialName: 'General Hospital' } } };
    });

    axiosPostStub = mock.method(axios, 'post', async (url, body) => {
      if (url.includes('/lock')) return { data: { success: true } };
      if (url.includes('/api/appointments')) return { data: { data: { id: 'appt-custom-1' } } };
      return { data: { success: true } };
    });

    prisma.$transaction = async (fn) =>
      fn({
        insuranceVerification: {
          create: async ({ data }) => {
            createdData = data;
            return { id: 'ver-custom-1', ...data };
          },
          update: async ({ data }) => ({ id: 'ver-custom-1', ...createdData, ...data }),
        },
        insuranceVerificationAuditLog: { create: async () => ({}), createMany: async () => ({ count: 2 }) },
      });

    const res = await insuranceVerificationService.initiateVerification({
      patientId: 'auth-1',
      emiratesId: '784-1990-1234567-1',
      hospitalId: 'h1',
      doctorId: 'd1',
      slotId: 's1',
      consultationType: 'VIDEO',
      insurerName: 'My Custom UAE Insurer',
      memberCardId: 'CARD-CUSTOM-1',
      patientConsentGiven: true,
    });

    assert.equal(res.verification.insurerName, 'My Custom UAE Insurer');
    assert.equal(res.verification.status, 'VERIFICATION_PENDING');
    assert.equal(res.verification.appointmentId, 'appt-custom-1');
    assert.equal(res.patientSummary.canProceedToPayment, false);
  });

  it('rejects initiateVerification when custom "Other" insurerName is missing/empty', async () => {
    await assert.rejects(
      () =>
        insuranceVerificationService.initiateVerification({
          patientId: 'auth-1',
          emiratesId: '784-1990-1234567-1',
          hospitalId: 'h1',
          doctorId: 'd1',
          slotId: 's1',
          consultationType: 'VIDEO',
          insurerName: '',
          memberCardId: 'CARD-CUSTOM-1',
          patientConsentGiven: true,
        }),
      (err) => err.statusCode === 400 && /insurerName/i.test(err.message)
    );
  });

  it('allows Hospital Admin to approve custom-insurer verification with patient co-pay', async () => {
    prisma.insuranceVerification.findUnique = async () => ({
      id: 'ver-custom-1',
      appointmentId: 'appt-custom-1',
      patientId: 'profile-1',
      insurerName: 'My Custom UAE Insurer',
      status: 'VERIFICATION_PENDING',
      verificationSource: 'MANUAL_CONFIRMATION',
    });

    prisma.$transaction = async (fn) =>
      fn({
        insuranceVerification: {
          update: async ({ data }) => ({
            id: 'ver-custom-1',
            appointmentId: 'appt-custom-1',
            patientId: 'profile-1',
            insurerName: 'My Custom UAE Insurer',
            currency: 'aed',
            ...data,
          }),
        },
        insuranceVerificationAuditLog: { create: async () => ({}), createMany: async () => ({ count: 2 }) },
      });

    axiosPatchStub = mock.method(axios, 'patch', async () => ({ data: { success: true } }));
    axiosPostStub = mock.method(axios, 'post', async () => ({ data: { success: true } }));

    const res = await insuranceVerificationService.applyVerificationResult(
      'ver-custom-1',
      {
        eligibilityResult: 'PASSED',
        networkResult: 'PASSED',
        telehealthCoverageResult: 'PASSED',
        preAuthRequired: false,
        patientShareAmount: 100,
        coveredAmount: 400,
      },
      { userId: 'hosp-admin-1', role: 'HOSPITAL_ADMIN' }
    );

    assert.equal(res.verification.status, 'COVERED_NO_AUTH_REQUIRED');
    assert.equal(res.patientSummary.canProceedToPayment, true);
    assert.equal(res.patientSummary.patientShareAmount, 100);
    assert.equal(res.patientSummary.coveredAmount, 400);
  });
});
