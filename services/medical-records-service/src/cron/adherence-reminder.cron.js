const adherenceService = require('../service/adherence.service');

const INTERVAL_MS = 15 * 60 * 1000; // Check every 15 minutes
let timer = null;

function startAdherenceReminderCron() {
  if (timer) return;
  console.log('[AdherenceCron] Starting medication adherence reminder job (15m interval)');
  timer = setInterval(async () => {
    try {
      const res = await adherenceService.processDueReminders();
      if (res.triggered > 0) {
        console.log(`[AdherenceCron] Dispatched ${res.triggered} medication reminder(s)`);
      }
    } catch (err) {
      console.error('[AdherenceCron] Error processing reminders:', err?.message || err);
    }
  }, INTERVAL_MS);
  if (timer.unref) timer.unref();
}

function stopAdherenceReminderCron() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = { startAdherenceReminderCron, stopAdherenceReminderCron };
