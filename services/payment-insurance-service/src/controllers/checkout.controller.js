'use strict';

const axios = require('axios');
const stripe = require('../config/stripeClient');
const prisma = require('../config/prismaClient');
const { resolvePatientProfileId } = require('../services/insuranceVerification.service');

const SUPER_ADMIN_URL = process.env.SUPER_ADMIN_SERVICE_URL;
const PROFILE_URL = process.env.PROFILE_SERVICE_URL;
const APPOINTMENT_URL = process.env.APPOINTMENT_SERVICE_URL;
const INTERNAL_SECRET = process.env.INTERNAL_SERVICE_SECRET;

function internalHeaders() {
  return { 'x-internal-sig': INTERNAL_SECRET };
}

async function fetchHospitalAndCommission(hospitalId) {
  let hospital;
  try {
    const r = await axios.get(`${SUPER_ADMIN_URL}/api/super-admins/hospital/${hospitalId}`, {
      headers: internalHeaders(),
      timeout: 5000,
    });
    hospital = r.data?.data || r.data;
  } catch (err) {
    if (err?.response?.status === 404) {
      return { error: { status: 404, message: 'Hospital not found.' } };
    }
    return { error: { status: 502, message: 'Could not fetch hospital details.' } };
  }
  if (!hospital?.stripeChargesEnabled || !hospital?.stripeAccountId) {
    return { error: { status: 422, message: 'This hospital is not yet able to accept payments.' } };
  }

  let commissionPercent = 0;
  try {
    const r = await axios.get(`${SUPER_ADMIN_URL}/internal/hospital/${hospitalId}/commission-rate`, {
      headers: internalHeaders(),
      timeout: 5000,
    });
    commissionPercent = Number(r.data?.data?.platformCommission || 0);
  } catch (err) {
    if (err?.response?.status === 404) {
      return { error: { status: 422, message: 'This hospital has no commission terms configured.' } };
    }
    return { error: { status: 502, message: 'Could not fetch commission terms.' } };
  }

  return { hospital, commissionPercent };
}

async function createPaymentIntentForExistingBooking({
  res,
  appointmentId,
  patientId,
  patientName,
  patientEmail,
  hospitalId,
  hospitalName,
  doctorId,
  doctorName,
  doctorSpecialty,
  consultationType,
  amountAed,
  commissionPercent,
  stripeAccountId,
  description,
  metadata,
  policySnapshot,
  insuranceVerificationId = null,
  extraResponse = {},
}) {
  const grossAmountMinor = Math.round(Number(amountAed) * 100);
  const commissionAmountMinor = Math.round(grossAmountMinor * (Number(commissionPercent) / 100));

  let paymentIntent;
  try {
    paymentIntent = await stripe.paymentIntents.create(
      {
        amount: grossAmountMinor,
        currency: 'aed',
        automatic_payment_methods: { enabled: true },
        ...(commissionAmountMinor > 0 ? { application_fee_amount: commissionAmountMinor } : {}),
        description,
        metadata: {
          ...metadata,
          appointmentId,
          patientId,
          hospitalId,
          doctorId,
          consultationType,
          commissionAmount: String(commissionAmountMinor / 100),
          paymentFlow: 'PAYMENT_INTENT',
        },
      },
      { stripeAccount: stripeAccountId }
    );
  } catch (err) {
    console.error('[checkout/intent] Stripe PaymentIntent creation failed:', err.message);
    return res.status(502).json({ success: false, message: 'Could not create the payment intent.' });
  }

  await prisma.transaction.updateMany({
    where: { appointmentId, status: 'PENDING' },
    data: { status: 'FAILED' },
  });

  await prisma.transaction.create({
    data: {
      appointmentId,
      patientId,
      patientName: patientName || null,
      patientEmail: patientEmail || null,
      hospitalId,
      hospitalName: hospitalName || null,
      doctorId,
      doctorName: doctorName || null,
      doctorSpecialty: doctorSpecialty || null,
      consultationType,
      grossAmount: Number(amountAed),
      commissionAmount: commissionAmountMinor / 100,
      currency: 'aed',
      status: 'PENDING',
      paymentFlow: 'PAYMENT_INTENT',
      ...(insuranceVerificationId ? { insuranceVerificationId } : {}),
      policySnapshot,
      stripePaymentIntentId: paymentIntent.id,
      stripeConnectedAccountId: stripeAccountId,
    },
  });

  return res.status(201).json({
    success: true,
    data: {
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      stripeAccountId,
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
      appointmentId,
      amount: Number(amountAed),
      currency: 'AED',
      paymentFlow: 'PAYMENT_INTENT',
      ...extraResponse,
    },
  });
}

// consultationType → profile-service fee field. CHAT has no fee field defined
// anywhere in the platform yet (Doctor model only has videoConsultationFee,
// phoneConsultationFee, followUpFee) — reject it explicitly rather than
// guessing a price, so we never charge the wrong amount for an unpriced type.
const FEE_FIELD_BY_TYPE = {
  VIDEO: 'videoConsultationFee',
  AUDIO: 'phoneConsultationFee',
};

async function createCheckoutSession(req, res) {
  const patientId = req.headers['x-user-id'];
  const userRole = req.headers['x-user-role'];
  if (!patientId || userRole !== 'PATIENT') {
    return res.status(403).json({ success: false, message: 'Only an authenticated patient can start a checkout.' });
  }

  const { doctorId, hospitalId, slotId, consultationType, familyMemberId, reason, notes, patientId: clientPatientId } = req.body;
  if (!doctorId || !hospitalId || !slotId || !consultationType) {
    return res.status(400).json({ success: false, message: 'doctorId, hospitalId, slotId, and consultationType are required.' });
  }

  // Resolve the patient profile ID so appointment.patientId matches what the patient frontend queries (profile.id)
  let resolvedPatientId = clientPatientId || patientId;
  let resolvedPatientName = null;
  let resolvedPatientEmail = null;
  try {
    const pRes = await axios.get(`${PROFILE_URL}/api/patients/me`, {
      headers: {
        'x-user-id': patientId,
        'x-user-role': userRole,
        Authorization: req.headers.authorization || '',
      },
      timeout: 5000,
    });
    if (pRes.data?.data) {
      if (pRes.data.data.id) resolvedPatientId = pRes.data.data.id;
      resolvedPatientName = [pRes.data.data.firstName, pRes.data.data.lastName].filter(Boolean).join(' ') || null;
      resolvedPatientEmail = pRes.data.data.email || null;
    }
  } catch (err) {
    console.warn('[checkout] Could not resolve patient profile:', err.message);
  }

  const feeField = FEE_FIELD_BY_TYPE[consultationType];
  if (!feeField) {
    return res.status(422).json({
      success: false,
      message: `Payment for consultationType "${consultationType}" is not supported yet — no fee is configured for it.`,
    });
  }

  // 1. Lock the slot briefly to prevent a race while we do the pre-checks below.
  //    appointment-service's create() already unlocks it once the appointment
  //    row exists (step 4), so this lock only needs to cover this handler's
  //    short pre-check window, not the whole Stripe checkout duration — the
  //    slot's own status flips to BOOKED once the appointment is created,
  //    and that (not the lock) is what actually prevents double-booking while
  //    the patient is on Stripe's page.
  try {
    await axios.post(`${APPOINTMENT_URL}/api/slots/${slotId}/lock`, { lockedBy: resolvedPatientId, expiresInMinutes: 5 });
  } catch (err) {
    if (err?.response?.status === 409) {
      return res.status(409).json({ success: false, message: 'This slot is currently being booked by someone else. Please try again shortly.' });
    }
    if (err?.response?.status === 404) {
      return res.status(404).json({ success: false, message: 'Slot not found.' });
    }
    console.error('[checkout] Failed to lock slot:', err?.response?.data || err.message);
    return res.status(502).json({ success: false, message: 'Could not reserve the slot.' });
  }

  const releaseLockAndFail = async (status, message) => {
    await axios.post(`${APPOINTMENT_URL}/api/slots/${slotId}/unlock`).catch(() => {});
    return res.status(status).json({ success: false, message });
  };

  // 2. Doctor fee (server-computed — never trust a client-supplied amount).
  let doctor;
  try {
    const r = await axios.get(`${PROFILE_URL}/api/doctors/${doctorId}`);
    doctor = r.data?.data || r.data;
  } catch (err) {
    if (err?.response?.status === 404) return releaseLockAndFail(404, 'Doctor not found.');
    console.error('[checkout] Failed to fetch doctor:', err?.response?.data || err.message);
    return releaseLockAndFail(502, 'Could not fetch doctor details.');
  }
  const fee = doctor?.[feeField];
  if (fee == null) {
    return releaseLockAndFail(422, `Doctor has no ${feeField} configured.`);
  }

  // 3. Hospital must be able to accept charges.
  let hospital;
  try {
    const r = await axios.get(`${SUPER_ADMIN_URL}/api/super-admins/hospital/${hospitalId}`, { headers: internalHeaders() });
    hospital = r.data?.data || r.data;
  } catch (err) {
    if (err?.response?.status === 404) return releaseLockAndFail(404, 'Hospital not found.');
    console.error('[checkout] Failed to fetch hospital:', err?.response?.data || err.message);
    return releaseLockAndFail(502, 'Could not fetch hospital details.');
  }
  if (!hospital?.stripeChargesEnabled || !hospital?.stripeAccountId) {
    return releaseLockAndFail(422, 'This hospital is not yet able to accept payments.');
  }

  // 4. Commission rate for this hospital.
  let commission;
  try {
    const r = await axios.get(`${SUPER_ADMIN_URL}/internal/hospital/${hospitalId}/commission-rate`, { headers: internalHeaders() });
    commission = r.data?.data;
  } catch (err) {
    if (err?.response?.status === 404) return releaseLockAndFail(422, 'This hospital has no commission terms configured.');
    console.error('[checkout] Failed to fetch commission rate:', err?.response?.data || err.message);
    return releaseLockAndFail(502, 'Could not fetch commission terms.');
  }

  const grossAmountMinor = Math.round(Number(fee) * 100);
  const commissionAmountMinor = Math.round(grossAmountMinor * (Number(commission.platformCommission) / 100));

  // Extract immutable Bucket 2 policy snapshot for this booking
  const policySnapshot = {
    paymentMode: 'CARD',
    policyVersion: hospital.refundPolicyVersion || '1.0.0-DEFAULT',
    freeCancellationHours: hospital.cancellationCutoffHours != null ? Number(hospital.cancellationCutoffHours) : 4,
    lateCancellationFeePercent: hospital.lateCancellationFeePercent != null ? Number(hospital.lateCancellationFeePercent) : 50,
    nearTimeNoShowHours: hospital.nearTimeNoShowHours != null ? Number(hospital.nearTimeNoShowHours) : 1,
    patientGraceMinutes: hospital.patientGraceMinutes != null ? Number(hospital.patientGraceMinutes) : 10,
    doctorGraceMinutes: hospital.doctorGraceMinutes != null ? Number(hospital.doctorGraceMinutes) : 10,
    displayedSummary: `Free cancellation up to ${hospital.cancellationCutoffHours ?? 4} hours before appointment. Late cancellation fee of ${hospital.lateCancellationFeePercent ?? 50}% inside ${hospital.cancellationCutoffHours ?? 4} hours. Non-refundable within ${hospital.nearTimeNoShowHours ?? 1} hour.`,
    capturedAt: new Date().toISOString(),
  };

  // 5. Create the PENDING appointment. Reuses the existing public create
  //    endpoint on purpose — omitting status/paymentStatus from the body
  //    makes it default to PENDING/PENDING (see appointment.service.js
  //    create()), and this endpoint already has the slot-conflict +
  //    lock-ownership checks we need, so there's no reason to duplicate them.
  let appointment;
  try {
    const r = await axios.post(`${APPOINTMENT_URL}/api/appointments`, {
      patientId: resolvedPatientId, doctorId, hospitalId, slotId, consultationType, familyMemberId, reason, notes, policySnapshot,
    });
    appointment = r.data?.data || r.data;
  } catch (err) {
    console.error('[checkout] Failed to create pending appointment:', err?.response?.data || err.message);
    return releaseLockAndFail(err?.response?.status === 409 ? 409 : 502, err?.response?.data?.message || 'Could not create the appointment.');
  }

  // 6. Create the Stripe Checkout Session on the hospital's connected account
  //    (Direct Charges with Standard Connected Accounts).
  //    Stripe confirmed on Sept 10, 2026: Standard Connected Accounts + Direct Charges
  //    is the officially supported model for UAE platforms and UAE hospitals/clinics.
  //    Funds go directly to the hospital (Merchant of Record), bypassing DoctorNow's balance.
  let session;
  try {
    session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        payment_method_types: ['card'],
        line_items: [{
          price_data: {
            currency: 'aed',
            unit_amount: grossAmountMinor,
            product_data: { name: `Consultation — ${consultationType}` },
          },
          quantity: 1,
        }],
        metadata: { appointmentId: appointment.id, patientId: resolvedPatientId, hospitalId, doctorId, slotId },
        // Append appointmentId to the configured success URL per-session, so the
        // patient frontend knows which appointment to poll for confirmation
        // without needing a new "look up by session id" endpoint.
        success_url: `${process.env.PATIENT_APP_CHECKOUT_SUCCESS_URL}&appointmentId=${appointment.id}`,
        cancel_url: process.env.PATIENT_APP_CHECKOUT_CANCEL_URL,
        expires_at: Math.floor(Date.now() / 1000) + 35 * 60,
      },
      {
        stripeAccount: hospital.stripeAccountId,
      }
    );
  } catch (err) {
    console.error('[checkout] Stripe session creation failed:', err.message);
    // The appointment already exists as PENDING — cancel it and free the slot
    // rather than leaving an orphaned PENDING appointment with no checkout.
    await axios.patch(`${APPOINTMENT_URL}/api/appointments/internal/${appointment.id}/payment-outcome`,
      { outcome: 'FAILED' }, { headers: internalHeaders() }).catch(() => {});
    return res.status(502).json({ success: false, message: 'Could not create the checkout session.' });
  }

  // 7. Ledger row with snapshot context for fast decoupled querying
  const doctorName = doctor?.fullName
    || [doctor?.user?.firstName, doctor?.user?.lastName].filter(Boolean).join(' ')
    || doctor?.name
    || (doctor?.firstName ? `${doctor.firstName} ${doctor.lastName || ''}`.trim() : null)
    || null;
  const doctorSpecialty = doctor?.primarySpecialization || doctor?.specialization || doctor?.specialty || null;
  const hospitalName = hospital?.officialName || hospital?.name || null;

  // Supersede any earlier abandoned PENDING checkout transactions for this appointment
  await prisma.transaction.updateMany({
    where: { appointmentId: appointment.id, status: 'PENDING' },
    data: { status: 'FAILED' },
  });

  await prisma.transaction.create({
    data: {
      appointmentId: appointment.id,
      patientId: resolvedPatientId,
      patientName: resolvedPatientName,
      patientEmail: resolvedPatientEmail,
      hospitalId,
      doctorId,
      doctorName,
      doctorSpecialty,
      hospitalName,
      consultationType,
      grossAmount: fee,
      commissionAmount: commissionAmountMinor / 100,
      currency: 'aed',
      status: 'PENDING',
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id,
      stripeConnectedAccountId: hospital.stripeAccountId,
      paymentFlow: 'CHECKOUT_URL',
      policySnapshot,
    },
  });

  return res.status(201).json({
    success: true,
    data: { checkoutUrl: session.url, appointmentId: appointment.id, paymentFlow: 'CHECKOUT_URL' },
  });
}

/**
 * POST /api/payments/stripe/payment-intents
 * Mobile App / In-App Stripe Elements direct charge flow.
 * Creates a PaymentIntent on the hospital's connected Stripe account and returns clientSecret.
 */
async function createPaymentIntent(req, res) {
  const patientId = req.headers['x-user-id'];
  const userRole = req.headers['x-user-role'];
  if (!patientId || userRole !== 'PATIENT') {
    return res.status(403).json({ success: false, message: 'Only an authenticated patient can initiate a payment intent.' });
  }

  const {
    verificationId,
    appointmentId,
    doctorId,
    hospitalId,
    slotId,
    consultationType,
    familyMemberId,
    reason,
    notes,
    patientId: clientPatientId,
  } = req.body;

  // ── Mode A: Pay by Insurance Co-Pay (existing verificationId) ───────────────
  if (verificationId) {
    const verification = await prisma.insuranceVerification.findUnique({ where: { id: verificationId } });
    if (!verification) {
      return res.status(404).json({ success: false, message: 'Insurance verification not found.' });
    }
    const resolvedPatientId = await resolvePatientProfileId({
      userId: patientId,
      userRole,
      authorization: req.headers.authorization || '',
    });
    if (verification.patientId !== resolvedPatientId && verification.patientId !== patientId) {
      return res.status(403).json({ success: false, message: 'Forbidden: verification belongs to another patient.' });
    }
    if (!['COVERED_NO_AUTH_REQUIRED', 'APPROVED'].includes(verification.status)) {
      return res.status(422).json({
        success: false,
        message: `Insurance verification is currently "${verification.status}" and is not ready for co-pay payment.`,
      });
    }
    const patientShare = Number(verification.patientShareAmount || 0);
    if (patientShare <= 0) {
      return res.status(400).json({
        success: false,
        message: 'No patient share payment is required (patientShareAmount is 0 AED).',
      });
    }

    const { hospital, commissionPercent, error } = await fetchHospitalAndCommission(verification.hospitalId);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    return createPaymentIntentForExistingBooking({
      res,
      appointmentId: verification.appointmentId,
      patientId: verification.patientId,
      patientName: verification.patientName,
      hospitalId: verification.hospitalId,
      hospitalName: verification.hospitalName,
      doctorId: verification.doctorId,
      doctorName: verification.doctorName,
      doctorSpecialty: verification.doctorSpecialty,
      consultationType: verification.consultationType,
      amountAed: patientShare,
      commissionPercent,
      stripeAccountId: hospital.stripeAccountId,
      description: `Insurance Co-Pay — ${verification.consultationType}`,
      metadata: {
        slotId: verification.slotId,
        insuranceVerificationId: verification.id,
        paymentMode: 'INSURANCE',
      },
      insuranceVerificationId: verification.id,
      policySnapshot: {
        paymentMode: 'INSURANCE',
        insuranceVerificationId: verification.id,
        authorizationRefId: verification.authorizationRefId,
        coveredAmount: verification.coveredAmount != null ? Number(verification.coveredAmount) : null,
        patientShareAmount: patientShare,
      },
      extraResponse: {
        verificationId: verification.id,
        paymentMode: 'INSURANCE',
      },
    });
  }

  // ── Mode B: Pay Later / Existing Unpaid Appointment (appointmentId) ─────────
  if (appointmentId) {
    let appointment;
    try {
      const r = await axios.get(`${APPOINTMENT_URL}/api/appointments/${appointmentId}`, { timeout: 5000 });
      appointment = r.data?.data || r.data;
    } catch (err) {
      if (err?.response?.status === 404) {
        return res.status(404).json({ success: false, message: 'Appointment not found.' });
      }
      return res.status(502).json({ success: false, message: 'Could not fetch appointment details.' });
    }

    const resolvedPatientId = await resolvePatientProfileId({
      userId: patientId,
      userRole,
      authorization: req.headers.authorization || '',
    });
    if (appointment.patientId !== resolvedPatientId && appointment.patientId !== patientId) {
      return res.status(403).json({ success: false, message: 'Forbidden: appointment belongs to another patient.' });
    }
    if (appointment.status === 'CANCELLED') {
      return res.status(409).json({ success: false, message: 'This appointment has been cancelled.' });
    }
    if (appointment.paymentStatus === 'PAID') {
      return res.status(400).json({ success: false, message: 'This appointment is already paid.' });
    }

    const feeField = FEE_FIELD_BY_TYPE[appointment.consultationType];
    if (!feeField) {
      return res.status(422).json({
        success: false,
        message: `Payment for consultationType "${appointment.consultationType}" is not supported.`,
      });
    }

    let doctor;
    try {
      const r = await axios.get(`${PROFILE_URL}/api/doctors/${appointment.doctorId}`, { timeout: 5000 });
      doctor = r.data?.data || r.data;
    } catch (err) {
      return res.status(502).json({ success: false, message: 'Could not fetch doctor details.' });
    }
    const fee = doctor?.[feeField];
    if (fee == null) {
      return res.status(422).json({ success: false, message: `Doctor has no ${feeField} configured.` });
    }

    const { hospital, commissionPercent, error } = await fetchHospitalAndCommission(appointment.hospitalId);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const paymentMode = appointment.policySnapshot?.paymentMode || 'PAY_LATER';
    const doctorName = doctor?.fullName
      || [doctor?.user?.firstName, doctor?.user?.lastName].filter(Boolean).join(' ')
      || doctor?.name
      || null;

    return createPaymentIntentForExistingBooking({
      res,
      appointmentId: appointment.id,
      patientId: appointment.patientId,
      hospitalId: appointment.hospitalId,
      hospitalName: hospital?.officialName || hospital?.name || null,
      doctorId: appointment.doctorId,
      doctorName,
      doctorSpecialty: doctor?.primarySpecialization || doctor?.specialization || null,
      consultationType: appointment.consultationType,
      amountAed: fee,
      commissionPercent,
      stripeAccountId: hospital.stripeAccountId,
      description: `Consultation — ${appointment.consultationType} with Dr. ${doctorName || 'Doctor'}`,
      metadata: {
        slotId: appointment.slotId,
        paymentMode,
      },
      policySnapshot: {
        ...(appointment.policySnapshot && typeof appointment.policySnapshot === 'object' ? appointment.policySnapshot : {}),
        paymentMode,
      },
      extraResponse: { paymentMode },
    });
  }

  // ── Mode C: New Direct Card Booking ─────────────────────────────────────────
  if (!doctorId || !hospitalId || !slotId || !consultationType) {
    return res.status(400).json({ success: false, message: 'doctorId, hospitalId, slotId, and consultationType are required.' });
  }

  // Resolve the patient profile ID so appointment.patientId matches what the patient frontend queries (profile.id)
  let resolvedPatientId = clientPatientId || patientId;
  let resolvedPatientName = null;
  let resolvedPatientEmail = null;
  try {
    const pRes = await axios.get(`${PROFILE_URL}/api/patients/me`, {
      headers: {
        'x-user-id': patientId,
        'x-user-role': userRole,
        Authorization: req.headers.authorization || '',
      },
      timeout: 5000,
    });
    if (pRes.data?.data) {
      if (pRes.data.data.id) resolvedPatientId = pRes.data.data.id;
      resolvedPatientName = [pRes.data.data.firstName, pRes.data.data.lastName].filter(Boolean).join(' ') || null;
      resolvedPatientEmail = pRes.data.data.email || null;
    }
  } catch (err) {
    console.warn('[checkout/intent] Could not resolve patient profile:', err.message);
  }

  const feeField = FEE_FIELD_BY_TYPE[consultationType];
  if (!feeField) {
    return res.status(422).json({
      success: false,
      message: `Payment for consultationType "${consultationType}" is not supported yet — no fee is configured for it.`,
    });
  }

  // 1. Lock the slot briefly
  try {
    await axios.post(`${APPOINTMENT_URL}/api/slots/${slotId}/lock`, { lockedBy: resolvedPatientId, expiresInMinutes: 5 });
  } catch (err) {
    if (err?.response?.status === 409) {
      return res.status(409).json({ success: false, message: 'This slot is currently being booked by someone else. Please try again shortly.' });
    }
    if (err?.response?.status === 404) {
      return res.status(404).json({ success: false, message: 'Slot not found.' });
    }
    console.error('[checkout/intent] Failed to lock slot:', err?.response?.data || err.message);
    return res.status(502).json({ success: false, message: 'Could not reserve the slot.' });
  }

  const releaseLockAndFail = async (status, message) => {
    await axios.post(`${APPOINTMENT_URL}/api/slots/${slotId}/unlock`).catch(() => {});
    return res.status(status).json({ success: false, message });
  };

  // 2. Doctor fee
  let doctor;
  try {
    const r = await axios.get(`${PROFILE_URL}/api/doctors/${doctorId}`);
    doctor = r.data?.data || r.data;
  } catch (err) {
    if (err?.response?.status === 404) return releaseLockAndFail(404, 'Doctor not found.');
    console.error('[checkout/intent] Failed to fetch doctor:', err?.response?.data || err.message);
    return releaseLockAndFail(502, 'Could not fetch doctor details.');
  }
  const fee = doctor?.[feeField];
  if (fee == null) {
    return releaseLockAndFail(422, `Doctor has no ${feeField} configured.`);
  }

  // 3. Hospital Stripe readiness
  let hospital;
  try {
    const r = await axios.get(`${SUPER_ADMIN_URL}/api/super-admins/hospital/${hospitalId}`, { headers: internalHeaders() });
    hospital = r.data?.data || r.data;
  } catch (err) {
    if (err?.response?.status === 404) return releaseLockAndFail(404, 'Hospital not found.');
    console.error('[checkout/intent] Failed to fetch hospital:', err?.response?.data || err.message);
    return releaseLockAndFail(502, 'Could not fetch hospital details.');
  }
  if (!hospital?.stripeChargesEnabled || !hospital?.stripeAccountId) {
    return releaseLockAndFail(422, 'This hospital is not yet able to accept payments.');
  }

  // 4. Commission rate
  let commission;
  try {
    const r = await axios.get(`${SUPER_ADMIN_URL}/internal/hospital/${hospitalId}/commission-rate`, { headers: internalHeaders() });
    commission = r.data?.data;
  } catch (err) {
    if (err?.response?.status === 404) return releaseLockAndFail(422, 'This hospital has no commission terms configured.');
    console.error('[checkout/intent] Failed to fetch commission rate:', err?.response?.data || err.message);
    return releaseLockAndFail(502, 'Could not fetch commission terms.');
  }

  const grossAmountMinor = Math.round(Number(fee) * 100);
  const commissionAmountMinor = Math.round(grossAmountMinor * (Number(commission.platformCommission) / 100));

  // Extract immutable Bucket 2 policy snapshot for this booking
  const policySnapshot = {
    paymentMode: 'CARD',
    policyVersion: hospital.refundPolicyVersion || '1.0.0-DEFAULT',
    freeCancellationHours: hospital.cancellationCutoffHours != null ? Number(hospital.cancellationCutoffHours) : 4,
    lateCancellationFeePercent: hospital.lateCancellationFeePercent != null ? Number(hospital.lateCancellationFeePercent) : 50,
    nearTimeNoShowHours: hospital.nearTimeNoShowHours != null ? Number(hospital.nearTimeNoShowHours) : 1,
    patientGraceMinutes: hospital.patientGraceMinutes != null ? Number(hospital.patientGraceMinutes) : 10,
    doctorGraceMinutes: hospital.doctorGraceMinutes != null ? Number(hospital.doctorGraceMinutes) : 10,
    displayedSummary: `Free cancellation up to ${hospital.cancellationCutoffHours ?? 4} hours before appointment. Late cancellation fee of ${hospital.lateCancellationFeePercent ?? 50}% inside ${hospital.cancellationCutoffHours ?? 4} hours. Non-refundable within ${hospital.nearTimeNoShowHours ?? 1} hour.`,
    capturedAt: new Date().toISOString(),
  };

  // 5. Create PENDING appointment
  let appointment;
  try {
    const r = await axios.post(`${APPOINTMENT_URL}/api/appointments`, {
      patientId: resolvedPatientId, doctorId, hospitalId, slotId, consultationType, familyMemberId, reason, notes, policySnapshot,
    });
    appointment = r.data?.data || r.data;
  } catch (err) {
    console.error('[checkout/intent] Failed to create pending appointment:', err?.response?.data || err.message);
    return releaseLockAndFail(err?.response?.status === 409 ? 409 : 502, err?.response?.data?.message || 'Could not create the appointment.');
  }

  // 6. Create Stripe PaymentIntent directly on the hospital's connected account (Direct Charge)
  const doctorName = doctor?.fullName
    || [doctor?.user?.firstName, doctor?.user?.lastName].filter(Boolean).join(' ')
    || doctor?.name
    || (doctor?.firstName ? `${doctor.firstName} ${doctor.lastName || ''}`.trim() : null)
    || null;
  const doctorSpecialty = doctor?.primarySpecialization || doctor?.specialization || doctor?.specialty || null;
  const hospitalName = hospital?.officialName || hospital?.name || null;

  let paymentIntent;
  try {
    paymentIntent = await stripe.paymentIntents.create(
      {
        amount: grossAmountMinor,
        currency: 'aed',
        automatic_payment_methods: { enabled: true },
        description: `Consultation — ${consultationType} with Dr. ${doctorName || 'Doctor'}`,
        metadata: {
          appointmentId: appointment.id,
          patientId: resolvedPatientId,
          hospitalId,
          doctorId,
          slotId,
          consultationType,
          commissionAmount: String(commissionAmountMinor / 100),
          paymentFlow: 'PAYMENT_INTENT',
        },
      },
      {
        stripeAccount: hospital.stripeAccountId,
      }
    );
  } catch (err) {
    console.error('[checkout/intent] Stripe PaymentIntent creation failed:', err.message);
    await axios.patch(`${APPOINTMENT_URL}/api/appointments/internal/${appointment.id}/payment-outcome`,
      { outcome: 'FAILED' }, { headers: internalHeaders() }).catch(() => {});
    return res.status(502).json({ success: false, message: 'Could not create the payment intent.' });
  }

  // 7. Ledger row with snapshot context and paymentFlow: 'PAYMENT_INTENT'
  // Supersede any earlier abandoned PENDING checkout transactions for this appointment
  await prisma.transaction.updateMany({
    where: { appointmentId: appointment.id, status: 'PENDING' },
    data: { status: 'FAILED' },
  });

  await prisma.transaction.create({
    data: {
      appointmentId: appointment.id,
      patientId: resolvedPatientId,
      patientName: resolvedPatientName,
      patientEmail: resolvedPatientEmail,
      hospitalId,
      doctorId,
      doctorName,
      doctorSpecialty,
      hospitalName,
      consultationType,
      grossAmount: fee,
      commissionAmount: commissionAmountMinor / 100,
      currency: 'aed',
      status: 'PENDING',
      paymentFlow: 'PAYMENT_INTENT',
      policySnapshot,
      stripePaymentIntentId: paymentIntent.id,
      stripeConnectedAccountId: hospital.stripeAccountId,
    },
  });

  return res.status(201).json({
    success: true,
    data: {
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      stripeAccountId: hospital.stripeAccountId,
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
      appointmentId: appointment.id,
      amount: Number(fee),
      currency: 'AED',
      paymentFlow: 'PAYMENT_INTENT',
    },
  });
}

/**
 * POST /api/payments/stripe/insurance-copay-checkout
 * Patient pays the hospital-confirmed patient share (copay/deductible) after
 * insurance verification reaches COVERED_NO_AUTH_REQUIRED or APPROVED.
 */
async function createInsuranceCopayCheckout(req, res) {
  const patientId = req.headers['x-user-id'];
  const userRole = req.headers['x-user-role'];
  if (!patientId || userRole !== 'PATIENT') {
    return res.status(403).json({ success: false, message: 'Only an authenticated patient can start a co-pay checkout.' });
  }

  const { verificationId } = req.body;
  if (!verificationId) {
    return res.status(400).json({ success: false, message: 'verificationId is required.' });
  }

  const verification = await prisma.insuranceVerification.findUnique({ where: { id: verificationId } });
  if (!verification) {
    return res.status(404).json({ success: false, message: 'Insurance verification not found.' });
  }
  const resolvedPatientId = await resolvePatientProfileId({
    userId: patientId,
    userRole,
    authorization: req.headers.authorization || '',
  });
  if (verification.patientId !== resolvedPatientId && verification.patientId !== patientId) {
    return res.status(403).json({ success: false, message: 'Forbidden: verification belongs to another patient.' });
  }
  if (!['COVERED_NO_AUTH_REQUIRED', 'APPROVED'].includes(verification.status)) {
    return res.status(422).json({
      success: false,
      message: `Insurance verification is currently "${verification.status}" and is not ready for co-pay payment.`,
    });
  }

  const patientShare = Number(verification.patientShareAmount || 0);
  if (patientShare <= 0) {
    return res.status(400).json({
      success: false,
      message: 'No patient share payment is required (patientShareAmount is 0 AED).',
    });
  }

  let hospital;
  try {
    const r = await axios.get(`${SUPER_ADMIN_URL}/api/super-admins/hospital/${verification.hospitalId}`, {
      headers: internalHeaders(),
    });
    hospital = r.data?.data || r.data;
  } catch (err) {
    return res.status(502).json({ success: false, message: 'Could not fetch hospital details.' });
  }
  if (!hospital?.stripeChargesEnabled || !hospital?.stripeAccountId) {
    return res.status(422).json({ success: false, message: 'This hospital is not yet able to accept payments.' });
  }

  let commissionPercent = 0;
  try {
    const r = await axios.get(`${SUPER_ADMIN_URL}/internal/hospital/${verification.hospitalId}/commission-rate`, {
      headers: internalHeaders(),
    });
    commissionPercent = Number(r.data?.data?.platformCommission || 0);
  } catch (err) {
    return res.status(502).json({ success: false, message: 'Could not fetch commission terms.' });
  }

  const grossAmountMinor = Math.round(patientShare * 100);
  const commissionAmountMinor = Math.round(grossAmountMinor * (commissionPercent / 100));

  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'aed',
          unit_amount: grossAmountMinor,
          product_data: { name: `Insurance Co-Pay — ${verification.consultationType}` },
        },
        quantity: 1,
      }],
      payment_intent_data: {
        application_fee_amount: commissionAmountMinor,
        metadata: {
          appointmentId: verification.appointmentId,
          patientId: verification.patientId,
          hospitalId: verification.hospitalId,
          doctorId: verification.doctorId,
          slotId: verification.slotId,
          insuranceVerificationId: verification.id,
        },
      },
      metadata: {
        appointmentId: verification.appointmentId,
        patientId: verification.patientId,
        hospitalId: verification.hospitalId,
        doctorId: verification.doctorId,
        slotId: verification.slotId,
        insuranceVerificationId: verification.id,
      },
      success_url: `${process.env.PATIENT_APP_CHECKOUT_SUCCESS_URL}&appointmentId=${verification.appointmentId}`,
      cancel_url: process.env.PATIENT_APP_CHECKOUT_CANCEL_URL,
      expires_at: Math.floor(Date.now() / 1000) + 35 * 60,
    },
    { stripeAccount: hospital.stripeAccountId }
  );

  // Supersede any earlier abandoned PENDING checkout transactions for this appointment
  await prisma.transaction.updateMany({
    where: { appointmentId: verification.appointmentId, status: 'PENDING' },
    data: { status: 'FAILED' },
  });

  await prisma.transaction.create({
    data: {
      appointmentId: verification.appointmentId,
      patientId: verification.patientId,
      patientName: verification.patientName,
      hospitalId: verification.hospitalId,
      hospitalName: verification.hospitalName,
      doctorId: verification.doctorId,
      doctorName: verification.doctorName,
      doctorSpecialty: verification.doctorSpecialty,
      consultationType: verification.consultationType,
      grossAmount: patientShare,
      commissionAmount: commissionAmountMinor / 100,
      currency: 'aed',
      status: 'PENDING',
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id,
      stripeConnectedAccountId: hospital.stripeAccountId,
      paymentFlow: 'CHECKOUT_URL',
      insuranceVerificationId: verification.id,
      policySnapshot: {
        paymentMode: 'INSURANCE',
        insuranceVerificationId: verification.id,
        authorizationRefId: verification.authorizationRefId,
        coveredAmount: verification.coveredAmount != null ? Number(verification.coveredAmount) : null,
        patientShareAmount: patientShare,
      },
    },
  });

  return res.status(201).json({
    success: true,
    data: {
      checkoutUrl: session.url,
      appointmentId: verification.appointmentId,
      verificationId: verification.id,
      patientShareAmount: patientShare,
      paymentFlow: 'CHECKOUT_URL',
    },
  });
}

/**
 * POST /api/payments/stripe/appointment-checkout
 * Creates a Stripe Checkout session for an existing PENDING appointment (e.g., Pay Later flow).
 * Once paid, Stripe's webhook confirms the appointment and marks the BLOCKED slot as BOOKED.
 */
async function createAppointmentCheckout(req, res) {
  const patientId = req.headers['x-user-id'];
  const userRole = req.headers['x-user-role'];
  if (!patientId || userRole !== 'PATIENT') {
    return res.status(403).json({ success: false, message: 'Only an authenticated patient can start checkout.' });
  }

  const { appointmentId } = req.body;
  if (!appointmentId) {
    return res.status(400).json({ success: false, message: 'appointmentId is required.' });
  }

  let appointment;
  try {
    const r = await axios.get(`${APPOINTMENT_URL}/api/appointments/${appointmentId}`, { timeout: 5000 });
    appointment = r.data?.data || r.data;
  } catch (err) {
    if (err?.response?.status === 404) {
      return res.status(404).json({ success: false, message: 'Appointment not found.' });
    }
    return res.status(502).json({ success: false, message: 'Could not fetch appointment details.' });
  }

  const resolvedPatientId = await resolvePatientProfileId({
    userId: patientId,
    userRole,
    authorization: req.headers.authorization || '',
  });
  if (appointment.patientId !== resolvedPatientId && appointment.patientId !== patientId) {
    return res.status(403).json({ success: false, message: 'Forbidden: appointment belongs to another patient.' });
  }
  if (appointment.status === 'CANCELLED') {
    return res.status(409).json({ success: false, message: 'This appointment has been cancelled.' });
  }
  if (appointment.paymentStatus === 'PAID') {
    return res.status(400).json({ success: false, message: 'This appointment is already paid.' });
  }

  const feeField = FEE_FIELD_BY_TYPE[appointment.consultationType];
  if (!feeField) {
    return res.status(422).json({
      success: false,
      message: `Payment for consultationType "${appointment.consultationType}" is not supported.`,
    });
  }

  let doctor;
  try {
    const r = await axios.get(`${PROFILE_URL}/api/doctors/${appointment.doctorId}`, { timeout: 5000 });
    doctor = r.data?.data || r.data;
  } catch (err) {
    return res.status(502).json({ success: false, message: 'Could not fetch doctor details.' });
  }
  const fee = doctor?.[feeField];
  if (fee == null) {
    return res.status(422).json({ success: false, message: `Doctor has no ${feeField} configured.` });
  }

  let hospital;
  try {
    const r = await axios.get(`${SUPER_ADMIN_URL}/api/super-admins/hospital/${appointment.hospitalId}`, {
      headers: internalHeaders(),
      timeout: 5000,
    });
    hospital = r.data?.data || r.data;
  } catch (err) {
    return res.status(502).json({ success: false, message: 'Could not fetch hospital details.' });
  }
  if (!hospital?.stripeChargesEnabled || !hospital?.stripeAccountId) {
    return res.status(422).json({ success: false, message: 'This hospital is not yet able to accept payments.' });
  }

  let commissionPercent = 0;
  try {
    const r = await axios.get(`${SUPER_ADMIN_URL}/internal/hospital/${appointment.hospitalId}/commission-rate`, {
      headers: internalHeaders(),
      timeout: 5000,
    });
    commissionPercent = Number(r.data?.data?.platformCommission || 0);
  } catch (err) {
    return res.status(502).json({ success: false, message: 'Could not fetch commission terms.' });
  }

  const grossAmountMinor = Math.round(Number(fee) * 100);
  const commissionAmountMinor = Math.round(grossAmountMinor * (commissionPercent / 100));
  const paymentMode = appointment.policySnapshot?.paymentMode || 'PAY_LATER';

  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'aed',
          unit_amount: grossAmountMinor,
          product_data: { name: `Consultation — ${appointment.consultationType}` },
        },
        quantity: 1,
      }],
      payment_intent_data: {
        application_fee_amount: commissionAmountMinor,
        metadata: {
          appointmentId: appointment.id,
          patientId: appointment.patientId,
          hospitalId: appointment.hospitalId,
          doctorId: appointment.doctorId,
          slotId: appointment.slotId,
          paymentMode,
        },
      },
      metadata: {
        appointmentId: appointment.id,
        patientId: appointment.patientId,
        hospitalId: appointment.hospitalId,
        doctorId: appointment.doctorId,
        slotId: appointment.slotId,
        paymentMode,
      },
      success_url: `${process.env.PATIENT_APP_CHECKOUT_SUCCESS_URL}&appointmentId=${appointment.id}`,
      cancel_url: process.env.PATIENT_APP_CHECKOUT_CANCEL_URL,
      expires_at: Math.floor(Date.now() / 1000) + 35 * 60,
    },
    { stripeAccount: hospital.stripeAccountId }
  );

  await prisma.transaction.updateMany({
    where: { appointmentId: appointment.id, status: 'PENDING' },
    data: { status: 'FAILED' },
  });

  const doctorName = doctor?.fullName
    || [doctor?.user?.firstName, doctor?.user?.lastName].filter(Boolean).join(' ')
    || doctor?.name
    || null;

  await prisma.transaction.create({
    data: {
      appointmentId: appointment.id,
      patientId: appointment.patientId,
      hospitalId: appointment.hospitalId,
      hospitalName: hospital?.officialName || hospital?.name || null,
      doctorId: appointment.doctorId,
      doctorName,
      doctorSpecialty: doctor?.primarySpecialization || doctor?.specialization || null,
      consultationType: appointment.consultationType,
      grossAmount: fee,
      commissionAmount: commissionAmountMinor / 100,
      currency: 'aed',
      status: 'PENDING',
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id,
      stripeConnectedAccountId: hospital.stripeAccountId,
      paymentFlow: 'CHECKOUT_URL',
      policySnapshot: {
        ...(appointment.policySnapshot && typeof appointment.policySnapshot === 'object' ? appointment.policySnapshot : {}),
        paymentMode,
      },
    },
  });

  return res.status(201).json({
    success: true,
    data: {
      checkoutUrl: session.url,
      appointmentId: appointment.id,
      paymentMode,
      paymentFlow: 'CHECKOUT_URL',
    },
  });
}

module.exports = {
  createCheckoutSession,
  createPaymentIntent,
  createInsuranceCopayCheckout,
  createAppointmentCheckout,
};
