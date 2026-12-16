'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const axiosPath = require.resolve('axios');
const prismaPath = path.resolve(__dirname, '../src/config/prismaClient.js');
const stripePath = path.resolve(__dirname, '../src/config/stripeClient.js');
const refundEnginePath = path.resolve(__dirname, '../src/services/refundEngine.service.js');
const reconciliationPath = path.resolve(__dirname, '../src/services/reconciliation.service.js');

const mockAxios = {
  patch: async () => ({ data: { success: true } }),
};

const mockPrisma = {
  transaction: {
    findFirst: async () => null,
    findUnique: async () => null,
    findMany: async () => [],
    update: async () => null,
  },
  refund: {
    findMany: async () => [],
    update: async () => null,
  },
};

const mockStripe = {
  checkout: { sessions: { retrieve: async () => ({}) } },
  paymentIntents: { retrieve: async () => ({}) },
  refunds: { retrieve: async () => ({}) },
};

let executeRefundCalls = [];
let executeRefundImpl = async () => ({
  status: 'PROCESSING',
  transactionStatus: 'REFUNDED',
  amountRefunded: 500,
});

const mockRefundEngine = {
  executeRefundWorkflow: async (args) => {
    executeRefundCalls.push(args);
    return executeRefundImpl(args);
  },
};

require.cache[axiosPath] = { id: axiosPath, filename: axiosPath, loaded: true, exports: mockAxios };
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: mockPrisma };
require.cache[stripePath] = { id: stripePath, filename: stripePath, loaded: true, exports: mockStripe };
require.cache[refundEnginePath] = { id: refundEnginePath, filename: refundEnginePath, loaded: true, exports: mockRefundEngine };

const {
  reconcileCheckoutSession,
  scanAndRefundOrphanPaidTransactions,
} = require(reconciliationPath);

const baseTx = {
  id: 'tx-orphan-1',
  appointmentId: 'appt-missing-1',
  status: 'SUCCESS',
  paidAt: new Date('2026-12-16T06:00:00Z'),
  grossAmount: 500,
  stripePaymentIntentId: 'pi_test_123',
  stripeConnectedAccountId: 'acct_test_123',
  refunds: [],
};

test('triggers 100% auto-refund when appointment-service returns 404', async () => {
  executeRefundCalls = [];
  mockPrisma.transaction.findFirst = async () => ({ ...baseTx, refunds: [] });
  mockAxios.patch = async () => {
    const err = new Error('Request failed with status code 404');
    err.response = { status: 404, data: { message: 'Appointment not found' } };
    throw err;
  };
  mockPrisma.transaction.findUnique = async () => ({
    ...baseTx,
    status: 'REFUNDED',
    refunds: [{ id: 'ref-1', status: 'PROCESSED', amount: 500 }],
  });

  const res = await reconcileCheckoutSession({ appointmentId: 'appt-missing-1' });

  assert.equal(executeRefundCalls.length, 1);
  assert.equal(executeRefundCalls[0].transactionId, 'tx-orphan-1');
  assert.equal(executeRefundCalls[0].appointmentId, 'appt-missing-1');
  assert.equal(executeRefundCalls[0].amount, 500);
  assert.equal(executeRefundCalls[0].reasonCategory, 'ORPHAN_PAYMENT_BOOKING_FAILED');
  assert.equal(executeRefundCalls[0].initiatedByRole, 'SYSTEM');
  assert.equal(executeRefundCalls[0].autoApprove, true);
  assert.equal(res.status, 'REFUNDED');
  assert.equal(res.bookingFailed, true);
  assert.equal(res.refunded, true);
  assert.equal(res.transaction.status, 'REFUNDED');
});

test('triggers auto-refund when appointment-service returns 409 (already cancelled)', async () => {
  executeRefundCalls = [];
  mockPrisma.transaction.findFirst = async () => ({ ...baseTx, refunds: [] });
  mockAxios.patch = async () => {
    const err = new Error('Request failed with status code 409');
    err.response = { status: 409, data: { message: 'Cannot mark a cancelled appointment as paid' } };
    throw err;
  };
  mockPrisma.transaction.findUnique = async () => ({ ...baseTx, status: 'REFUNDED', refunds: [] });

  const res = await reconcileCheckoutSession({ appointmentId: 'appt-missing-1' });

  assert.equal(executeRefundCalls.length, 1);
  assert.equal(res.status, 'REFUNDED');
  assert.equal(res.refunded, true);
});

test('does not double-refund if an active or processed refund already exists', async () => {
  executeRefundCalls = [];
  mockPrisma.transaction.findFirst = async () => ({
    ...baseTx,
    refunds: [{ id: 'ref-existing', status: 'PROCESSED', amount: 500 }],
  });
  mockAxios.patch = async () => {
    const err = new Error('Request failed with status code 404');
    err.response = { status: 404, data: { message: 'Appointment not found' } };
    throw err;
  };

  const res = await reconcileCheckoutSession({ appointmentId: 'appt-missing-1' });

  assert.equal(executeRefundCalls.length, 0);
  assert.equal(res.status, 'REFUNDED');
  assert.equal(res.refunded, true);
});

test('does not prematurely refund on transient 500 error from appointment-service', async () => {
  executeRefundCalls = [];
  mockPrisma.transaction.findFirst = async () => ({ ...baseTx, refunds: [] });
  mockAxios.patch = async () => {
    const err = new Error('Request failed with status code 500');
    err.response = { status: 500, data: { message: 'Internal server error' } };
    throw err;
  };

  const res = await reconcileCheckoutSession({ appointmentId: 'appt-missing-1' });

  assert.equal(executeRefundCalls.length, 0);
  assert.equal(res.status, 'PAID');
});

test('cron scanner refunds orphan paid transactions', async () => {
  executeRefundCalls = [];
  mockPrisma.transaction.findMany = async () => [{ ...baseTx, refunds: [] }];
  mockAxios.patch = async () => {
    const err = new Error('Request failed with status code 404');
    err.response = { status: 404, data: { message: 'Appointment not found' } };
    throw err;
  };
  mockPrisma.transaction.findUnique = async () => ({ ...baseTx, status: 'REFUNDED', refunds: [] });

  const scanRes = await scanAndRefundOrphanPaidTransactions(1);

  assert.equal(scanRes.checked, 1);
  assert.equal(scanRes.refundedCount, 1);
  assert.equal(executeRefundCalls.length, 1);
});
