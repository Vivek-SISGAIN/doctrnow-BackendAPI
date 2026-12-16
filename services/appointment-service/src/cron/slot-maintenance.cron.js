/**
 * slot-maintenance.cron.js
 * appointment-service
 *
 * Runs nightly at 2AM UAE time (22:00 UTC).
 * Does two things in one pass:
 *   1. Delete past AVAILABLE slots (table hygiene)
 *   2. Extend slots for every active doctor to maintain the rolling 60-day window
 *
 * Setup: use node-cron (already common in Express/Node services).
 * Install: npm install node-cron
 *
 * Wire up in your app entry point (app.js / server.js):
 *   require('./cron/slot-maintenance.cron');
 */

const cron = require("node-cron");
const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const timezone = require("dayjs/plugin/timezone");
const axios = require("axios");
const slotService = require("../service/slot.service");

dayjs.extend(utc);
dayjs.extend(timezone);

const UAE_TZ = "Asia/Dubai";
const PAGE_LIMIT = 100;

function getDoctorListBaseUrls() {
  const urls = [];
  if (process.env.PROFILE_SERVICE_URL) {
    const profileBase = process.env.PROFILE_SERVICE_URL.replace(/\/+$/, "");
    urls.push(`${profileBase}/api/doctors`);
  }
  if (process.env.BASE_URL) {
    const gatewayBase = process.env.BASE_URL.replace(/\/+$/, "");
    urls.push(`${gatewayBase}/profiles/doctors`);
  }
  return urls;
}

async function fetchAllActiveDoctors() {
  const baseUrls = getDoctorListBaseUrls();
  if (baseUrls.length === 0) {
    throw new Error("Neither PROFILE_SERVICE_URL nor BASE_URL is configured");
  }

  const headers = {
    ...(process.env.INTERNAL_SERVICE_SECRET
      ? {
          "x-internal-service-key": process.env.INTERNAL_SERVICE_SECRET,
          "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET,
          "x-internal-sig": process.env.INTERNAL_SERVICE_SECRET,
        }
      : {}),
  };

  let lastError = null;

  for (const baseUrl of baseUrls) {
    try {
      const allDoctors = [];
      let page = 1;
      let totalPages = 1;

      do {
        const res = await axios.get(baseUrl, {
          params: { status: "ACTIVE", page, limit: PAGE_LIMIT },
          headers,
          timeout: 15000,
        });

        const payload = res.data?.data && !Array.isArray(res.data.data) && Array.isArray(res.data.data.data)
          ? res.data.data
          : res.data;

        const batch = Array.isArray(payload?.data) ? payload.data : [];
        allDoctors.push(...batch);

        totalPages = payload?.pagination?.totalPages || 1;
        page += 1;
      } while (page <= totalPages);

      return allDoctors;
    } catch (err) {
      lastError = err;
      console.warn(`[SlotCron] Doctor fetch failed via ${baseUrl}: ${err.message}`);
    }
  }

  throw lastError || new Error("Failed to fetch active doctors");
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN CRON TASK
// ─────────────────────────────────────────────────────────────────────────────

async function runSlotMaintenance() {
  console.log(
    `[SlotCron] Starting rolling-window maintenance at ${dayjs().tz(UAE_TZ).format("YYYY-MM-DD HH:mm")} UAE`,
  );

  // ── Step 1: Delete AVAILABLE slots from yesterday (UAE time) ─────────────
  const { deleted, date: deletedDate } = await slotService.deleteYesterdayAvailableSlots();
  console.log(
    `[SlotCron] Deleted ${deleted} unbooked AVAILABLE slots from ${deletedDate}`,
  );

  // ── Step 2: Fetch all active doctors (paginated) ─────────────────────────
  let doctors = [];
  try {
    doctors = await fetchAllActiveDoctors();
  } catch (err) {
    console.error(`[SlotCron] Failed to fetch active doctors from profile-service: ${err.message}`);
    throw err;
  }

  console.log(
    `[SlotCron] Extending rolling 60-day window for ${doctors.length} active doctors`,
  );

  let totalGenerated = 0;
  let totalSkipped = 0;
  const extensions = [];

  // ── Step 3: For each doctor, fill rolling 60-day window ──────────────────
  for (const doctor of doctors) {
    if (!doctor.schedule) {
      totalSkipped++;
      continue;
    }

    try {
      const { generated, newDate } = await slotService.extendSlotsByOneDay(
        doctor.id,
        doctor.schedule,
      );

      if (generated > 0) {
        console.log(
          `[SlotCron] Doctor ${doctor.id}: +${generated} slots (${newDate})`,
        );
        totalGenerated += generated;
        extensions.push({ doctorId: doctor.id, generated, range: newDate });
      } else if (newDate) {
        console.log(
          `[SlotCron] Doctor ${doctor.id}: no working hours in ${newDate} — skipped`,
        );
      }
    } catch (err) {
      // One doctor failing must not stop the rest
      console.error(
        `[SlotCron] Failed to extend slots for doctor ${doctor.id}: ${err.message}`,
      );
    }
  }

  console.log(
    `[SlotCron] Done. Deleted: ${deleted} (${deletedDate}), Generated: ${totalGenerated}, Skipped (no schedule): ${totalSkipped}`,
  );

  return {
    deleted,
    deletedDate,
    totalDoctors: doctors.length,
    totalGenerated,
    totalSkipped,
    extensions,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// SCHEDULE
// 2AM UAE = 22:00 UTC (UAE is UTC+4)
// Cron: '0 22 * * *'
// ─────────────────────────────────────────────────────────────────────────────

cron.schedule(
  "0 22 * * *",
  () => {
    runSlotMaintenance().catch((err) => {
      console.error(
        "[SlotCron] Unhandled error in maintenance job:",
        err.message,
      );
    });
  },
  {
    timezone: "UTC",
  },
);

console.log(
  "[SlotCron] Slot maintenance cron registered — runs daily at 2AM UAE (22:00 UTC)",
);

module.exports = { runSlotMaintenance };
