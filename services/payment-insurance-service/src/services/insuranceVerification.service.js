'use strict';

const axios = require('axios');
const prisma = require('../config/prismaClient');
const {
  sendToUser,
  resolvePatientContact,
  notifyHospitalInsuranceRequest,
} = require('../utils/notificationClient');

const env = {
  get appointmentUrl() { return process.env.APPOINTMENT_SERVICE_URL; },
  get profileUrl() { return process.env.PROFILE_SERVICE_URL; },
  get superAdminUrl() { return process.env.SUPER_ADMIN_SERVICE_URL; },
  get notificationUrl() { return process.env.NOTIFICATION_SERVICE_URL; },
  get internalSecret() { return process.env.INTERNAL_SERVICE_SECRET; },
};

const SLA_HOURS = 4;

// Unresolved verifications that the hospital can still act on.
const PENDING_STATUSES = [
  'INSURANCE_DETAILS_RECEIVED',
  'VERIFICATION_PENDING',
  'ELIGIBLE_COVERAGE_PENDING',
  'AUTHORIZATION_PENDING',
  'RECHECK_REQUIRED',
];

// Pending statuses whose slaDueAt belongs to the current review cycle.
// RECHECK_REQUIRED is excluded: requestRecheck leaves the previous cycle's deadline in place.
const SLA_BOUND_STATUSES = [
  'VERIFICATION_PENDING',
  'ELIGIBLE_COVERAGE_PENDING',
  'AUTHORIZATION_PENDING',
];

const GENERAL_DISCLAIMER =
  'Insurance eligibility and benefit information is subject to the applicable policy, network, payer/TPA rules and provider verification. Eligibility does not by itself guarantee final claim reimbursement.';

const PATIENT_FACING_MESSAGES = {
  INSURANCE_DETAILS_RECEIVED: () =>
    'Your insurance details have been received. Coverage is subject to verification by the selected healthcare provider and insurer/TPA.',
  VERIFICATION_PENDING: () =>
    'Your insurance details have been received. Coverage is subject to verification by the selected healthcare provider and insurer/TPA.',
  ELIGIBLE_COVERAGE_PENDING: () =>
    'Your membership appears eligible. We are confirming whether this consultation is covered and whether prior approval is required.',
  COVERED_NO_AUTH_REQUIRED: (v) =>
    `Insurance verification is complete for this booking. Your provider-confirmed patient share is AED ${Number(v.patientShareAmount || 0).toFixed(2)}.`,
  AUTHORIZATION_PENDING: () =>
    'Prior authorization is required for this consultation. Your slot is held while awaiting approval from the provider and insurer/TPA.',
  APPROVED: (v) =>
    `Insurance verification is complete for this booking. Your provider-confirmed patient share is AED ${Number(v.patientShareAmount || 0).toFixed(2)}.`,
  NOT_ELIGIBLE: () =>
    'Your insurance could not be confirmed as active/eligible for this date. You may correct your details or continue as self-pay.',
  OUT_OF_NETWORK_NOT_COVERED: () =>
    'Your insurance may be active, but this consultation/provider is not covered under the confirmed benefit. You may choose another eligible provider or continue as self-pay.',
  REJECTED: () =>
    'Insurance approval was declined by the provider/payer. You may choose another eligible provider or continue as self-pay.',
  RECHECK_REQUIRED: () =>
    'Booking or insurance details changed since your last check. Re-verification is required before proceeding.',
};

function internalHeaders() {
  return { 'x-internal-sig': env.internalSecret };
}

/**
 * Resolve the patient profile ID from profile-service (matching appointment.patientId),
 * falling back to gateway x-user-id if profile-service is unreachable.
 */
function extractDoctorMeta(doctor, consultationType) {
  if (!doctor) return { doctorName: null, doctorSpecialty: null, consultationFee: null };
  const doctorName =
    doctor.fullName ||
    [doctor.user?.firstName, doctor.user?.lastName].filter(Boolean).join(' ') ||
    doctor.name ||
    (doctor.firstName ? `${doctor.firstName} ${doctor.lastName || ''}`.trim() : null) ||
    null;
  const doctorSpecialty = doctor.primarySpecialization || doctor.specialization || doctor.specialty || null;
  const feeField = consultationType === 'AUDIO' ? 'phoneConsultationFee' : 'videoConsultationFee';
  const rawFee = doctor[feeField];
  const consultationFee = rawFee != null ? Number(rawFee) : null;
  return { doctorName, doctorSpecialty, consultationFee };
}

async function fetchDoctorMeta(doctorId, consultationType) {
  if (!env.profileUrl || !doctorId) {
    return { doctorName: null, doctorSpecialty: null, consultationFee: null };
  }
  try {
    const dRes = await axios.get(`${env.profileUrl}/api/doctors/${doctorId}`, { timeout: 5000 });
    return extractDoctorMeta(dRes.data?.data || dRes.data, consultationType);
  } catch (err) {
    console.warn('[insurance] Could not resolve doctor profile:', err.message);
    return { doctorName: null, doctorSpecialty: null, consultationFee: null };
  }
}

async function resolvePatientProfileId(authContext = {}) {
  const fallbackId = authContext.userId || null;
  if (!env.profileUrl || !authContext.userId) return fallbackId;
  try {
    const pRes = await axios.get(`${env.profileUrl}/api/patients/me`, {
      headers: {
        'x-user-id': authContext.userId,
        'x-user-role': authContext.userRole || 'PATIENT',
        Authorization: authContext.authorization || '',
      },
      timeout: 5000,
    });
    return pRes.data?.data?.id || fallbackId;
  } catch (err) {
    console.warn('[insurance] Could not resolve patient profile ID:', err.message);
    return fallbackId;
  }
}

function buildPatientSummary(verification) {
  const formatter = PATIENT_FACING_MESSAGES[verification.status];
  return {
    status: verification.status,
    message: formatter ? formatter(verification) : GENERAL_DISCLAIMER,
    disclaimer: GENERAL_DISCLAIMER,
    patientShareAmount: verification.patientShareAmount != null ? Number(verification.patientShareAmount) : null,
    coveredAmount: verification.coveredAmount != null ? Number(verification.coveredAmount) : null,
    currency: verification.currency,
    canProceedToPayment: ['COVERED_NO_AUTH_REQUIRED', 'APPROVED'].includes(verification.status)
      && Number(verification.patientShareAmount || 0) > 0,
    isConfirmedWithoutPayment: ['COVERED_NO_AUTH_REQUIRED', 'APPROVED'].includes(verification.status)
      && Number(verification.patientShareAmount || 0) === 0,
    slaDueAt: verification.slaDueAt,
  };
}

/**
 * Best-effort notification dispatch — never fails the verification state transition.
 */
async function notifyPatientInsuranceUpdate(verification) {
  try {
    const summary = buildPatientSummary(verification);
    const contact = await resolvePatientContact(verification.patientId);
    if (!contact.userId) return;

    await sendToUser(
      contact.userId,
      'Insurance Verification Update',
      summary.message,
      {
        type: 'INSURANCE_VERIFICATION_UPDATE',
        verificationId: verification.id,
        appointmentId: verification.appointmentId,
        status: verification.status,
        patientShareAmount: summary.patientShareAmount,
        targetRole: 'PATIENT',
        ...(contact.email ? { to: contact.email } : {}),
      }
    );
  } catch (err) {
    console.warn('[insurance] Patient notification skipped:', err.message);
  }
}

/**
 * Derive and validate the target InsuranceVerificationStatus from structured check outcomes.
 * Enforces Section 8 business rules (e.g., never mark APPROVED if telehealth/network failed).
 */
function resolveAndValidateStatus(result) {
  const {
    status: requestedStatus,
    eligibilityResult,
    networkResult,
    telehealthCoverageResult,
    preAuthRequired = false,
    preAuthStatus,
  } = result;

  if (eligibilityResult === 'FAILED') {
    return 'NOT_ELIGIBLE';
  }
  if (networkResult === 'FAILED' || telehealthCoverageResult === 'FAILED') {
    return 'OUT_OF_NETWORK_NOT_COVERED';
  }
  if (preAuthRequired && preAuthStatus === 'REJECTED') {
    return 'REJECTED';
  }
  if (preAuthRequired && preAuthStatus !== 'APPROVED') {
    return 'AUTHORIZATION_PENDING';
  }

  if (
    eligibilityResult === 'PASSED'
    && networkResult === 'PASSED'
    && telehealthCoverageResult === 'PASSED'
  ) {
    return preAuthRequired ? 'APPROVED' : 'COVERED_NO_AUTH_REQUIRED';
  }

  if (eligibilityResult === 'PASSED') {
    return 'ELIGIBLE_COVERAGE_PENDING';
  }

  const allowedExplicit = [
    'VERIFICATION_PENDING',
    'ELIGIBLE_COVERAGE_PENDING',
    'AUTHORIZATION_PENDING',
    'NOT_ELIGIBLE',
    'OUT_OF_NETWORK_NOT_COVERED',
    'REJECTED',
    'RECHECK_REQUIRED',
  ];
  if (requestedStatus && allowedExplicit.includes(requestedStatus)) {
    return requestedStatus;
  }

  return 'VERIFICATION_PENDING';
}

/**
 * Phase 1: Patient initiates insurance booking.
 * - Locks slot briefly -> creates PENDING appointment -> marks slot BLOCKED (4-hour SLA)
 * - Captures minimum insurance fields + consent
 * - Creates InsuranceVerification + immutable audit logs
 */
async function initiateVerification(payload, authContext = {}) {
  const {
    patientId,
    emiratesId,
    alternateIdReason,
    hospitalId,
    doctorId,
    slotId,
    consultationType,
    requestedStartTime,
    insurerName,
    eclaimLinkPayerId,
    tpaName,
    networkPlanName,
    memberCardId,
    policyExpiryDate,
    cardFrontImageUrl,
    cardBackImageUrl,
    patientConsentGiven,
    familyMemberId,
    reason,
    notes,
  } = payload;

  if (!patientConsentGiven) {
    const err = new Error('Patient consent to share insurance details for verification is required.');
    err.statusCode = 400;
    throw err;
  }
  if (!insurerName || !String(insurerName).trim()) {
    const err = new Error('insurerName is required.');
    err.statusCode = 400;
    throw err;
  }
  if (!emiratesId && !alternateIdReason) {
    const err = new Error('emiratesId (or alternateIdReason) is required.');
    err.statusCode = 400;
    throw err;
  }
  if (emiratesId && !/^784-?\d{4}-?\d{7}-?\d$/.test(String(emiratesId).trim())) {
    const err = new Error('emiratesId must be a valid 15-digit UAE Emirates ID starting with 784 (784-YYYY-NNNNNNN-C).');
    err.statusCode = 400;
    throw err;
  }

  // Resolve optional context snapshots
  let patientName = null;
  let resolvedPatientId = patientId;
  if (env.profileUrl && authContext.userId) {
    try {
      const pRes = await axios.get(`${env.profileUrl}/api/patients/me`, {
        headers: {
          'x-user-id': authContext.userId,
          'x-user-role': authContext.userRole || 'PATIENT',
          Authorization: authContext.authorization || '',
        },
        timeout: 5000,
      });
      if (pRes.data?.data) {
        if (pRes.data.data.id) resolvedPatientId = pRes.data.data.id;
        patientName = [pRes.data.data.firstName, pRes.data.data.lastName].filter(Boolean).join(' ') || null;
      }
    } catch (err) {
      console.warn('[insurance] Could not resolve patient profile:', err.message);
    }
  }

  const { doctorName, doctorSpecialty } = await fetchDoctorMeta(doctorId, consultationType);

  let hospitalName = null;
  let policySnapshot = null;
  if (env.superAdminUrl) {
    try {
      const hRes = await axios.get(`${env.superAdminUrl}/api/super-admins/hospital/${hospitalId}`, {
        headers: internalHeaders(),
        timeout: 5000,
      });
      const hospital = hRes.data?.data || hRes.data;
      hospitalName = hospital?.officialName || hospital?.name || null;
      policySnapshot = {
        paymentMode: 'INSURANCE',
        policyVersion: hospital?.refundPolicyVersion || '1.0.0-DEFAULT',
        freeCancellationHours: hospital?.cancellationCutoffHours != null ? Number(hospital.cancellationCutoffHours) : 4,
        lateCancellationFeePercent: hospital?.lateCancellationFeePercent != null ? Number(hospital.lateCancellationFeePercent) : 50,
        capturedAt: new Date().toISOString(),
      };
    } catch (err) {
      console.warn('[insurance] Could not resolve hospital details:', err.message);
    }
  }

  // 1. Lock slot briefly to prevent race condition
  try {
    await axios.post(`${env.appointmentUrl}/api/slots/${slotId}/lock`, {
      lockedBy: resolvedPatientId,
      expiresInMinutes: 5,
    });
  } catch (err) {
    const statusCode = err?.response?.status || 502;
    const msg = err?.response?.data?.message || err?.response?.data?.error || err.message || 'Could not reserve the slot.';
    const wrapped = new Error(msg);
    wrapped.statusCode = statusCode;
    throw wrapped;
  }

  let appointment;
  try {
    // 2. Create PENDING appointment (appointment-service atomically marks the slot BLOCKED when policySnapshot.paymentMode === 'INSURANCE')
    const apptRes = await axios.post(`${env.appointmentUrl}/api/appointments`, {
      patientId: resolvedPatientId,
      doctorId,
      hospitalId,
      slotId,
      consultationType,
      familyMemberId,
      reason,
      notes,
      policySnapshot: policySnapshot || { paymentMode: 'INSURANCE', capturedAt: new Date().toISOString() },
    });
    appointment = apptRes.data?.data || apptRes.data;
  } catch (err) {
    await axios.post(`${env.appointmentUrl}/api/slots/${slotId}/unlock`).catch(() => {});
    const statusCode = err?.response?.status || 502;
    const msg = err?.response?.data?.message || err?.response?.data?.error || err.message || 'Could not create insurance booking.';
    const wrapped = new Error(msg);
    wrapped.statusCode = statusCode;
    throw wrapped;
  }

  const slaDueAt = new Date(Date.now() + SLA_HOURS * 60 * 60 * 1000);

  let verification;
  try {
    verification = await prisma.$transaction(async (tx) => {
      const created = await tx.insuranceVerification.create({
        data: {
          appointmentId: appointment.id,
          patientId: resolvedPatientId,
          patientName,
          emiratesId: emiratesId || null,
          alternateIdReason: alternateIdReason || null,
          hospitalId,
          hospitalName,
          doctorId,
          doctorName,
          doctorSpecialty,
          slotId,
          consultationType,
          requestedStartTime: requestedStartTime ? new Date(requestedStartTime) : null,
          insurerName,
          eclaimLinkPayerId: eclaimLinkPayerId || null,
          tpaName: tpaName || null,
          networkPlanName: networkPlanName || null,
          memberCardId,
          policyExpiryDate: policyExpiryDate ? new Date(policyExpiryDate) : null,
          cardFrontImageUrl: cardFrontImageUrl || null,
          cardBackImageUrl: cardBackImageUrl || null,
          patientConsentGiven: true,
          patientConsentAt: new Date(),
          status: 'VERIFICATION_PENDING',
          verificationSource: 'MANUAL_CONFIRMATION',
          slaDueAt,
        },
      });

      await tx.insuranceVerificationAuditLog.createMany({
        data: [
          {
            verificationId: created.id,
            previousStatus: null,
            newStatus: 'INSURANCE_DETAILS_RECEIVED',
            verificationSource: 'MANUAL_CONFIRMATION',
            changedBy: resolvedPatientId,
            changedByRole: 'PATIENT',
            reason: 'Patient submitted insurance details with consent.',
            snapshot: { insurerName, memberCardId, emiratesId: Boolean(emiratesId) },
          },
          {
            verificationId: created.id,
            previousStatus: 'INSURANCE_DETAILS_RECEIVED',
            newStatus: 'VERIFICATION_PENDING',
            verificationSource: 'MANUAL_CONFIRMATION',
            changedBy: 'SYSTEM',
            changedByRole: 'SYSTEM',
            reason: `Routed to hospital verification queue with ${SLA_HOURS}h SLA.`,
            snapshot: { hospitalId, slotId, slaDueAt: slaDueAt.toISOString() },
          },
        ],
      });

      return created;
    });
  } catch (err) {
    // Roll back the PENDING appointment and free the slot so it is never left BOOKED/BLOCKED
    await axios.patch(
      `${env.appointmentUrl}/api/appointments/internal/${appointment.id}/payment-outcome`,
      { outcome: 'FAILED' },
      { headers: internalHeaders() }
    ).catch(() => {});
    throw err;
  }

  notifyHospitalInsuranceRequest({ verification, isResubmission: false }).catch((err) => {
    console.warn('[insurance] Hospital notification skipped:', err.message);
  });

  return {
    verification,
    patientSummary: buildPatientSummary(verification),
  };
}

/**
 * Unified verification result handler used by BOTH Phase 1 (manual hospital portal)
 * and Phase 1.5/2 (HIS/EHR/TPA/eClaimLink API adapters).
 */
async function applyVerificationResult(verificationId, result, actor) {
  const existing = await prisma.insuranceVerification.findUnique({
    where: { id: verificationId },
  });
  if (!existing) {
    const err = new Error('Insurance verification record not found.');
    err.statusCode = 404;
    throw err;
  }

  // Terminal verifications have already moved the appointment; never decide them again.
  const closed = () => Object.assign(
    new Error('This verification is no longer pending. Refresh to see its current status.'),
    { statusCode: 409 }
  );
  if (!PENDING_STATUSES.includes(existing.status)) throw closed();

  const newStatus = resolveAndValidateStatus(result);
  const isApprovedState = ['COVERED_NO_AUTH_REQUIRED', 'APPROVED'].includes(newStatus);
  const isDeniedState = ['NOT_ELIGIBLE', 'OUT_OF_NETWORK_NOT_COVERED', 'REJECTED'].includes(newStatus);

  if (isApprovedState && (result.patientShareAmount == null || Number(result.patientShareAmount) < 0)) {
    const err = new Error('Provider-confirmed patientShareAmount (>= 0) is required when approving coverage.');
    err.statusCode = 400;
    throw err;
  }

  const verificationSource = result.verificationSource || existing.verificationSource || 'MANUAL_CONFIRMATION';
  const now = new Date();

  const updated = await prisma.$transaction(async (tx) => {
    const record = await tx.insuranceVerification.update({
      // Matching the status just read stops two decisions both succeeding.
      where: { id: verificationId, status: existing.status },
      data: {
        status: newStatus,
        verificationSource,
        eligibilityResult: result.eligibilityResult || existing.eligibilityResult,
        networkResult: result.networkResult || existing.networkResult,
        telehealthCoverageResult: result.telehealthCoverageResult || existing.telehealthCoverageResult,
        preAuthRequired: result.preAuthRequired ?? existing.preAuthRequired,
        preAuthStatus: result.preAuthStatus ?? existing.preAuthStatus,
        authorizationRefId: result.authorizationRefId ?? existing.authorizationRefId,
        authorizationValidUntil: result.authorizationValidUntil ? new Date(result.authorizationValidUntil) : existing.authorizationValidUntil,
        patientShareAmount: result.patientShareAmount != null ? Number(result.patientShareAmount) : existing.patientShareAmount,
        coveredAmount: result.coveredAmount != null ? Number(result.coveredAmount) : existing.coveredAmount,
        providerRemarks: result.providerRemarks ?? existing.providerRemarks,
        denialReason: result.denialReason ?? existing.denialReason,
        nextAction: result.nextAction ?? existing.nextAction,
        verifiedBy: actor.userId,
        verifiedAt: now,
        recheckAfter: result.recheckAfter ? new Date(result.recheckAfter) : existing.recheckAfter,
        externalReferenceId: result.externalReferenceId ?? existing.externalReferenceId,
        rawExternalPayload: result.rawExternalPayload ?? existing.rawExternalPayload,
      },
    }).catch((err) => {
      throw err.code === 'P2025' ? closed() : err;
    });

    await tx.insuranceVerificationAuditLog.create({
      data: {
        verificationId: record.id,
        previousStatus: existing.status,
        newStatus,
        verificationSource,
        changedBy: actor.userId,
        changedByRole: actor.role,
        reason: result.providerRemarks || result.denialReason || `Verification updated via ${verificationSource}`,
        snapshot: {
          eligibilityResult: record.eligibilityResult,
          networkResult: record.networkResult,
          telehealthCoverageResult: record.telehealthCoverageResult,
          preAuthRequired: record.preAuthRequired,
          preAuthStatus: record.preAuthStatus,
          patientShareAmount: record.patientShareAmount != null ? Number(record.patientShareAmount) : null,
          coveredAmount: record.coveredAmount != null ? Number(record.coveredAmount) : null,
          authorizationRefId: record.authorizationRefId,
        },
      },
    });

    return record;
  });

  // Side effects on appointment & slot
  if (isDeniedState && env.appointmentUrl) {
    await axios.patch(
      `${env.appointmentUrl}/api/appointments/internal/${updated.appointmentId}/payment-outcome`,
      { outcome: 'FAILED' },
      { headers: internalHeaders() }
    ).catch((err) => console.error('[insurance] Failed to release slot on denial:', err.message));
  } else if (isApprovedState && Number(updated.patientShareAmount || 0) === 0 && env.appointmentUrl) {
    // 100% covered (0 AED patient share) — confirm appointment immediately
    await axios.patch(
      `${env.appointmentUrl}/api/appointments/internal/${updated.appointmentId}/payment-outcome`,
      { outcome: 'PAID' },
      { headers: internalHeaders() }
    ).catch((err) => console.error('[insurance] Failed to confirm 0-copay appointment:', err.message));
  }

  await notifyPatientInsuranceUpdate(updated);

  return {
    verification: updated,
    patientSummary: buildPatientSummary(updated),
  };
}

/**
 * Trigger RECHECK_REQUIRED when hospital, doctor, service, date, or insurance details change.
 */
async function requestRecheck(verificationId, reason, actor) {
  const existing = await prisma.insuranceVerification.findUnique({ where: { id: verificationId } });
  if (!existing) {
    const err = new Error('Insurance verification record not found.');
    err.statusCode = 404;
    throw err;
  }

  const updated = await prisma.$transaction(async (tx) => {
    const record = await tx.insuranceVerification.update({
      where: { id: verificationId },
      data: {
        status: 'RECHECK_REQUIRED',
        nextAction: 'Re-verification required due to booking or insurance change.',
      },
    });

    await tx.insuranceVerificationAuditLog.create({
      data: {
        verificationId: record.id,
        previousStatus: existing.status,
        newStatus: 'RECHECK_REQUIRED',
        verificationSource: existing.verificationSource,
        changedBy: actor.userId,
        changedByRole: actor.role,
        reason: reason || 'Booking or insurance details modified after verification.',
      },
    });

    return record;
  });

  await notifyPatientInsuranceUpdate(updated);
  notifyHospitalInsuranceRequest({ verification: updated, isResubmission: true }).catch((err) => {
    console.warn('[insurance] Hospital resubmission notification skipped:', err.message);
  });

  return { verification: updated, patientSummary: buildPatientSummary(updated) };
}

/**
 * Trigger RECHECK_REQUIRED by appointmentId (used internally by appointment-service on reschedule/update).
 * Returns null if the appointment is not an insurance booking.
 */
async function requestRecheckByAppointmentId(appointmentId, reason, actor = { userId: 'SYSTEM', role: 'SYSTEM' }) {
  const existing = await prisma.insuranceVerification.findUnique({ where: { appointmentId } });
  if (!existing) return null;
  return requestRecheck(existing.id, reason, actor);
}

/**
 * Allow patient to correct wrong card/member ID and resubmit without losing audit history.
 */
async function resubmitDetails(verificationId, updates, patientId) {
  const existing = await prisma.insuranceVerification.findUnique({ where: { id: verificationId } });
  if (!existing) {
    const err = new Error('Insurance verification record not found.');
    err.statusCode = 404;
    throw err;
  }
  if (existing.patientId !== patientId) {
    const err = new Error('Forbidden: you cannot update another patient’s insurance verification.');
    err.statusCode = 403;
    throw err;
  }

  const slaDueAt = new Date(Date.now() + SLA_HOURS * 60 * 60 * 1000);

  const updated = await prisma.$transaction(async (tx) => {
    const record = await tx.insuranceVerification.update({
      where: { id: verificationId },
      data: {
        insurerName: updates.insurerName ?? existing.insurerName,
        tpaName: updates.tpaName ?? existing.tpaName,
        networkPlanName: updates.networkPlanName ?? existing.networkPlanName,
        memberCardId: updates.memberCardId ?? existing.memberCardId,
        emiratesId: updates.emiratesId ?? existing.emiratesId,
        cardFrontImageUrl: updates.cardFrontImageUrl ?? existing.cardFrontImageUrl,
        cardBackImageUrl: updates.cardBackImageUrl ?? existing.cardBackImageUrl,
        status: 'VERIFICATION_PENDING',
        eligibilityResult: 'PENDING',
        networkResult: 'PENDING',
        telehealthCoverageResult: 'PENDING',
        denialReason: null,
        slaDueAt,
      },
    });

    await tx.insuranceVerificationAuditLog.create({
      data: {
        verificationId: record.id,
        previousStatus: existing.status,
        newStatus: 'VERIFICATION_PENDING',
        verificationSource: 'MANUAL_CONFIRMATION',
        changedBy: patientId,
        changedByRole: 'PATIENT',
        reason: 'Patient corrected and resubmitted insurance details.',
        snapshot: { insurerName: record.insurerName, memberCardId: record.memberCardId },
      },
    });

    return record;
  });

  notifyHospitalInsuranceRequest({ verification: updated, isResubmission: true }).catch((err) => {
    console.warn('[insurance] Hospital resubmission notification skipped:', err.message);
  });

  return { verification: updated, patientSummary: buildPatientSummary(updated) };
}

async function listForHospital(
  hospitalId,
  { status, page = 1, limit = 20, createdAtFrom, createdAtBefore } = {}
) {
  const where = { hospitalId };
  if (status) where.status = status;
  if (createdAtFrom || createdAtBefore) {
    where.createdAt = {};
    if (createdAtFrom) where.createdAt.gte = createdAtFrom;
    if (createdAtBefore) where.createdAt.lt = createdAtBefore;
  }

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const skip = (safePage - 1) * safeLimit;
  const [items, total] = await Promise.all([
    prisma.insuranceVerification.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: safeLimit,
    }),
    prisma.insuranceVerification.count({ where }),
  ]);

  const appointmentIds = items.map((i) => i.appointmentId).filter(Boolean);
  const txMap = new Map();
  if (appointmentIds.length > 0) {
    const txns = await prisma.transaction.findMany({
      where: {
        appointmentId: { in: appointmentIds },
        status: { not: 'FAILED' },
      },
      orderBy: { createdAt: 'desc' },
      select: { appointmentId: true, status: true },
    });
    for (const t of txns) {
      if (!txMap.has(t.appointmentId)) {
        txMap.set(t.appointmentId, t.status === 'SUCCESS' ? 'PAID' : t.status);
      }
    }
  }

  return {
    items: items.map((item) => ({
      ...item,
      copayPaymentStatus: txMap.get(item.appointmentId) || null,
    })),
    pagination: { page: safePage, limit: safeLimit, total },
  };
}

/**
 * Dashboard counts for one hospital, across all creation dates.
 * pendingCount: unresolved verifications. urgentCount: those past their SLA deadline.
 */
async function getHospitalSummary(hospitalId, now = new Date()) {
  // Prisma drops undefined filters, which would count every hospital.
  if (!hospitalId) throw new Error('hospitalId is required.');

  const [pendingCount, urgentCount] = await Promise.all([
    prisma.insuranceVerification.count({
      where: { hospitalId, status: { in: PENDING_STATUSES } },
    }),
    prisma.insuranceVerification.count({
      where: { hospitalId, status: { in: SLA_BOUND_STATUSES }, slaDueAt: { lt: now } },
    }),
  ]);

  return { pendingCount, urgentCount };
}

const QUEUE_FIELDS = {
  id: true,
  patientName: true,
  insurerName: true,
  status: true,
  createdAt: true,
  slaDueAt: true,
  requestedStartTime: true,
};

/** The hospital's most pressing pending verifications, for the dashboard. */
async function getHospitalQueue(hospitalId, limit) {
  // Prisma drops undefined filters, which would read every hospital.
  if (!hospitalId) throw new Error('hospitalId is required.');

  const find = (statuses, orderBy, take) =>
    prisma.insuranceVerification.findMany({
      where: { hospitalId, status: { in: statuses } },
      orderBy,
      take,
      select: QUEUE_FIELDS,
    });

  // Deadline requests first, so overdue ones lead.
  const due = await find(SLA_BOUND_STATUSES, [{ slaDueAt: 'asc' }, { id: 'asc' }], limit);
  const rest = due.length < limit
    ? await find(
        PENDING_STATUSES.filter((status) => !SLA_BOUND_STATUSES.includes(status)),
        [{ createdAt: 'asc' }, { id: 'asc' }],
        limit - due.length
      )
    : [];

  // RECHECK_REQUIRED keeps an old deadline; don't send it.
  return [...due, ...rest.map((item) => ({ ...item, slaDueAt: null }))];
}

async function listForPatient(patientId, { status, page = 1, limit = 50 } = {}) {
  const where = { patientId };
  if (status) where.status = status;

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
  const skip = (safePage - 1) * safeLimit;
  const [items, total] = await Promise.all([
    prisma.insuranceVerification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: safeLimit,
    }),
    prisma.insuranceVerification.count({ where }),
  ]);

  return {
    items: items.map((item) => ({
      ...item,
      patientSummary: buildPatientSummary(item),
    })),
    pagination: { page: safePage, limit: safeLimit, total },
  };
}

async function listForAdmin({ hospitalId, status, startDate, endDate, page = 1, limit = 50 } = {}) {
  const where = {};
  if (hospitalId) where.hospitalId = hospitalId;
  if (status) where.status = status;
  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) {
      const start = new Date(startDate);
      if (!Number.isNaN(start.getTime())) where.createdAt.gte = start;
    }
    if (endDate) {
      let end = new Date(endDate);
      if (!Number.isNaN(end.getTime())) {
        if (typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endDate.trim())) {
          end = new Date(`${endDate.trim()}T23:59:59.999Z`);
        }
        where.createdAt.lte = end;
      }
    }
    if (Object.keys(where.createdAt).length === 0) delete where.createdAt;
  }

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const skip = (safePage - 1) * safeLimit;
  const [items, total] = await Promise.all([
    prisma.insuranceVerification.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: safeLimit,
    }),
    prisma.insuranceVerification.count({ where }),
  ]);

  const appointmentIds = items.map((i) => i.appointmentId).filter(Boolean);
  const txMap = new Map();
  if (appointmentIds.length > 0) {
    const txns = await prisma.transaction.findMany({
      where: {
        appointmentId: { in: appointmentIds },
        status: { not: 'FAILED' },
      },
      orderBy: { createdAt: 'desc' },
      select: { appointmentId: true, status: true },
    });
    for (const t of txns) {
      if (!txMap.has(t.appointmentId)) {
        txMap.set(t.appointmentId, t.status === 'SUCCESS' ? 'PAID' : t.status);
      }
    }
  }

  return {
    items: items.map((item) => ({
      ...item,
      copayPaymentStatus: txMap.get(item.appointmentId) || null,
    })),
    pagination: { page: safePage, limit: safeLimit, total },
  };
}

async function getById(verificationId, { role, userId, hospitalId }) {
  const record = await prisma.insuranceVerification.findUnique({
    where: { id: verificationId },
    include: { auditLogs: { orderBy: { createdAt: 'asc' } } },
  });
  if (!record) return null;

  if (role === 'HOSPITAL_ADMIN' && record.hospitalId !== hospitalId) {
    const err = new Error('Forbidden: verification belongs to another hospital.');
    err.statusCode = 403;
    throw err;
  }
  if (role === 'PATIENT' && record.patientId !== userId) {
    const err = new Error('Forbidden: verification belongs to another patient.');
    err.statusCode = 403;
    throw err;
  }

  const doctorMeta = await fetchDoctorMeta(record.doctorId, record.consultationType);

  return {
    verification: {
      ...record,
      doctorName: record.doctorName || doctorMeta.doctorName,
      doctorSpecialty: record.doctorSpecialty || doctorMeta.doctorSpecialty,
      consultationFee: doctorMeta.consultationFee,
    },
    patientSummary: buildPatientSummary(record),
  };
}

module.exports = {
  GENERAL_DISCLAIMER,
  buildPatientSummary,
  resolvePatientProfileId,
  initiateVerification,
  applyVerificationResult,
  requestRecheck,
  requestRecheckByAppointmentId,
  resubmitDetails,
  listForHospital,
  getHospitalQueue,
  getHospitalSummary,
  listForPatient,
  listForAdmin,
  getById,
};
