// SchedulerService — dispatches appointment notifications via HTTP to the notification service.
// Does NOT depend on any RabbitMQ delay infrastructure (that is handled by BullMQ now).
const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
dayjs.extend(utc);
const axios = require("axios");
const prisma = require("../prisma/prisma");

// ── Redis publisher for appointment state events ─────────────────────────────
// Used to notify consultation-service to push LOCK/JOIN triggers to the RN app
// via /consultation-events socket. Kept separate from BullMQ's own Redis
// connection so failures here never affect the job queue.
// ── Redis publisher for appointment state events ─────────────────────────────
// Uses ioredis (already a dependency via BullMQ) — do NOT use the redis package.
const IORedis = require("ioredis");

const _redisPublisherOptions = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: parseInt(process.env.REDIS_PORT || "6379", 10),
  lazyConnect: true,
};
if (process.env.REDIS_PASSWORD) {
  _redisPublisherOptions.password = process.env.REDIS_PASSWORD;
}

const redisPublisher = new IORedis(_redisPublisherOptions);
redisPublisher.on("error", (err) =>
  console.error("[SchedulerService] Redis publisher error:", err.message)
);
redisPublisher.connect().then(() => {
  console.log("✅ [SchedulerService] Redis publisher connected");
}).catch((err) =>
  console.error("❌ [SchedulerService] Redis publisher connect failed:", err.message)
);

const profileUserIdCache = {
  DOCTOR: new Map(),
  PATIENT: new Map(),
};

const profileEmailCache = {
  DOCTOR: new Map(),
  PATIENT: new Map(),
};

class SchedulerService {
  formatPersonName(profile, fallback) {
    if (!profile) return fallback;
    return (
      profile.fullName ||
      [profile.firstName, profile.lastName].filter(Boolean).join(" ").trim() ||
      profile.name ||
      fallback
    );
  }

  formatAppointmentTime(appointment) {
    const start = appointment?.slot?.startTime;
    if (!start) return "the scheduled time";
    return dayjs(start).format("DD MMM YYYY, hh:mm A");
  }

  async fetchAppointmentContext(appointment) {
    const fallbackPatientName = `Patient ${String(appointment.patientId || "").slice(0, 8)}`;
    const fallbackDoctorName = `Doctor ${String(appointment.doctorId || "").slice(0, 8)}`;
    const baseUrl = process.env.BASE_URL || "http://localhost:8080/api/v1/";
    const profileUrl = (process.env.PROFILE_SERVICE_URL || "http://localhost:5000").replace(/\/+$/, "");

    const context = {
      patient: null,
      doctor: null,
      patientName: fallbackPatientName,
      doctorName: fallbackDoctorName,
      appointmentTime: this.formatAppointmentTime(appointment),
    };

    const gatewayBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    const headers = {
      "Content-Type": "application/json",
      ...(process.env.INTERNAL_SERVICE_SECRET
        ? {
            "x-internal-service-key": process.env.INTERNAL_SERVICE_SECRET,
            "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET,
            "x-internal-sig": process.env.INTERNAL_SERVICE_SECRET,
          }
        : {}),
      ...(process.env.INTERNAL_SECRET ? { "x-internal-secret": process.env.INTERNAL_SECRET } : {}),
    };

    const fetchEndpoints = [
      {
        doctorUrl: `${profileUrl}/api/doctors/bulk`,
        patientUrl: `${profileUrl}/api/patients/bulk`,
      },
      {
        doctorUrl: `${gatewayBase}profiles/doctors/bulk`,
        patientUrl: `${gatewayBase}profiles/patients/bulk`,
      },
    ];

    for (const ep of fetchEndpoints) {
      try {
        const [doctorRes, patientRes] = await Promise.all([
          axios.post(
            ep.doctorUrl,
            { ids: [appointment.doctorId].filter(Boolean) },
            { headers, timeout: 2500 }
          ),
          axios.post(
            ep.patientUrl,
            { ids: [appointment.patientId].filter(Boolean) },
            { headers, timeout: 2500 }
          ),
        ]);

        context.doctor = doctorRes.data?.data?.[appointment.doctorId] || null;
        context.patient = patientRes.data?.data?.[appointment.patientId] || null;
        context.doctorName = this.formatPersonName(context.doctor, fallbackDoctorName);
        context.patientName = this.formatPersonName(context.patient, fallbackPatientName);
        break;
      } catch (error) {
        // Continue to fallback endpoint
      }
    }

    return context;
  }

  buildNotificationPayload(appointment, payload = {}) {
    return {
      appointmentId: appointment.id,
      doctorId: appointment.doctorId,
      patientId: appointment.patientId,
      hospitalId: appointment.hospitalId,
      consultationType: appointment.consultationType,
      appointmentTime: appointment.slot?.startTime,
      ...payload,
    };
  }

  /**
   * Called by the notification cron job to trigger specific reminders
   */
  async triggerReminder(appointment, targetRole, reminderType) {
    const context = await this.fetchAppointmentContext(appointment);

    let title, body;

    switch (reminderType) {
      case "PAYMENT_REMINDER":
        title = "Payment Due — Pay Later";
        body = `Payment is due for your Pay Later appointment with Dr. ${context.doctorName} at ${context.appointmentTime}. Unpaid bookings are automatically cancelled 4 hours before the consultation.`;
        break;
      case "APPOINTMENT_REMINDER_15":
        title = "Appointment Reminder";
        body = `Your doctor will join in 15 minutes. Please join on time.`;
        break;
      case "APPOINTMENT_REMINDER_3":
        title = "Join Virtual Lobby";
        body = `Your doctor will join in 3 minutes. Please join the virtual lobby.`;
        break;
      case "APPOINTMENT_LOCK_5M":
        title = "Action Locked";
        body = ""; // Silent/System trigger
        // Also push to consultation-events room for React Native app
        console.log(`[SchedulerService] Attempting to publish APPOINTMENT_LOCK_5M for ${appointment.id}`);
        redisPublisher
          .publish(
            "appointment:state",
            JSON.stringify({ type: "APPOINTMENT_LOCK_5M", appointmentId: appointment.id })
          )
          .then(() => {
            console.log(`[SchedulerService] Successfully published APPOINTMENT_LOCK_5M for ${appointment.id}`);
          })
          .catch((e) =>
            console.error("[SchedulerService] Redis publish LOCK_5M failed:", e.message)
          );
        break;
      case "APPOINTMENT_JOIN_1M":
        title = "Join Enabled";
        body = ""; // Silent/System trigger
        // Also push to consultation-events room for React Native app
        console.log(`[SchedulerService] Attempting to publish APPOINTMENT_JOIN_1M for ${appointment.id}`);
        redisPublisher
          .publish(
            "appointment:state",
            JSON.stringify({ type: "APPOINTMENT_JOIN_1M", appointmentId: appointment.id })
          )
          .then(() => {
            console.log(`[SchedulerService] Successfully published APPOINTMENT_JOIN_1M for ${appointment.id}`);
          })
          .catch((e) =>
            console.error("[SchedulerService] Redis publish JOIN_1M failed:", e.message)
          );
        break;
      case "APPOINTMENT_APPROACHING":
        title = "Appointment Starting Soon";
        body = `Appointment with ${context.patientName} starts in 5 minutes.`;
        break;
      case "APPOINTMENT_REMINDER_1":
        title = "Join Now";
        body = `Appointment with ${context.patientName} starts in 1 minute. Please join now.`;
        break;
      case "APPOINTMENT_STARTING_NOW":
        title = "Session Starting";
        body = `Your session with ${context.patientName} is starting. Initiating connection...`;
        break;
      default:
        console.warn(`[SchedulerService] Unknown reminder type: ${reminderType}`);
        return;
    }

    await this.notifyAppointmentParty(appointment, targetRole, title, body, {
      type: reminderType,
      isReminder: true,
      ...(reminderType === "PAYMENT_REMINDER" ? { sendEmail: true } : {}),
      context,
    });
  }

  /**
   * Called by the notification queue or fallback sweep cron to perform the 10-minute auto no-show check.
   * Idempotent and concurrency-safe via conditional updateMany on CONFIRMED/PENDING status.
   */
  async triggerNoShowCheck(appointment) {
    if (!appointment?.id) return { outcome: "INVALID" };
    if (!["CONFIRMED", "PENDING"].includes(appointment.status)) {
      return { outcome: "ALREADY_HANDLED" };
    }

    console.log(`[SchedulerService] Executing No-Show check for appointment ${appointment.id}`);

    // Check consultation attendance from consultation-service
    let consultData = null;
    const baseUrl = process.env.BASE_URL || "http://localhost:8080/api/v1/";
    const consultUrl = `${baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`}consultations/appointment/${appointment.id}`;

    try {
      const consultRes = await axios.get(consultUrl, {
        headers: {
          "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET || "",
          "x-internal-sig": process.env.INTERNAL_SERVICE_SECRET || "",
        },
        timeout: 3000,
      });
      consultData = consultRes.data?.data ?? null;
    } catch (e) {
      if (e.response?.status !== 404) {
        console.warn(
          `[SchedulerService] Consultation lookup failed for ${appointment.id}; deferring no-show check:`,
          e.message
        );
        throw e;
      }
    }

    // If the consultation already completed, sync appointment to COMPLETED instead of NO_SHOW
    if (consultData?.status === "COMPLETED" || consultData?.endedAt) {
      const syncResult = await prisma.appointment.updateMany({
        where: { id: appointment.id, status: { in: ["CONFIRMED", "PENDING"] } },
        data: { status: "COMPLETED" },
      });
      if (syncResult.count > 0) {
        console.log(`[SchedulerService] Synced appointment ${appointment.id} to COMPLETED from consultation state.`);
      }
      return { outcome: "COMPLETED" };
    }

    // If the consultation has started / is in progress, never mark it as NO_SHOW
    if (consultData?.status === "IN_PROGRESS" || consultData?.startedAt) {
      console.log(`[SchedulerService] Consultation ${appointment.id} is in progress; skipping no-show.`);
      return { outcome: "IN_PROGRESS" };
    }

    // If patient was waiting in the virtual lobby, but doctor never started call or connected:
    const isProviderNoShow = Boolean(
      consultData?.patientJoinedAt && !consultData?.startedAt && !consultData?.doctorAuthId
    );

    if (isProviderNoShow) {
      console.log(`[SchedulerService] Provider No-Show detected for appointment ${appointment.id}. Triggering 100% full refund.`);

      const claim = await prisma.appointment.updateMany({
        where: {
          id: appointment.id,
          status: { in: ["CONFIRMED", "PENDING"] },
        },
        data: {
          status: "CANCELLED",
          cancellationReason: "Provider No-Show (Doctor did not attend within 10-minute grace window)",
          cancellationReasonCode: "PROVIDER_NO_SHOW",
          cancelledBy: "DOCTOR",
          cancelledAt: new Date(),
        },
      });

      if (claim.count === 0) {
        return { outcome: "ALREADY_HANDLED" };
      }

      const updated = await prisma.appointment.findUnique({
        where: { id: appointment.id },
        include: { slot: true },
      });

      const context = await this.fetchAppointmentContext(updated);

      // Trigger mandatory 100% full refund via payment-insurance-service
      const paymentUrl = process.env.PAYMENT_INSURANCE_SERVICE_URL || "http://localhost:3006";
      try {
        await axios.post(
          `${paymentUrl}/api/payments/stripe/internal/process-cancellation`,
          {
            appointmentId: appointment.id,
            cancelledBy: "DOCTOR",
            cancellationReason: "Doctor absent — failed to join within 10-minute grace period",
            reasonCodeOverride: "PROVIDER_NO_SHOW",
            slotStartTime: appointment.slot?.startTime,
          },
          {
            headers: {
              "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET || "",
              "x-internal-sig": process.env.INTERNAL_SERVICE_SECRET || "",
            },
            timeout: 5000,
          }
        );
        console.log(`[SchedulerService] 100% refund successfully initiated for provider no-show on ${appointment.id}`);
      } catch (refundErr) {
        console.error(`[SchedulerService] Provider No-Show refund failed for ${appointment.id}:`, refundErr.message);
      }

      const notifyPayload = {
        status: "CANCELLED",
        type: "PROVIDER_NO_SHOW",
        sendEmail: true,
        doctorName: context.doctorName,
        patientName: context.patientName,
      };

      await this.notifyAppointmentParty(
        updated,
        "PATIENT",
        "Doctor Absent — 100% Full Refund Issued",
        `Dr. ${context.doctorName} was unable to attend your scheduled consultation. A 100% full refund has been credited back to your card.`,
        notifyPayload
      );

      await this.notifyAppointmentParty(
        updated,
        "DOCTOR",
        "Consultation Cancelled (Doctor No-Show)",
        `You did not attend the scheduled appointment for ${context.patientName} within the 10-minute grace period. A full refund was issued to the patient.`,
        notifyPayload
      );
      return { outcome: "PROVIDER_NO_SHOW" };
    }

    // Default: Patient No-Show or Mutual Absence (neither attended) -> 0% refund
    const claim = await prisma.appointment.updateMany({
      where: {
        id: appointment.id,
        status: { in: ["CONFIRMED", "PENDING"] },
      },
      data: {
        status: "NO_SHOW",
        cancellationReasonCode: "PATIENT_NO_SHOW",
      },
    });

    if (claim.count === 0) {
      return { outcome: "ALREADY_HANDLED" };
    }

    const updated = await prisma.appointment.findUnique({
      where: { id: appointment.id },
      include: { slot: true },
    });

    console.log(`[SchedulerService] Appointment ${appointment.id} automatically marked as NO_SHOW (Patient absence)`);

    const context = await this.fetchAppointmentContext(updated);
    const notifyPayload = {
      status: "NO_SHOW",
      type: "APPOINTMENT_NO_SHOW",
      doctorName: context.doctorName,
      patientName: context.patientName,
    };

    await this.notifyAppointmentParty(
      updated,
      "DOCTOR",
      "Appointment No-Show",
      `${context.patientName} did not attend the appointment scheduled for ${context.appointmentTime}.`,
      notifyPayload
    );
    await this.notifyAppointmentParty(
      updated,
      "PATIENT",
      "Appointment No-Show",
      `Your appointment with Dr. ${context.doctorName} was marked as no-show.`,
      { ...notifyPayload, sendEmail: true }
    );
    if (updated.hospitalId) {
      await this.notifyHospitalAdmins(
        updated.hospitalId,
        "Appointment No-Show",
        `${context.patientName} did not attend their appointment with Dr. ${context.doctorName} (${context.appointmentTime}).`,
        { ...notifyPayload, appointmentId: updated.id }
      );
    }
    return { outcome: "NO_SHOW" };
  }

  async resolveAuthUserId(profileId, role) {
    if (!profileId || role === "SYSTEM") return profileId;

    const normalizedRole = String(role).toUpperCase();
    const cache = profileUserIdCache[normalizedRole];
    if (cache?.has(profileId)) return cache.get(profileId);

    const baseUrl = process.env.BASE_URL || "http://localhost:8080/api/v1/";
    const profileUrl = (process.env.PROFILE_SERVICE_URL || "http://localhost:5000").replace(/\/+$/, "");
    const subPath = normalizedRole === "DOCTOR" ? "doctors" : "patients";

    const candidateUrls = [
      `${profileUrl}/api/${subPath}/${encodeURIComponent(profileId)}`,
      `${baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`}profiles/${subPath}/${encodeURIComponent(profileId)}`,
    ];

    const headers = {
      ...(process.env.INTERNAL_SERVICE_SECRET
        ? {
            "x-internal-service-key": process.env.INTERNAL_SERVICE_SECRET,
            "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET,
            "x-internal-sig": process.env.INTERNAL_SERVICE_SECRET,
          }
        : {}),
      ...(process.env.INTERNAL_SECRET
        ? { "x-internal-secret": process.env.INTERNAL_SECRET }
        : {}),
    };

    for (const url of candidateUrls) {
      try {
        const response = await axios.get(url, { headers, timeout: 2500 });
        const profile = response.data?.data ?? response.data;
        const userId = profile?.userId || profileId;
        cache?.set(profileId, userId);
        if (profile?.email) {
          profileEmailCache[normalizedRole]?.set(profileId, profile.email);
        }
        return userId;
      } catch (error) {
        // Continue to fallback candidate
      }
    }

    return profileId;
  }

  async resolveEmail(profileId, role) {
    if (!profileId || role === "SYSTEM") return null;
    const normalizedRole = String(role).toUpperCase();
    const emailCache = profileEmailCache[normalizedRole];
    if (emailCache?.has(profileId)) return emailCache.get(profileId);
    await this.resolveAuthUserId(profileId, normalizedRole);
    return emailCache?.get(profileId) || null;
  }

  /**
   * Send an immediate in-app notification via HTTP to the notification service.
   * This is the single, stable path for all notification dispatch — supports direct
   * notification-service port (3008) and API gateway port (8080) seamlessly.
   */
  async sendImmediateNotification(userId, title, body, payload = {}) {
    const targetRole = String(payload.targetRole || payload.role || "").toUpperCase();
    const resolvedUserId =
      targetRole === "PATIENT" || targetRole === "DOCTOR"
        ? await this.resolveAuthUserId(userId, targetRole)
        : userId;

    let toEmail = typeof payload.to === "string" && payload.to.includes("@") ? payload.to : null;
    if (!toEmail && payload.sendEmail && (targetRole === "PATIENT" || targetRole === "DOCTOR")) {
      toEmail = await this.resolveEmail(userId, targetRole);
    }

    const channels = toEmail ? ["IN_APP", "PUSH", "EMAIL"] : ["IN_APP", "PUSH"];
    const finalPayload = toEmail ? { ...payload, to: toEmail } : payload;

    const notifServiceUrl = (process.env.NOTIFICATION_SERVICE_URL || "http://localhost:3008").replace(/\/+$/, "");
    const gatewayBaseUrl = (process.env.BASE_URL || "http://localhost:8080/api/v1").replace(/\/+$/, "");

    const candidateUrls = [
      `${notifServiceUrl}/api/notifications/single`,
      `${gatewayBaseUrl}/notifications/single`,
    ];

    const data = {
      userId: resolvedUserId,
      channels,
      title,
      body,
      payload: finalPayload,
    };

    const headers = {
      "Content-Type": "application/json",
      ...(process.env.INTERNAL_SERVICE_SECRET
        ? {
            "x-internal-service-key": process.env.INTERNAL_SERVICE_SECRET,
            "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET,
            "x-internal-sig": process.env.INTERNAL_SERVICE_SECRET,
          }
        : {}),
    };

    let sent = false;
    for (const url of candidateUrls) {
      try {
        await axios.post(url, data, { headers, timeout: 4000 });
        console.log(`[SchedulerService] Sent notification to ${resolvedUserId} via ${url}: ${title}`);
        sent = true;
        break;
      } catch (err) {
        // Try fallback candidate
      }
    }

    if (!sent) {
      console.warn(`[SchedulerService] Could not deliver notification to ${resolvedUserId} (${title}) via any endpoint.`);
    }
  }

  async notifyAppointmentParty(appointment, targetRole, title, body, payload = {}) {
    const targetUserId = targetRole === "DOCTOR" ? appointment.doctorId : appointment.patientId;
    return this.sendImmediateNotification(
      targetUserId,
      title,
      body,
      this.buildNotificationPayload(appointment, { ...payload, targetRole })
    );
  }

  async fetchAdminUserIds(path) {
    const profileUrl = (process.env.PROFILE_SERVICE_URL || "http://localhost:5000").replace(/\/+$/, "");
    const baseUrl = (process.env.BASE_URL || "http://localhost:8080/api/v1").replace(/\/+$/, "");
    const headers = {
      ...(process.env.INTERNAL_SERVICE_SECRET
        ? {
            "x-internal-service-key": process.env.INTERNAL_SERVICE_SECRET,
            "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET,
          }
        : {}),
    };
    const urls = [`${profileUrl}/api/${path}`, `${baseUrl}/profiles/${path}`];
    for (const url of urls) {
      try {
        const res = await axios.get(url, { headers, timeout: 3000 });
        const list = res.data?.data?.items || res.data?.data || res.data || [];
        if (Array.isArray(list)) {
          return [...new Set(list.map((a) => a?.userId).filter(Boolean))];
        }
      } catch (_) {}
    }
    return [];
  }

  async notifyHospitalAdmins(hospitalId, title, body, payload = {}) {
    if (!hospitalId) return;
    const userIds = await this.fetchAdminUserIds(`hospital-admins/hospital/id/${encodeURIComponent(hospitalId)}`);
    await Promise.allSettled(
      userIds.map((uid) =>
        this.sendImmediateNotification(uid, title, body, { ...payload, hospitalId, targetRole: "HOSPITAL_ADMIN" })
      )
    );
  }

  async notifySuperAdmins(title, body, payload = {}) {
    const userIds = await this.fetchAdminUserIds("super-admins");
    await Promise.allSettled(
      userIds.map((uid) =>
        this.sendImmediateNotification(uid, title, body, { ...payload, targetRole: "SUPER_ADMIN" })
      )
    );
  }
}

module.exports = new SchedulerService();
