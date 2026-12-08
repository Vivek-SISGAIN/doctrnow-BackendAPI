/**
 * insuranceSla.cron.js
 * payment-insurance-service
 *
 * Runs every 10 minutes to enforce the 4-hour hospital verification SLA.
 * If a hospital does not respond before `slaDueAt`, the blocked slot is
 * released so neither the patient nor the doctor's calendar stays stuck,
 * an immutable audit log is recorded, and the patient is notified.
 */
'use strict';

const cron = require('node-cron');
const prisma = require('../config/prismaClient');
const insuranceVerificationService = require('../services/insuranceVerification.service');

async function processExpiredInsuranceSlas() {
  const now = new Date();
  const expired = await prisma.insuranceVerification.findMany({
    where: {
      status: { in: ['VERIFICATION_PENDING', 'ELIGIBLE_COVERAGE_PENDING'] },
      slaDueAt: { lt: now },
    },
    take: 50,
  });

  for (const verification of expired) {
    try {
      await insuranceVerificationService.applyVerificationResult(
        verification.id,
        {
          status: 'REJECTED',
          verificationSource: verification.verificationSource,
          denialReason: 'Hospital verification SLA (4 hours) expired without a response.',
          nextAction: 'Please select another slot/provider or continue with self-pay.',
          providerRemarks: 'Auto-closed by 4-hour SLA monitor.',
        },
        { userId: 'SYSTEM_SLA_CRON', role: 'SYSTEM' }
      );
    } catch (err) {
      console.error(`[cron:insurance-sla] Failed to expire verification ${verification.id}:`, err.message);
    }
  }

  return { expiredCount: expired.length };
}

cron.schedule('*/10 * * * *', async () => {
  try {
    const res = await processExpiredInsuranceSlas();
    if (res.expiredCount > 0) {
      console.log(`[cron:insurance-sla] Closed ${res.expiredCount} SLA-expired insurance verifications.`);
    }
  } catch (err) {
    console.error('[cron:insurance-sla] SLA scan failed:', err.message);
  }
});

module.exports = { processExpiredInsuranceSlas };
