'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const axiosPath = require.resolve('axios');
const prismaPath = path.resolve(__dirname, '../src/config/prismaClient.js');
const stripePath = path.resolve(__dirname, '../src/config/stripeClient.js');
const insuranceSvcPath = path.resolve(__dirname, '../src/services/insuranceVerification.service.js');
const controllerPath = path.resolve(__dirname, '../src/controllers/checkout.controller.js');

let stripeCalls = [];
let txCreates = [];

const mockAxios = {
  get: async () => ({ data: {} }),
  post: async () => ({ data: {} }),
};

const mockPrisma = {
  insuranceVerification: { findUnique: async () => null },
  transaction: {
    updateMany: async () => ({ count: 0 }),
    create: async (args) => {
      txCreates.push(args.data);
      return args.data;
    },
  },
};

const mockStripe = {
  paymentIntents: {
    create: async (params, opts) => {
      stripeCalls.push({ params, opts });
      return { id: 'pi_test_999', client_secret: 'pi_test_999_secret_abc' };
    },
  },
};

const mockInsuranceSvc = {
  resolvePatientProfileId: async ({ userId }) => `profile-${userId}`,
};

require.cache[axiosPath] = { id: axiosPath, filename: axiosPath, loaded: true, exports: mockAxios };
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: mockPrisma };
require.cache[stripePath] = { id: stripePath, filename: stripePath, loaded: true, exports: mockStripe };
require.cache[insuranceSvcPath] = { id: insuranceSvcPath, filename: insuranceSvcPath, loaded: true, exports: mockInsuranceSvc };

process.env.SUPER_ADMIN_SERVICE_URL = 'http://super-admin:5001';
process.env.PROFILE_SERVICE_URL = 'http://profile:5000';
process.env.APPOINTMENT_SERVICE_URL = 'http://appointment:3003';
process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_123';

const { createPaymentIntent } = require(controllerPath);

function makeRes() {
  const out = { statusCode: 200, body: null };
  return {
    status(code) {
      out.statusCode = code;
      return this;
    },
    json(payload) {
      out.body = payload;
      return out;
    },
    out,
  };
}

test('creates PaymentIntent for Insurance Co-Pay via verificationId', async () => {
  stripeCalls = [];
  txCreates = [];

  mockPrisma.insuranceVerification.findUnique = async () => ({
    id: 'ver-1',
    appointmentId: 'appt-ins-1',
    patientId: 'profile-user-1',
    patientName: 'Nitin',
    hospitalId: 'hosp-1',
    hospitalName: 'General Hospital',
    doctorId: 'doc-1',
    doctorName: 'Dr. Joe',
    doctorSpecialty: 'Dermatology',
    slotId: 'slot-1',
    consultationType: 'VIDEO',
    status: 'COVERED_NO_AUTH_REQUIRED',
    patientShareAmount: 100,
    coveredAmount: 400,
    authorizationRefId: null,
  });

  mockAxios.get = async (url) => {
    if (url.includes('/hospital/hosp-1/commission-rate')) {
      return { data: { data: { platformCommission: 10 } } };
    }
    if (url.includes('/hospital/hosp-1')) {
      return { data: { data: { stripeChargesEnabled: true, stripeAccountId: 'acct_hosp_1', officialName: 'General Hospital' } } };
    }
    return { data: {} };
  };

  const req = {
    headers: { 'x-user-id': 'user-1', 'x-user-role': 'PATIENT' },
    body: { verificationId: 'ver-1' },
  };
  const res = makeRes();

  await createPaymentIntent(req, res);

  assert.equal(res.out.statusCode, 201);
  assert.equal(res.out.body.success, true);
  assert.equal(res.out.body.data.clientSecret, 'pi_test_999_secret_abc');
  assert.equal(res.out.body.data.stripeAccountId, 'acct_hosp_1');
  assert.equal(res.out.body.data.amount, 100);
  assert.equal(res.out.body.data.paymentMode, 'INSURANCE');
  assert.equal(res.out.body.data.verificationId, 'ver-1');

  assert.equal(stripeCalls.length, 1);
  assert.equal(stripeCalls[0].params.amount, 10000); // 100 AED in fils
  assert.equal(stripeCalls[0].params.application_fee_amount, 1000); // 10%
  assert.equal(stripeCalls[0].opts.stripeAccount, 'acct_hosp_1');

  assert.equal(txCreates.length, 1);
  assert.equal(txCreates[0].paymentFlow, 'PAYMENT_INTENT');
  assert.equal(txCreates[0].insuranceVerificationId, 'ver-1');
  assert.equal(txCreates[0].grossAmount, 100);
});

test('creates PaymentIntent for Pay Later via appointmentId', async () => {
  stripeCalls = [];
  txCreates = [];

  mockAxios.get = async (url) => {
    if (url.includes('/api/appointments/appt-later-1')) {
      return {
        data: {
          data: {
            id: 'appt-later-1',
            patientId: 'profile-user-1',
            hospitalId: 'hosp-1',
            doctorId: 'doc-1',
            slotId: 'slot-2',
            consultationType: 'VIDEO',
            status: 'PENDING',
            paymentStatus: 'PENDING',
            policySnapshot: { paymentMode: 'PAY_LATER' },
          },
        },
      };
    }
    if (url.includes('/api/doctors/doc-1')) {
      return { data: { data: { fullName: 'Dr. Joe', videoConsultationFee: 500, primarySpecialization: 'Dermatology' } } };
    }
    if (url.includes('/hospital/hosp-1/commission-rate')) {
      return { data: { data: { platformCommission: 20 } } };
    }
    if (url.includes('/hospital/hosp-1')) {
      return { data: { data: { stripeChargesEnabled: true, stripeAccountId: 'acct_hosp_1', officialName: 'General Hospital' } } };
    }
    return { data: {} };
  };

  const req = {
    headers: { 'x-user-id': 'user-1', 'x-user-role': 'PATIENT' },
    body: { appointmentId: 'appt-later-1' },
  };
  const res = makeRes();

  await createPaymentIntent(req, res);

  assert.equal(res.out.statusCode, 201);
  assert.equal(res.out.body.data.amount, 500);
  assert.equal(res.out.body.data.paymentMode, 'PAY_LATER');
  assert.equal(res.out.body.data.appointmentId, 'appt-later-1');

  assert.equal(stripeCalls[0].params.amount, 50000);
  assert.equal(stripeCalls[0].params.application_fee_amount, 10000);
  assert.equal(txCreates[0].paymentFlow, 'PAYMENT_INTENT');
  assert.equal(txCreates[0].policySnapshot.paymentMode, 'PAY_LATER');
});
