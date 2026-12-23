const prisma = require('../prisma/prisma');
const prescriptionNotificationService = require('./prescription-notification.service');

function deriveSchedule(frequency = '', timing = '', duration = '') {
  const freqLower = String(frequency || '').toLowerCase();
  const timingLower = String(timing || '').toLowerCase();

  let reminderTimes = ['09:00'];
  if (freqLower.includes('as-needed') || freqLower.includes('prn') || freqLower.includes('sos')) {
    reminderTimes = [];
  } else if (freqLower.includes('four')) {
    reminderTimes = ['08:00', '12:00', '16:00', '20:00'];
  } else if (freqLower.includes('three') || freqLower.includes('thrice') || freqLower.includes('tid')) {
    reminderTimes = ['08:00', '14:00', '20:00'];
  } else if (freqLower.includes('twice') || freqLower.includes('bd') || freqLower.includes('1-0-1')) {
    reminderTimes = ['09:00', '21:00'];
  } else if (freqLower.includes('once') || freqLower.includes('od')) {
    reminderTimes = timingLower.includes('bedtime') ? ['21:00'] : ['09:00'];
  }

  const daysMatch = String(duration || '').match(/(\d+)/);
  const days = daysMatch ? Math.max(1, parseInt(daysMatch[1], 10)) : 7;
  const totalExpectedDoses = Math.max(1, reminderTimes.length * days);

  return { reminderTimes, days, totalExpectedDoses };
}

class AdherenceService {
  deriveSchedule(frequency, timing, duration) {
    return deriveSchedule(frequency, timing, duration);
  }

  /**
   * Fetch or auto-initialize medication reminders for a finalized prescription.
   */
  async getRemindersForPrescription(prescriptionId) {
    const prescription = await prisma.prescription.findUnique({
      where: { id: prescriptionId },
      include: { medications: { orderBy: { sortOrder: 'asc' } } },
    });

    if (!prescription) throw new Error('Prescription not found');
    if (prescription.lifecycle === 'DRAFT' || prescription.isArchived) {
      return [];
    }

    const existing = await prisma.medicationReminder.findMany({
      where: { prescriptionId },
      orderBy: { createdAt: 'asc' },
    });

    const existingByMedId = new Map(existing.map((r) => [r.prescriptionMedicationId, r]));
    const baseStart = prescription.sentAt || prescription.signedAt || new Date();

    for (const med of prescription.medications || []) {
      if (existingByMedId.has(med.id)) continue;
      const { reminderTimes, days, totalExpectedDoses } = deriveSchedule(
        med.frequency,
        med.timing,
        med.duration
      );
      const endDate = new Date(new Date(baseStart).getTime() + days * 24 * 60 * 60 * 1000);
      await prisma.medicationReminder.create({
        data: {
          prescriptionId: prescription.id,
          prescriptionMedicationId: med.id,
          patientId: prescription.patientId,
          rxId: prescription.rxId,
          medicationName: med.name,
          strength: med.strength || null,
          dosage: med.dosage || null,
          frequency: med.frequency,
          timing: med.timing || null,
          duration: med.duration,
          reminderTimes,
          startDate: new Date(baseStart),
          endDate,
          isActive: reminderTimes.length > 0 && endDate >= new Date(),
          takenCount: 0,
          totalExpectedDoses,
        },
      });
    }

    return prisma.medicationReminder.findMany({
      where: { prescriptionId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async toggleReminder(reminderId, { isActive, reminderTimes }) {
    const existing = await prisma.medicationReminder.findUnique({ where: { id: reminderId } });
    if (!existing) throw new Error('Reminder not found');

    const updateData = {};
    if (typeof isActive === 'boolean') updateData.isActive = isActive;
    if (Array.isArray(reminderTimes)) updateData.reminderTimes = reminderTimes;

    return prisma.medicationReminder.update({
      where: { id: reminderId },
      data: updateData,
    });
  }

  async markDoseTaken(reminderId) {
    const existing = await prisma.medicationReminder.findUnique({ where: { id: reminderId } });
    if (!existing) throw new Error('Reminder not found');

    return prisma.medicationReminder.update({
      where: { id: reminderId },
      data: {
        takenCount: existing.takenCount + 1,
        lastTakenAt: new Date(),
      },
    });
  }

  /**
   * Cron helper: checks active reminders matching the current 30-min time window
   * and triggers in-app dose reminder notifications via API Gateway.
   */
  async processDueReminders(now = new Date()) {
    const activeReminders = await prisma.medicationReminder.findMany({
      where: {
        isActive: true,
        endDate: { gte: now },
      },
    });

    const curMinutes = now.getHours() * 60 + now.getMinutes();
    let triggered = 0;

    for (const rem of activeReminders) {
      if (!Array.isArray(rem.reminderTimes) || rem.reminderTimes.length === 0) continue;

      const isDueWindow = rem.reminderTimes.some((t) => {
        const [hh, mm] = String(t).split(':').map((n) => parseInt(n, 10));
        if (!Number.isFinite(hh) || !Number.isFinite(mm)) return false;
        const targetMinutes = hh * 60 + mm;
        return Math.abs(curMinutes - targetMinutes) <= 15;
      });

      if (!isDueWindow) continue;
      if (rem.lastSentAt && now.getTime() - new Date(rem.lastSentAt).getTime() < 3 * 60 * 60 * 1000) {
        continue;
      }

      try {
        const recipientUserId = await prescriptionNotificationService.resolvePatientUserId(rem.patientId);
        const gatewayBase = (process.env.API_GATEWAY_URL || 'http://localhost:8080/api/v1').replace(/\/+$/, '');
        const internalKey =
          process.env.INTERNAL_SERVICE_SECRET ||
          process.env.INTERNAL_SECRET ||
          process.env.INTERNAL_SERVICE_KEY ||
          process.env.INTERNAL_API_KEY ||
          '';
        const headers = {
          'Content-Type': 'application/json',
          ...(internalKey ? { 'x-internal-service-key': internalKey, 'x-internal-secret': internalKey } : {}),
        };
        const basePayload = {
          userId: recipientUserId,
          title: `Medication Reminder: ${rem.medicationName}`,
          body: `Time to take ${rem.dosage || '1'} ${rem.medicationName}${rem.strength ? ` (${rem.strength})` : ''}${rem.timing ? ` — ${rem.timing}` : ''}.`,
          payload: {
            type: 'MEDICATION_REMINDER',
            prescriptionId: rem.prescriptionId,
            rxId: rem.rxId,
            reminderId: rem.id,
          },
        };

        const resp = await fetch(`${gatewayBase}/notifications/single`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...basePayload, channels: ['IN_APP'] }),
        });
        if (!resp.ok) {
          console.warn('[AdherenceService] IN_APP notification dispatch failed:', resp.status, await resp.text());
          continue;
        }

        // Best-effort PUSH dispatch (do not block IN_APP or lastSentAt if push queue is offline)
        fetch(`${gatewayBase}/notifications/single`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...basePayload, channels: ['PUSH'] }),
        }).catch((pushErr) => {
          console.warn('[AdherenceService] Best-effort PUSH dispatch failed:', pushErr?.message || pushErr);
        });
      } catch (err) {
        console.warn('[AdherenceService] Failed to dispatch notification:', err?.message || err);
        continue;
      }

      await prisma.medicationReminder.update({
        where: { id: rem.id },
        data: { lastSentAt: now },
      });
      triggered += 1;
    }

    return { checked: activeReminders.length, triggered };
  }
}

module.exports = new AdherenceService();
