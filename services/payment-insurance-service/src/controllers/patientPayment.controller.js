'use strict';

const axios = require('axios');
const prisma = require('../config/prismaClient');
const { requirePatient, getPagination } = require('../utils/roleGuards');

const PROFILE_URL = process.env.PROFILE_SERVICE_URL;

/**
 * Resolves all candidate patient IDs for the authenticated caller:
 * 1. The Auth user ID (from x-user-id header).
 * 2. Any explicit profileId or patientId query/header parameters.
 * 3. The associated patient profile UUID from profile-service (/api/patients/me).
 *
 * This guarantees transactions are found regardless of whether the transaction
 * recorded the Auth User ID or the Patient Profile ID at checkout.
 */
async function resolvePatientCandidateIds(req, authUserId) {
  const ids = new Set();
  if (authUserId) ids.add(authUserId);

  if (req.query?.patientId) ids.add(req.query.patientId);
  if (req.query?.profileId) ids.add(req.query.profileId);
  if (req.headers['x-patient-id']) ids.add(req.headers['x-patient-id']);

  if (PROFILE_URL && authUserId) {
    try {
      const pRes = await axios.get(`${PROFILE_URL}/api/patients/me`, {
        headers: {
          'x-user-id': authUserId,
          'x-user-role': 'PATIENT',
          Authorization: req.headers.authorization || '',
        },
        timeout: 4000,
      });
      if (pRes.data?.data?.id) ids.add(pRes.data.data.id);
      if (pRes.data?.data?.userId) ids.add(pRes.data.data.userId);
    } catch (err) {
      // Non-fatal if profile service is down or returns 404
      console.warn('[patientPayment] Profile resolution note:', err.message);
    }
  }

  return Array.from(ids);
}

/**
 * GET /api/payments/stripe/patient/transactions
 * Lists authenticated patient's payment transactions with filters and pagination.
 */
async function listPatientTransactions(req, res) {
  const patient = requirePatient(req, res);
  if (!patient) return;

  const { status, consultationType, startDate, endDate, search, sort } = req.query;
  const { page, limit, skip, take } = getPagination(req, 10, 50);

  const candidateIds = await resolvePatientCandidateIds(req, patient.patientId);
  const where = {
    patientId: candidateIds.length === 1 ? candidateIds[0] : { in: candidateIds },
  };

  if (status && status !== 'ALL') {
    if (status === 'PAID') {
      where.status = { in: ['SUCCESS', 'PAID'] };
    } else if (status === 'REFUNDED') {
      where.status = { in: ['REFUNDED', 'PARTIALLY_REFUNDED'] };
    } else {
      where.status = status;
    }
  }

  if (consultationType) {
    where.consultationType = consultationType;
  }

  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) {
      const s = startDate.length === 10 ? `${startDate}T00:00:00.000Z` : startDate;
      where.createdAt.gte = new Date(s);
    }
    if (endDate) {
      const e = endDate.length === 10 ? `${endDate}T23:59:59.999Z` : endDate;
      where.createdAt.lte = new Date(e);
    }
  }

  if (search && search.trim()) {
    const term = search.trim();
    where.AND = where.AND || [];
    where.AND.push({
      OR: [
        { doctorName: { contains: term, mode: 'insensitive' } },
        { doctorSpecialty: { contains: term, mode: 'insensitive' } },
        { hospitalName: { contains: term, mode: 'insensitive' } },
        { appointmentId: { contains: term, mode: 'insensitive' } },
        { id: { contains: term, mode: 'insensitive' } },
        { cardLast4: { contains: term } },
      ],
    });
  }

  let orderBy = { createdAt: 'desc' };
  if (sort === 'oldest') {
    orderBy = { createdAt: 'asc' };
  } else if (sort === 'amount-desc') {
    orderBy = { grossAmount: 'desc' };
  } else if (sort === 'amount-asc') {
    orderBy = { grossAmount: 'asc' };
  } else if (sort === 'newest') {
    orderBy = { createdAt: 'desc' };
  }

  const [transactions, totalCount, allPatientTxns] = await Promise.all([
    prisma.transaction.findMany({
      where,
      include: {
        refunds: {
          select: {
            id: true,
            amount: true,
            reason: true,
            reasonCategory: true,
            status: true,
            receiptUrl: true,
            processedAt: true,
            createdAt: true,
          },
        },
      },
      orderBy,
      skip,
      take,
    }),
    prisma.transaction.count({ where }),
    prisma.transaction.findMany({
      where: {
        patientId: candidateIds.length === 1 ? candidateIds[0] : { in: candidateIds },
      },
      select: {
        status: true,
        grossAmount: true,
        refunds: {
          select: { amount: true, status: true },
        },
      },
    }),
  ]);

  let totalNetSpent = 0;
  let totalRefundsAmount = 0;
  let completedCount = 0;
  let partialCount = 0;
  let refundedCount = 0;
  let pendingCount = 0;

  for (const t of allPatientTxns) {
    const refunded = (t.refunds || [])
      .filter((r) => ['PROCESSED', 'PROCESSING', 'SUBMITTED_TO_PSP', 'COMPLETED', 'PENDING'].includes(r.status))
      .reduce((sum, r) => sum + Number(r.amount), 0);
    totalRefundsAmount += refunded;

    if (t.status === 'SUCCESS' || t.status === 'PAID') {
      completedCount++;
      totalNetSpent += Math.max(0, Number(t.grossAmount) - refunded);
    } else if (t.status === 'PARTIALLY_REFUNDED') {
      partialCount++;
      totalNetSpent += Math.max(0, Number(t.grossAmount) - refunded);
    } else if (t.status === 'REFUNDED') {
      refundedCount++;
    } else if (t.status === 'PENDING') {
      pendingCount++;
    }
  }

  // Clean presentation for patient (hide internal platform commission & hospital net amounts)
  const formatted = transactions.map((t) => {
    const totalRefunded = (t.refunds || [])
      .filter((r) => ['PROCESSED', 'PROCESSING', 'SUBMITTED_TO_PSP', 'COMPLETED', 'PENDING'].includes(r.status))
      .reduce((sum, r) => sum + Number(r.amount), 0);
    const gross = Number(t.grossAmount);
    const netPaid = Math.max(0, gross - totalRefunded);

    return {
      id: t.id,
      appointmentId: t.appointmentId,
      doctorName: t.doctorName,
      doctorSpecialty: t.doctorSpecialty,
      hospitalName: t.hospitalName,
      consultationType: t.consultationType,
      amount: gross,
      grossAmount: gross,
      totalRefunded,
      netPaid,
      currency: t.currency.toUpperCase(),
      paymentFlow: t.paymentFlow || (t.stripeCheckoutSessionId ? 'CHECKOUT_URL' : 'PAYMENT_INTENT'),
      paymentMode: (t.policySnapshot && t.policySnapshot.paymentMode) || (t.insuranceVerificationId ? 'INSURANCE' : 'CARD'),
      status: t.status === 'SUCCESS' ? 'PAID' : t.status,
      paymentMethodType: t.paymentMethodType,
      cardBrand: t.cardBrand,
      cardLast4: t.cardLast4,
      receiptUrl: t.receiptUrl,
      paidAt: t.paidAt,
      createdAt: t.createdAt,
      refunds: (t.refunds || []).map((r) => ({
        id: r.id,
        amount: Number(r.amount),
        reason: r.reason,
        reasonCategory: r.reasonCategory,
        status: r.status,
        receiptUrl: r.receiptUrl,
        processedAt: r.processedAt,
        createdAt: r.createdAt,
      })),
    };
  });

  return res.status(200).json({
    success: true,
    data: {
      transactions: formatted,
      pagination: {
        page,
        limit,
        total: totalCount,
        totalPages: Math.ceil(totalCount / limit) || 1,
      },
      summary: {
        totalNetSpent,
        totalRefundsAmount,
        completedCount,
        partialCount,
        refundedCount,
        pendingCount,
        totalCount: allPatientTxns.length,
      },
    },
  });
}

/**
 * GET /api/payments/stripe/patient/transactions/:id
 * Retrieves single transaction details for the authenticated patient.
 */
async function getPatientTransactionById(req, res) {
  const patient = requirePatient(req, res);
  if (!patient) return;

  const { id } = req.params;

  const candidateIds = await resolvePatientCandidateIds(req, patient.patientId);

  const transaction = await prisma.transaction.findUnique({
    where: { id },
    include: {
      refunds: {
        select: {
          id: true,
          amount: true,
          reason: true,
          reasonCategory: true,
          status: true,
          receiptUrl: true,
          processedAt: true,
          createdAt: true,
        },
      },
    },
  });

  if (!transaction || !candidateIds.includes(transaction.patientId)) {
    return res.status(404).json({
      success: false,
      message: `Transaction ${id} not found.`,
    });
  }

  const formatted = {
    id: transaction.id,
    appointmentId: transaction.appointmentId,
    doctorName: transaction.doctorName,
    doctorSpecialty: transaction.doctorSpecialty,
    hospitalName: transaction.hospitalName,
    consultationType: transaction.consultationType,
    amount: Number(transaction.grossAmount),
    currency: transaction.currency.toUpperCase(),
    paymentFlow: transaction.paymentFlow || (transaction.stripeCheckoutSessionId ? 'CHECKOUT_URL' : 'PAYMENT_INTENT'),
    status: transaction.status === 'SUCCESS' ? 'PAID' : transaction.status,
    paymentMethodType: transaction.paymentMethodType,
    cardBrand: transaction.cardBrand,
    cardLast4: transaction.cardLast4,
    receiptUrl: transaction.receiptUrl,
    paidAt: transaction.paidAt,
    createdAt: transaction.createdAt,
    refunds: transaction.refunds.map((r) => ({
      id: r.id,
      amount: Number(r.amount),
      reason: r.reason,
      status: r.status,
      receiptUrl: r.receiptUrl,
      processedAt: r.processedAt,
      createdAt: r.createdAt,
    })),
  };

  return res.status(200).json({
    success: true,
    data: formatted,
  });
}

/**
 * GET /api/payments/stripe/patient/refunds
 * Lists all refunds for the authenticated patient.
 */
async function listPatientRefunds(req, res) {
  const patient = requirePatient(req, res);
  if (!patient) return;

  const { page, limit, skip, take } = getPagination(req, 10, 50);

  const candidateIds = await resolvePatientCandidateIds(req, patient.patientId);
  const where = {
    transaction: {
      patientId: candidateIds.length === 1 ? candidateIds[0] : { in: candidateIds },
    },
  };

  const [refunds, totalCount] = await Promise.all([
    prisma.refund.findMany({
      where,
      include: {
        transaction: {
          select: {
            id: true,
            appointmentId: true,
            doctorName: true,
            hospitalName: true,
            grossAmount: true,
            currency: true,
            receiptUrl: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    }),
    prisma.refund.count({ where }),
  ]);

  const formatted = refunds.map((r) => ({
    id: r.id,
    transactionId: r.transactionId,
    appointmentId: r.transaction?.appointmentId,
    doctorName: r.transaction?.doctorName,
    hospitalName: r.transaction?.hospitalName,
    amount: Number(r.amount),
    currency: (r.transaction?.currency || 'AED').toUpperCase(),
    reason: r.reason,
    reasonCategory: r.reasonCategory,
    status: r.status,
    receiptUrl: r.receiptUrl || r.transaction?.receiptUrl,
    processedAt: r.processedAt,
    createdAt: r.createdAt,
  }));

  return res.status(200).json({
    success: true,
    data: {
      refunds: formatted,
      pagination: {
        page,
        limit,
        total: totalCount,
        totalPages: Math.ceil(totalCount / limit),
      },
    },
  });
}

module.exports = {
  listPatientTransactions,
  getPatientTransactionById,
  listPatientRefunds,
};
