/**
 * noShowSweep.cron.js
 * appointment-service
 *
 * Fallback sweep that runs every 2 minutes (and shortly after startup) to catch any
 * CONFIRMED or PENDING appointments whose 10-minute post-start grace window has passed
 * without a BullMQ no-show job completing (e.g. Redis restart, service downtime, or
 * late confirmation after the grace window).
 */
'use strict';

const cron = require('node-cron');
const prisma = require('../prisma/prisma');
const schedulerService = require('../service/scheduler.service');

const GRACE_WINDOW_MS = 10 * 60 * 1000;
let isRunning = false;

async function sweepMissedNoShows({ now = new Date(), take = 200 } = {}) {
  if (isRunning) {
    return { skipped: true, checked: 0, noShowCount: 0, providerNoShowCount: 0, completedCount: 0 };
  }

  isRunning = true;
  const graceCutoff = new Date(now.getTime() - GRACE_WINDOW_MS);

  let checked = 0;
  let noShowCount = 0;
  let providerNoShowCount = 0;
  let completedCount = 0;

  try {
    const candidates = await prisma.appointment.findMany({
      where: {
        status: { in: ['CONFIRMED', 'PENDING'] },
        slot: {
          startTime: { lte: graceCutoff },
        },
      },
      include: { slot: true },
      orderBy: { slot: { startTime: 'asc' } },
      take,
    });

    for (const appt of candidates) {
      checked += 1;
      try {
        const res = await schedulerService.triggerNoShowCheck(appt);
        if (res?.outcome === 'NO_SHOW') noShowCount += 1;
        else if (res?.outcome === 'PROVIDER_NO_SHOW') providerNoShowCount += 1;
        else if (res?.outcome === 'COMPLETED') completedCount += 1;
      } catch (err) {
        console.error(`[cron:no-show-sweep] Check failed for appointment ${appt.id}:`, err.message);
      }
    }

    return { skipped: false, checked, noShowCount, providerNoShowCount, completedCount };
  } finally {
    isRunning = false;
  }
}

if (process.env.NODE_ENV !== 'test') {
  cron.schedule('*/2 * * * *', async () => {
    try {
      const res = await sweepMissedNoShows();
      if (res.noShowCount > 0 || res.providerNoShowCount > 0 || res.completedCount > 0) {
        console.log(
          `[cron:no-show-sweep] Processed ${res.checked} appointment(s): noShow=${res.noShowCount}, providerNoShow=${res.providerNoShowCount}, completed=${res.completedCount}`
        );
      }
    } catch (err) {
      console.error('[cron:no-show-sweep] Sweep failed:', err.message);
    }
  });

  // Catch up any appointments missed during downtime shortly after startup
  setTimeout(() => {
    sweepMissedNoShows().catch((err) => {
      console.error('[cron:no-show-sweep] Startup sweep failed:', err.message);
    });
  }, 15000).unref();
}

module.exports = { sweepMissedNoShows, GRACE_WINDOW_MS };
