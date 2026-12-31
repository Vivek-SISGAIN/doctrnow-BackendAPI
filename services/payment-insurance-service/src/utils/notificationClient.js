'use strict';

const axios = require('axios');

function internalHeaders() {
  const secret = process.env.INTERNAL_SERVICE_SECRET || process.env.INTERNAL_SECRET || '';
  return {
    'Content-Type': 'application/json',
    ...(secret
      ? {
          'x-internal-service-key': secret,
          'x-internal-secret': secret,
          'x-internal-sig': secret,
        }
      : {}),
  };
}

async function sendToUser(userId, title, body, payload = {}) {
  if (!userId) return;
  const notifUrl = (process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:3008').replace(/\/+$/, '');
  const baseUrl = (process.env.BASE_URL || 'http://localhost:8080/api/v1').replace(/\/+$/, '');
  const urls = [`${notifUrl}/api/notifications/single`, `${baseUrl}/notifications/single`];
  const hasEmail = typeof payload?.to === 'string' && payload.to.includes('@');
  const channels = hasEmail ? ['IN_APP', 'PUSH', 'EMAIL'] : ['IN_APP', 'PUSH'];

  for (const url of urls) {
    try {
      await axios.post(
        url,
        { userId, channels, title, body, payload },
        { headers: internalHeaders(), timeout: 3500 }
      );
      return;
    } catch (err) {
      console.warn(`[notificationClient] request failed (${url}):`, err?.response?.status || err.message);
    }
  }
}

async function resolvePatientContact(patientId) {
  if (!patientId) return { userId: null, email: null };
  const profileUrl = (process.env.PROFILE_SERVICE_URL || 'http://localhost:5000').replace(/\/+$/, '');
  const baseUrl = (process.env.BASE_URL || 'http://localhost:8080/api/v1').replace(/\/+$/, '');
  for (const url of [`${profileUrl}/api/patients/${patientId}`, `${baseUrl}/profiles/patients/${patientId}`]) {
    try {
      const res = await axios.get(url, { headers: internalHeaders(), timeout: 2500 });
      const p = res.data?.data ?? res.data;
      if (p?.userId || p?.email) {
        return { userId: p.userId || patientId, email: p.email || null };
      }
    } catch (err) {
      console.warn(`[notificationClient] request failed (${url}):`, err?.response?.status || err.message);
    }
  }
  return { userId: patientId, email: null };
}

async function resolvePatientUserId(patientId) {
  const contact = await resolvePatientContact(patientId);
  return contact.userId;
}

async function fetchAdminContacts(path) {
  const profileUrl = (process.env.PROFILE_SERVICE_URL || 'http://localhost:5000').replace(/\/+$/, '');
  const baseUrl = (process.env.BASE_URL || 'http://localhost:8080/api/v1').replace(/\/+$/, '');
  for (const url of [`${profileUrl}/api/${path}`, `${baseUrl}/profiles/${path}`]) {
    try {
      const res = await axios.get(url, { headers: internalHeaders(), timeout: 2500 });
      const list = res.data?.data?.items || res.data?.data || res.data || [];
      if (Array.isArray(list)) {
        const seen = new Set();
        const contacts = [];
        for (const a of list) {
          if (a?.userId && !seen.has(a.userId)) {
            seen.add(a.userId);
            contacts.push({ userId: a.userId, email: a.email || null });
          }
        }
        return contacts;
      }
    } catch (err) {
      console.warn(`[notificationClient] request failed (${url}):`, err?.response?.status || err.message);
    }
  }
  return [];
}

async function fetchAdminUserIds(path) {
  const contacts = await fetchAdminContacts(path);
  return contacts.map((c) => c.userId);
}

async function notifyRefundCompleted({ transaction, refundAmount }) {
  const amountFormatted = Number(refundAmount || transaction.grossAmount || 0).toFixed(2);
  const payload = {
    type: 'REFUND_COMPLETED',
    transactionId: transaction.id,
    appointmentId: transaction.appointmentId,
    hospitalId: transaction.hospitalId,
    amount: Number(amountFormatted),
    currency: String(transaction.currency || 'AED').toUpperCase(),
    doctorName: transaction.doctorName,
    hospitalName: transaction.hospitalName,
    patientName: transaction.patientName,
    consultationType: transaction.consultationType,
    paymentMethod:
      transaction.cardBrand && transaction.cardLast4
        ? `${String(transaction.cardBrand).toUpperCase()} •••• ${transaction.cardLast4}`
        : transaction.paymentMethodType || 'Card',
    receiptUrl: transaction.receiptUrl,
    paidAt: new Date().toISOString(),
  };

  const [patientContact, hospitalAdmins, superAdmins] = await Promise.all([
    resolvePatientContact(transaction.patientId),
    transaction.hospitalId ? fetchAdminContacts(`hospital-admins/hospital/id/${encodeURIComponent(transaction.hospitalId)}`) : [],
    fetchAdminContacts('super-admins'),
  ]);

  await Promise.allSettled([
    patientContact.userId
      ? sendToUser(
          patientContact.userId,
          'Refund Completed',
          `Your refund of AED ${amountFormatted} has been processed to your original payment method.`,
          { ...payload, targetRole: 'PATIENT', ...(patientContact.email ? { to: patientContact.email } : {}) }
        )
      : Promise.resolve(),
    ...hospitalAdmins.map((admin) =>
      sendToUser(
        admin.userId,
        'Refund Processed',
        `A refund of AED ${amountFormatted} was completed for transaction ${transaction.id}.`,
        { ...payload, targetRole: 'HOSPITAL_ADMIN', ...(admin.email ? { to: admin.email } : {}) }
      )
    ),
    ...superAdmins.map((admin) =>
      sendToUser(
        admin.userId,
        'Refund Completed',
        `Refund of AED ${amountFormatted} completed for transaction ${transaction.id}.`,
        { ...payload, targetRole: 'SUPER_ADMIN', ...(admin.email ? { to: admin.email } : {}) }
      )
    ),
  ]);
}

async function notifyHospitalInsuranceRequest({ verification, isResubmission = false }) {
  if (!verification?.hospitalId) return;
  const hospitalAdmins = await fetchAdminContacts(
    `hospital-admins/hospital/id/${encodeURIComponent(verification.hospitalId)}`
  );
  if (hospitalAdmins.length === 0) return;

  const title = isResubmission
    ? 'Insurance Details Resubmitted'
    : 'New Insurance Verification Request';
  const insurer = verification.insurerName || 'Insurance';
  const member = verification.memberCardId ? ` (Card: ${verification.memberCardId})` : '';
  const body = isResubmission
    ? `A patient resubmitted ${insurer}${member} details for verification.`
    : `A patient submitted a new ${insurer}${member} verification request awaiting review.`;

  const payload = {
    type: isResubmission ? 'INSURANCE_VERIFICATION_RESUBMITTED' : 'INSURANCE_VERIFICATION_REQUEST',
    verificationId: verification.id,
    appointmentId: verification.appointmentId,
    hospitalId: verification.hospitalId,
    status: verification.status,
    targetRole: 'HOSPITAL_ADMIN',
  };

  await Promise.allSettled(
    hospitalAdmins.map((admin) =>
      sendToUser(admin.userId, title, body, {
        ...payload,
        ...(admin.email ? { to: admin.email } : {}),
      })
    )
  );
}

module.exports = {
  sendToUser,
  resolvePatientContact,
  notifyRefundCompleted,
  notifyHospitalInsuranceRequest,
};
