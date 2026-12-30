/**
 * payLaterExpiry.cron.js
 * appointment-service
 *
 * Runs every 5 minutes to enforce the 4-hour payment cutoff for Pay Later bookings.
 * If an unpaid PAY_LATER appointment is within 4 hours of slot.startTime, it is
 * automatically cancelled ("Payment not completed 4 hours before consultation")
 * and its BLOCKED slot is released back to AVAILABLE.
 */
'use strict';

const cron = require('node-cron');
const prisma = require('../prisma/prisma');
const schedulerService = require('../service/scheduler.service');

const CUTOFF_MS = 4 * 60 * 60 * 1000;

async function processExpiredPayLaterBookings() {
  const cutoffTime = new Date(Date.now() + CUTOFF_MS);

  const expired = await prisma.appointment.findMany({
    where: {
      status: 'PENDING',
      paymentStatus: 'PENDING',
      policySnapshot: { path: ['paymentMode'], equals: 'PAY_LATER' },
      slot: { startTime: { lte: cutoffTime } },
    },
    include: { slot: true },
    take: 50,
  });

  let cancelledCount = 0;

  for (const appt of expired) {
    try {
      const updated = await prisma.$transaction(async (tx) => {
        const res = await tx.appointment.update({
          where: { id: appt.id },
          data: {
            status: 'CANCELLED',
            paymentStatus: 'FAILED',
            cancellationReason: 'Payment not completed 4 hours before consultation.',
            cancellationReasonCode: 'PAY_LATER_CUTOFF_EXPIRED',
            cancelledAt: new Date(),
            cancelledBy: 'SYSTEM',
          },
          include: { slot: true },
        });
        await tx.slot.update({
          where: { id: appt.slotId },
          data: { status: 'AVAILABLE' },
        });
        return res;
      });

      cancelledCount += 1;

      schedulerService
        .notifyAppointmentParty(
          updated,
          'PATIENT',
          'Appointment Cancelled — Payment Not Completed',
          'Your Pay Later appointment was automatically cancelled because payment was not completed 4 hours before the consultation time.',
          {
            type: 'APPOINTMENT_CANCELLED',
            reasonCode: 'PAY_LATER_CUTOFF_EXPIRED',
            sendEmail: true,
          }
        )
        .catch(() => {});
    } catch (err) {
      console.error(`[cron:pay-later] Failed to cancel expired appointment ${appt.id}:`, err.message);
    }
  }

  return { cancelledCount };
}

cron.schedule('*/5 * * * *', async () => {
  try {
    const res = await processExpiredPayLaterBookings();
    if (res.cancelledCount > 0) {
      console.log(`[cron:pay-later] Auto-cancelled ${res.cancelledCount} unpaid Pay Later bookings.`);
    }
  } catch (err) {
    console.error('[cron:pay-later] Scan failed:', err.message);
  }
});

module.exports = { processExpiredPayLaterBookings };
