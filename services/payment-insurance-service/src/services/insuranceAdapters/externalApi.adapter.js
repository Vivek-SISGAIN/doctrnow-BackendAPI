'use strict';

/**
 * External Insurance Verification Adapter (Phase 1.5 / Phase 2).
 *
 * Maps responses from Hospital HIS/EHR (e.g. Cerner), TPA APIs (NextCare/NAS/Neuron),
 * or eClaimLink into the canonical DTO consumed by
 * `insuranceVerificationService.applyVerificationResult()`.
 *
 * Because all downstream logic (slot confirmation/release, audit logging,
 * patient notifications, Stripe co-pay checkout) lives in `applyVerificationResult()`,
 * switching a hospital or payer from manual Phase 1 to API-based Phase 1.5/2
 * only requires implementing a mapper here and calling `handleExternalWebhook()`.
 */

const insuranceVerificationService = require('../insuranceVerification.service');

const SOURCE_BY_PROVIDER = {
  HIS: 'PROVIDER_HIS',
  EHR: 'PROVIDER_HIS',
  ECLAIMLINK: 'ECLAIMLINK',
  TPA: 'TPA_API',
  PAYER: 'PAYER_API',
};

function mapCheckFlag(val) {
  if (val === true || val === 'ACTIVE' || val === 'PASSED' || val === 'ELIGIBLE') return 'PASSED';
  if (val === false || val === 'INACTIVE' || val === 'FAILED' || val === 'NOT_ELIGIBLE') return 'FAILED';
  return 'PENDING';
}

function mapExternalPayloadToResult(providerType, rawPayload) {
  const source = SOURCE_BY_PROVIDER[String(providerType || '').toUpperCase()] || 'PROVIDER_HIS';

  return {
    verificationSource: source,
    eligibilityResult: mapCheckFlag(rawPayload.memberEligible ?? rawPayload.isEligible),
    networkResult: mapCheckFlag(rawPayload.inNetwork ?? rawPayload.networkEligible),
    telehealthCoverageResult: mapCheckFlag(rawPayload.telehealthCovered ?? rawPayload.serviceCovered),
    preAuthRequired: Boolean(rawPayload.preAuthRequired),
    preAuthStatus: rawPayload.preAuthStatus || (rawPayload.preAuthRequired ? 'PENDING' : 'NOT_REQUIRED'),
    authorizationRefId: rawPayload.authorizationRefId || rawPayload.authNumber || null,
    authorizationValidUntil: rawPayload.authorizationValidUntil || null,
    patientShareAmount: rawPayload.patientShareAmount ?? rawPayload.copayAmount ?? null,
    coveredAmount: rawPayload.coveredAmount ?? null,
    providerRemarks: rawPayload.remarks || null,
    denialReason: rawPayload.denialReason || null,
    externalReferenceId: rawPayload.externalReferenceId || rawPayload.transactionId || null,
    rawExternalPayload: rawPayload,
  };
}

async function handleExternalVerificationCallback(verificationId, providerType, rawPayload) {
  const mappedResult = mapExternalPayloadToResult(providerType, rawPayload);
  return insuranceVerificationService.applyVerificationResult(verificationId, mappedResult, {
    userId: `${providerType}_ADAPTER`,
    role: 'SYSTEM',
  });
}

module.exports = {
  mapExternalPayloadToResult,
  handleExternalVerificationCallback,
};
