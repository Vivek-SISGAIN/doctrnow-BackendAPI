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

  for (const url of urls) {
    try {
      await axios.post(
        url,
        { userId, channels: ['IN_APP', 'PUSH'], title, body, payload },
        { headers: internalHeaders(), timeout: 3500 }
      );
      return;
    } catch (err) {
      console.warn(`[notificationClient] request failed (${url}):`, err?.response?.status || err.message);
    }
  }
}

async function resolvePatientUserId(patientId) {
  if (!patientId) return null;
  const profileUrl = (process.env.PROFILE_SERVICE_URL || 'http://localhost:5000').replace(/\/+$/, '');
  const baseUrl = (process.env.BASE_URL || 'http://localhost:8080/api/v1').replace(/\/+$/, '');
  for (const url of [`${profileUrl}/api/patients/${patientId}`, `${baseUrl}/profiles/patients/${patientId}`]) {
    try {
      const res = await axios.get(url, { headers: internalHeaders(), timeout: 2500 });
      const p = res.data?.data ?? res.data;
      if (p?.userId) return p.userId;
    } catch (err) {
      console.warn(`[notificationClient] request failed (${url}):`, err?.response?.status || err.message);
    }
  }
  return patientId;
}

async function fetchAdminUserIds(path) {
  const profileUrl = (process.env.PROFILE_SERVICE_URL || 'http://localhost:5000').replace(/\/+$/, '');
  const baseUrl = (process.env.BASE_URL || 'http://localhost:8080/api/v1').replace(/\/+$/, '');
  for (const url of [`${profileUrl}/api/${path}`, `${baseUrl}/profiles/${path}`]) {
    try {
      const res = await axios.get(url, { headers: internalHeaders(), timeout: 2500 });
      const list = res.data?.data?.items || res.data?.data || res.data || [];
      if (Array.isArray(list)) {
        return [...new Set(list.map((a) => a?.userId).filter(Boolean))];
      }
    } catch (err) {
      console.warn(`[notificationClient] request failed (${url}):`, err?.response?.status || err.message);
    }
  }
  return [];
}

async function notifyRefundCompleted({ transaction, refundAmount }) {
  const amountFormatted = Number(refundAmount || transaction.grossAmount || 0).toFixed(2);
  const payload = {
    type: 'REFUND_COMPLETED',
    transactionId: transaction.id,
    appointmentId: transaction.appointmentId,
    hospitalId: transaction.hospitalId,
    amount: Number(amountFormatted),
  };

  const patientUserId = await resolvePatientUserId(transaction.patientId);
  const [hospitalAdminIds, superAdminIds] = await Promise.all([
    transaction.hospitalId ? fetchAdminUserIds(`hospital-admins/hospital/id/${encodeURIComponent(transaction.hospitalId)}`) : [],
    fetchAdminUserIds('super-admins'),
  ]);

  await Promise.allSettled([
    patientUserId
      ? sendToUser(
          patientUserId,
          'Refund Completed',
          `Your refund of AED ${amountFormatted} has been processed to your original payment method.`,
          { ...payload, targetRole: 'PATIENT' }
        )
      : Promise.resolve(),
    ...hospitalAdminIds.map((uid) =>
      sendToUser(
        uid,
        'Refund Processed',
        `A refund of AED ${amountFormatted} was completed for transaction ${transaction.id}.`,
        { ...payload, targetRole: 'HOSPITAL_ADMIN' }
      )
    ),
    ...superAdminIds.map((uid) =>
      sendToUser(
        uid,
        'Refund Completed',
        `Refund of AED ${amountFormatted} completed for transaction ${transaction.id}.`,
        { ...payload, targetRole: 'SUPER_ADMIN' }
      )
    ),
  ]);
}

module.exports = {
  notifyRefundCompleted,
};
