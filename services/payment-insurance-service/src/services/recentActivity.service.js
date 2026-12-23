'use strict';

/** A hospital's newest payment, refund and insurance events, from existing timestamps. */
const prisma = require('../config/prismaClient');

const INSURANCE_TYPES = {
  VERIFICATION_PENDING: 'INSURANCE_RECEIVED',
  COVERED_NO_AUTH_REQUIRED: 'INSURANCE_APPROVED',
  APPROVED: 'INSURANCE_APPROVED',
  NOT_ELIGIBLE: 'INSURANCE_REJECTED',
  OUT_OF_NETWORK_NOT_COVERED: 'INSURANCE_REJECTED',
  REJECTED: 'INSURANCE_REJECTED',
  RECHECK_REQUIRED: 'INSURANCE_RECHECK',
};

// Built field by field so no other patient or card data can slip through.
const entry = (id, type, at, entityId, name, amount = null) => ({
  id,
  type,
  occurredAt: at.toISOString(),
  entityId,
  name: name || null,
  amount: amount === null ? null : Number(amount).toFixed(2),
});

async function moneyActivity(hospitalId, take) {
  const [payments, refunds] = await Promise.all([
    prisma.transaction.findMany({
      where: { hospitalId, paidAt: { not: null } },
      orderBy: [{ paidAt: 'desc' }, { id: 'asc' }],
      take,
      select: { id: true, paidAt: true, patientName: true, grossAmount: true },
    }),
    prisma.refund.findMany({
      where: {
        status: { in: ['PROCESSED', 'COMPLETED'] },
        processedAt: { not: null },
        transaction: { hospitalId },
      },
      orderBy: [{ processedAt: 'desc' }, { id: 'asc' }],
      take,
      select: {
        id: true,
        processedAt: true,
        amount: true,
        transaction: { select: { id: true, patientName: true } },
      },
    }),
  ]);

  return [
    ...payments.map((p) =>
      entry(`payment:${p.id}`, 'PAYMENT_RECEIVED', p.paidAt, p.id, p.patientName, p.grossAmount)),
    ...refunds.map((r) =>
      entry(`refund:${r.id}`, 'REFUND_COMPLETED', r.processedAt, r.transaction.id, r.transaction.patientName, r.amount)),
  ];
}

async function insuranceActivity(hospitalId, take) {
  const rows = await prisma.insuranceVerificationAuditLog.findMany({
    where: {
      verification: { hospitalId },
      OR: [
        // Received: a new submission or a resubmission, not a hospital leaving it pending.
        { newStatus: 'VERIFICATION_PENDING', previousStatus: 'INSURANCE_DETAILS_RECEIVED' },
        { newStatus: 'VERIFICATION_PENDING', changedByRole: 'PATIENT' },
        { newStatus: { in: Object.keys(INSURANCE_TYPES).filter((s) => s !== 'VERIFICATION_PENDING') } },
      ],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take,
    select: {
      id: true,
      newStatus: true,
      createdAt: true,
      verification: { select: { id: true, patientName: true } },
    },
  });

  return rows.map((r) =>
    entry(`insurance:${r.id}`, INSURANCE_TYPES[r.newStatus], r.createdAt, r.verification.id, r.verification.patientName));
}

async function getRecentActivity(hospitalId, { money, insurance, limit }) {
  // Prisma drops undefined filters, which would read every hospital.
  if (!hospitalId) throw new Error('hospitalId is required.');

  const [a, b] = await Promise.all([
    money ? moneyActivity(hospitalId, limit) : [],
    insurance ? insuranceActivity(hospitalId, limit) : [],
  ]);

  return [...a, ...b]
    .sort((x, y) => y.occurredAt.localeCompare(x.occurredAt) || x.id.localeCompare(y.id))
    .slice(0, limit);
}

module.exports = { getRecentActivity };
