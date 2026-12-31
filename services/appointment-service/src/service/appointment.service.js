const { checkInsuranceSlot } = require("../utils/insuranceEligibility");
const prisma = require("../prisma/prisma");
const slotService = require("./slot.service");
const ApiError = require("../utils/ApiError");
const axios = require("axios");
const dayjs = require("dayjs");
const schedulerService = require("./scheduler.service");
const { RESCHEDULED_NOTE } = require("./hospitalSummary.service");
const { scheduleAppointmentReminders, schedulePayLaterReminders, cancelAppointmentReminders } = require("../queue/notification.queue");

class AppointmentService {
  /**
   * Find all appointments with filtering and pagination
   */
  async findAll(filters = {}, pagination = { page: 1, limit: 20 }) {
    const { page = 1, limit = 20 } = pagination;
    const skip = (page - 1) * limit;

    const where = this.buildWhereClause(filters);

    const [appointments, total] = await Promise.all([
      prisma.appointment.findMany({
        where,
        include: {
          slot: true,
        },
        skip,
        take: parseInt(limit, 10),
        orderBy: {
          createdAt: "desc",
        },
      }),
      prisma.appointment.count({ where }),
    ]);

    // Aggregate medical documents
    const enrichedAppointments = await this._attachDocuments(appointments);

    return {
      appointments: enrichedAppointments,
      pagination: {
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Build where clause for filtering
   */
  buildWhereClause({
    patientId,
    doctorId,
    hospitalId,
    status,
    paymentStatus,
    consultationType,
    startDate,
    endDate,
    search,
    excludeRescheduled,
  }) {
    const where = {};

    if (patientId) {
      if (Array.isArray(patientId)) {
        where.patientId = { in: patientId };
      } else if (typeof patientId === 'object' && patientId !== null) {
        where.patientId = patientId;
      } else {
        where.patientId = patientId;
      }
    }

    if (doctorId) {
      if (Array.isArray(doctorId)) {
        where.doctorId = { in: doctorId };
      } else {
        where.doctorId = doctorId;
      }
    }

    if (hospitalId) {
      where.hospitalId = hospitalId;
    }

    // One status, or a comma-separated list such as "CONFIRMED,PENDING".
    if (status) {
      const statuses = String(status).split(",");
      where.status = statuses.length > 1 ? { in: statuses } : statuses[0];
    }

    // reschedule() leaves the old row CANCELLED; the summary does not count it.
    // notes is nullable, and NOT alone would also drop rows that have none.
    if (String(excludeRescheduled) === "true") {
      where.AND = [
        { OR: [{ notes: null }, { NOT: { notes: { endsWith: RESCHEDULED_NOTE } } }] },
      ];
    }

    if (paymentStatus) {
      where.paymentStatus = paymentStatus;
    }

    if (consultationType) {
      where.consultationType = consultationType;
    }

    if (startDate || endDate) {
      where.slot = {
        startTime: {},
      };
      if (startDate) {
        where.slot.startTime.gte = new Date(startDate);
      }
      if (endDate) {
        where.slot.startTime.lte = new Date(endDate);
      }
    }

    if (search) {
      // Note: appointment ids are UUIDs stored as strings; avoid case-insensitive ops.
      // This supports searching by appointmentId/patientId/doctorId/hospitalId.
      where.OR = [
        { id: { contains: String(search) } },
        { patientId: { contains: String(search) } },
        { doctorId: { contains: String(search) } },
        { hospitalId: { contains: String(search) } },
      ];
    }

    return where;
  }

  async findMatchingPatientIds(filters) {
    const appointments = await prisma.appointment.findMany({
      where: this.buildWhereClause(filters),
      distinct: ["patientId"],
      select: { patientId: true },
    });
    return appointments.map(({ patientId }) => patientId);
  }

  /**
   * Select the CSV fields from the same filtered appointments as the list.
   */
  async findExportRows(filters, appointmentIds, take) {
    const where = this.buildWhereClause(filters);
    if (appointmentIds) where.id = { in: appointmentIds };

    return prisma.appointment.findMany({
      where,
      take,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        patientId: true,
        doctorId: true,
        consultationType: true,
        status: true,
        paymentStatus: true,
        cancellationReason: true,
        reason: true,
        notes: true,
        createdAt: true,
        slot: { select: { startTime: true, endTime: true } },
      },
    });
  }

  async findById(id) {
    const appointment = await prisma.appointment.findUnique({
      where: { id },
      include: {
        slot: true,
      },
    });

    if (!appointment) return null;

    const [enriched] = await this._attachDocuments([appointment]);
    return enriched;
  }

  /**
   * Internal: Aggregates medical documents for multiple appointments via API Gateway.
   * Routes through Gateway to medical-records-service.
   */
  async _attachDocuments(appointments) {
    if (!appointments || appointments.length === 0) return appointments;

    const ids = appointments.map((a) => a.id);
    const GATEWAY_URL = process.env.BASE_URL; // e.g. http://localhost:8080/api/v1/
    const GATEWAY_SECRET = process.env.INTERNAL_SERVICE_SECRET;
    const TARGET_SECRET = process.env.INTERNAL_SECRET;

    if (!GATEWAY_URL || !GATEWAY_SECRET) {
      console.warn("[AppointmentService] Document aggregation skipped: BASE_URL or INTERNAL_SERVICE_SECRET not configured");
      return appointments.map((a) => ({ ...a, documents: [] }));
    }

    try {
      const baseUrl = GATEWAY_URL.endsWith("/") ? GATEWAY_URL : GATEWAY_URL + "/";
      
      // 1. Fetch Consultation Mappings (AppointmentID -> ConsultationID)
      let mappings = {};
      try {
        const consultUrl = `${baseUrl}consultations/bulk`;
        const consultRes = await axios.post(
          consultUrl,
          { ids },
          {
            headers: {
              "Content-Type": "application/json",
              "x-internal-service-key": GATEWAY_SECRET,
              "x-internal-secret": TARGET_SECRET,
            },
            timeout: 3000,
          }
        );
        
        const consultMap = consultRes.data?.data || {};
        Object.entries(consultMap).forEach(([key, consult]) => {
          if (consult && consult.appointmentId && consult.id) {
            mappings[consult.appointmentId] = consult.id;
          }
        });
      } catch (err) {
        console.warn("[AppointmentService] Failed to fetch consultation mappings:", err.message);
      }

      // 2. Fetch Aggregated Documents
      const docUrl = `${baseUrl}documents/appointments/bulk`;
      const response = await axios.post(
        docUrl,
        { ids, mappings },
        {
          headers: {
            "Content-Type": "application/json",
            "x-internal-service-key": GATEWAY_SECRET,
            "x-internal-secret": TARGET_SECRET,
          },
          timeout: 5000,
        }
      );

      const documentMap = response.data?.data || {};
      return appointments.map((a) => ({
        ...a,
        documents: documentMap[a.id] || [],
      }));
    } catch (error) {
      console.error(`[AppointmentService] Error fetching documents from ${GATEWAY_URL}:`, error.message);
      return appointments.map((a) => ({ ...a, documents: [] }));
    }
  }

  /**
   * Create a new appointment
   */
  async create(data) {
    // Check if slot exists and is available
    const slot = await slotService.findById(data.slotId);
    if (!slot) {
      throw ApiError.notFound("Slot not found");
    }

    if (slot.status !== "AVAILABLE") {
      throw ApiError.conflict("Slot is not available");
    }

    // Check if slot is locked by someone else
    if (slot.slotLock && slot.slotLock.expiresAt > new Date()) {
      if (slot.slotLock.lockedBy !== data.patientId) {
        throw ApiError.conflict("Slot is currently locked by another user");
      }
    }

    // Check if slot already has an appointment
    const existingAppointment = await prisma.appointment.findFirst({
      where: { 
        slotId: data.slotId,
        status: { not: "CANCELLED" }
      },
    });

    if (existingAppointment) {
      throw ApiError.conflict("Slot is already booked");
    }

    checkInsuranceSlot(slot, data.policySnapshot);
    const paymentMode = data.policySnapshot?.paymentMode;
    if (paymentMode === "PAY_LATER") {
      const msUntilStart = new Date(slot.startTime).getTime() - Date.now();
      if (msUntilStart < 4.5 * 60 * 60 * 1000) {
        throw ApiError.badRequest(
          "Pay Later is only available for appointments scheduled at least 4 hours 30 minutes in advance."
        );
      }
    }

    // Create appointment and update slot status in a transaction
    const appointment = await prisma.$transaction(async (tx) => {
      const newAppointment = await tx.appointment.create({
        data: {
          patientId: data.patientId,
          doctorId: data.doctorId,
          slotId: data.slotId,
          hospitalId: data.hospitalId,
          status: data.status || (data.paymentStatus === "PAID" ? "CONFIRMED" : "PENDING"),
          paymentStatus: data.paymentStatus || "PENDING",
          consultationType: data.consultationType || "VIDEO",
          reason: data.reason,
          notes: data.notes,
          familyMemberId: data.familyMemberId,
          policySnapshot: data.policySnapshot || null,
        },
        include: {
          slot: true,
        },
      });

      // Update slot status: BLOCKED for pending insurance / pay-later holds, BOOKED otherwise
      const initialSlotStatus =
        paymentMode === "INSURANCE" || paymentMode === "PAY_LATER" ? "BLOCKED" : "BOOKED";
      await tx.slot.update({
        where: { id: data.slotId },
        data: { status: initialSlotStatus },
      });

      // Remove slot lock if exists
      await slotService.unlockSlot(data.slotId);

      return newAppointment;
    });

    // Only schedule reminders and send booking notifications if the appointment is confirmed/paid or a completed booking (e.g. Pay Later).
    // For pending card checkouts (awaiting Stripe checkout payment), notifications must ONLY fire
    // once payment succeeds and the appointment is transitioned to CONFIRMED.
    const isUnpaidCardCheckout =
      appointment.status === "PENDING" &&
      appointment.paymentStatus === "PENDING" &&
      (data.paymentMethod === "card" ||
        appointment.paymentMethod === "card" ||
        paymentMode === "INSURANCE" ||
        paymentMode === "PAY_LATER");

    if (!isUnpaidCardCheckout) {
      this.dispatchBookingConfirmedNotifications(appointment).catch(() => {});
    } else if (paymentMode === "PAY_LATER") {
      schedulePayLaterReminders(appointment).catch((err) => {
        console.error("[AppointmentService] Failed to schedule Pay Later reminders:", err.message);
      });
    }

    return appointment;
  }

  /**
   * Dispatch booking confirmation notifications and schedule BullMQ + Redis reminders.
   * Safe and idempotent: can be invoked whenever an appointment is confirmed/paid or booked via Pay Later.
   */
  async dispatchBookingConfirmedNotifications(appointment) {
    if (!appointment) return;

    // 1. Schedule BullMQ reminders
    scheduleAppointmentReminders(appointment).catch((err) => {
      console.error("[AppointmentService] Failed to schedule BullMQ reminders:", err.message);
    });

    // 2. Fetch context and dispatch in-app notifications
    schedulerService.fetchAppointmentContext(appointment).then((context) => {
      // Patient: Appointment Booked
      schedulerService.notifyAppointmentParty(
        appointment,
        "PATIENT",
        "Appointment Booked",
        `Your appointment with Dr. ${context.doctorName} is booked for ${context.appointmentTime}.`,
        {
          type: "APPOINTMENT_BOOKED",
          sendEmail: true,
          status: appointment.status,
          paymentStatus: appointment.paymentStatus,
          doctorName: context.doctorName,
          patientName: context.patientName,
        }
      );

      // Doctor: New Appointment Booked
      schedulerService.notifyAppointmentParty(
        appointment,
        "DOCTOR",
        "New Appointment Booked",
        `${context.patientName} booked an appointment for ${context.appointmentTime}.`,
        {
          type: "APPOINTMENT_BOOKED",
          sendEmail: true,
          status: appointment.status,
          paymentStatus: appointment.paymentStatus,
          doctorName: context.doctorName,
          patientName: context.patientName,
        }
      );

      // Hospital Admin: New Appointment Booked
      schedulerService.notifyHospitalAdmins(
        appointment.hospitalId,
        "New Appointment Booked",
        `${context.patientName} booked an appointment with Dr. ${context.doctorName} for ${context.appointmentTime}.`,
        {
          appointmentId: appointment.id,
          type: "APPOINTMENT_BOOKED",
          status: appointment.status,
          paymentStatus: appointment.paymentStatus,
          doctorName: context.doctorName,
          patientName: context.patientName,
        }
      );

      // If already paid, also send Payment Received to Patient and Hospital Admin
      if (appointment.paymentStatus === "PAID") {
        schedulerService.notifyAppointmentParty(
          appointment,
          "PATIENT",
          "Payment Received",
          `Payment is complete for your appointment with Dr. ${context.doctorName} at ${context.appointmentTime}.`,
          {
            type: "PAYMENT_DONE",
            sendEmail: true,
            status: appointment.status,
            doctorName: context.doctorName,
            patientName: context.patientName,
          }
        );
        schedulerService.notifyHospitalAdmins(
          appointment.hospitalId,
          "Payment Received",
          `Payment received for ${context.patientName}'s appointment with Dr. ${context.doctorName} (${context.appointmentTime}).`,
          {
            appointmentId: appointment.id,
            type: "PAYMENT_DONE",
            status: appointment.status,
            doctorName: context.doctorName,
            patientName: context.patientName,
          }
        );
      }
    }).catch((err) => {
      console.error("[AppointmentService] Failed to dispatch booking notifications:", err.message);
    });
  }

  /**
   * Update appointment
   */
  async update(id, data) {
    const appointment = await this.findById(id);
    if (!appointment) {
      throw new Error("Appointment not found");
    }

    const updated = await prisma.appointment.update({
      where: { id },
      data: {
        ...(data.status && { status: data.status }),
        ...(data.paymentStatus && { paymentStatus: data.paymentStatus }),
        ...(data.consultationType && {
          consultationType: data.consultationType,
        }),
        ...(data.reason !== undefined && { reason: data.reason }),
        ...(data.notes !== undefined && { notes: data.notes }),
      },
      include: {
        slot: true,
      },
    });

    const isNewlyConfirmed = data.status === "CONFIRMED" && appointment.status !== "CONFIRMED";
    const isNewlyPaid = data.paymentStatus === "PAID" && appointment.paymentStatus !== "PAID";

    if (isNewlyConfirmed || isNewlyPaid) {
      this.dispatchBookingConfirmedNotifications(updated).catch(() => {});
    }

    return updated;
  }

  /**
   * Preview cancellation refund & deduction outcome before confirming (FOS Section 7.3 & 11)
   */
  async previewCancellation(id, actorRole = "PATIENT") {
    const appointment = await this.findById(id);
    if (!appointment) {
      throw ApiError.notFound("Appointment not found");
    }

    const PAYMENT_URL = process.env.PAYMENT_INSURANCE_SERVICE_URL || "http://localhost:3006";
    try {
      const res = await axios.get(`${PAYMENT_URL}/api/payments/stripe/refunds/preview`, {
        params: { appointmentId: id, actorRole },
        headers: {
          "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET || "",
        },
        timeout: 4000,
      });
      return res.data?.data || res.data;
    } catch (err) {
      console.warn("[AppointmentService] Failed to fetch refund preview from payment service:", err.message);
      // Fallback local calculation
      const slotStart = dayjs(appointment.slot?.startTime);
      const hoursUntil = slotStart.diff(dayjs(), "hour", true);
      const policy = appointment.policySnapshot || {
        freeCancellationHours: 4,
        lateCancellationFeePercent: 50,
        nearTimeNoShowHours: 1,
      };

      if (actorRole === "DOCTOR") {
        return {
          eligible: true,
          reasonCategory: "PROVIDER_CANCEL",
          deductionAmount: 0,
          refundableAmount: null,
          refundPercent: 100,
          summaryMessage: "Provider cancellation: 100% full refund.",
        };
      }

      if (hoursUntil >= policy.freeCancellationHours) {
        return {
          eligible: true,
          reasonCategory: "PATIENT_CANCEL_FREE_WINDOW",
          deductionAmount: 0,
          refundableAmount: null,
          refundPercent: 100,
          summaryMessage: "Free cancellation window: 100% full refund.",
        };
      } else if (hoursUntil >= policy.nearTimeNoShowHours) {
        return {
          eligible: true,
          reasonCategory: "PATIENT_LATE_CANCEL",
          deductionAmount: null,
          refundableAmount: null,
          refundPercent: 100 - policy.lateCancellationFeePercent,
          summaryMessage: `Late cancellation: ${policy.lateCancellationFeePercent}% deduction applies.`,
        };
      } else {
        return {
          eligible: false,
          reasonCategory: "PATIENT_NO_SHOW",
          deductionAmount: null,
          refundableAmount: 0,
          refundPercent: 0,
          summaryMessage: "Near-time cancellation (< 1 hour) is treated under no-show rule as non-refundable.",
        };
      }
    }
  }

  /**
   * Cancel appointment with FOS Refund & Reversal Lifecycle
   */
  async cancel(id, reason, actorRole = "PATIENT", userId = null) {
    const appointment = await this.findById(id);
    if (!appointment) {
      throw ApiError.notFound("Appointment not found");
    }

    if (appointment.status === "CANCELLED") {
      throw ApiError.badRequest("Appointment is already cancelled");
    }

    if (appointment.status === "COMPLETED") {
      throw ApiError.badRequest("Cannot cancel a completed appointment");
    }

    const normalizedActorRole = String(actorRole || "").toUpperCase();

    // 1. Call Payment-Insurance-Service to process cancellation refund & ledger reversal
    let refundOutcome = null;
    const PAYMENT_URL = process.env.PAYMENT_INSURANCE_SERVICE_URL || "http://localhost:3006";
    try {
      const pRes = await axios.post(
        `${PAYMENT_URL}/api/payments/stripe/internal/process-cancellation`,
        {
          appointmentId: id,
          cancelledBy: normalizedActorRole,
          cancellationReason: reason,
          slotStartTime: appointment.slot?.startTime,
        },
        {
          headers: {
            "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET || "",
            "x-user-id": userId || "SYSTEM",
            "x-user-role": normalizedActorRole,
          },
          timeout: 6000,
        }
      );
      refundOutcome = pRes.data;
    } catch (err) {
      console.warn("[AppointmentService] Note on cancellation refund execution:", err?.response?.data || err.message);
    }

    // Determine new payment status based on refund outcome
    let newPaymentStatus = appointment.paymentStatus;
    if (refundOutcome?.processed && refundOutcome?.refundableAmount > 0) {
      newPaymentStatus = refundOutcome.transactionStatus || (refundOutcome.refundPercent === 100 ? "REFUNDED" : "PARTIALLY_REFUNDED");
    }

    const cancellationReasonCode = refundOutcome?.reasonCategory || (normalizedActorRole === "DOCTOR" ? "PROVIDER_CANCEL" : "PATIENT_CANCEL_FREE_WINDOW");
    const cancellationDeduction = refundOutcome?.deductionAmount != null ? refundOutcome.deductionAmount : 0;
    const refundedAmount = refundOutcome?.refundableAmount != null ? refundOutcome.refundableAmount : 0;

    const result = await prisma.$transaction(async (tx) => {
      // Update appointment status with cancellation audit fields
      const updatedAppointment = await tx.appointment.update({
        where: { id },
        data: {
          status: "CANCELLED",
          paymentStatus: newPaymentStatus,
          cancellationReason: reason || null,
          cancellationReasonCode,
          cancellationDeduction,
          refundedAmount,
          cancelledAt: new Date(),
          cancelledBy: normalizedActorRole,
          notes: reason
            ? `${appointment.notes || ""}\nCancellation reason: ${reason}`.trim()
            : appointment.notes,
        },
        include: {
          slot: true,
        },
      });

      // Update slot status back to AVAILABLE
      await tx.slot.update({
        where: { id: appointment.slotId },
        data: { status: "AVAILABLE" },
      });

      return updatedAppointment;
    });

    // Remove all pending BullMQ reminder jobs for this appointment (ghost notification prevention)
    cancelAppointmentReminders(id).catch((err) => {
      console.error("[AppointmentService] Failed to cancel BullMQ reminders:", err.message);
    });

    // Notify parties with refund disclosure details
    schedulerService.fetchAppointmentContext(result).then((context) => {
      const targetRole = normalizedActorRole === "DOCTOR" ? "PATIENT" : "DOCTOR";
      let body;
      if (targetRole === "DOCTOR") {
        body = `${context.patientName} cancelled the appointment scheduled for ${context.appointmentTime}.`;
      } else {
        if (refundedAmount > 0) {
          body = `Dr. ${context.doctorName} cancelled your appointment scheduled for ${context.appointmentTime}. A 100% full refund of AED ${Number(refundedAmount).toFixed(2)} has been initiated to your card.`;
        } else {
          body = `Dr. ${context.doctorName} cancelled your appointment scheduled for ${context.appointmentTime}.`;
        }
      }

      schedulerService.notifyAppointmentParty(result, targetRole, "Appointment Cancelled", body, {
        status: "CANCELLED",
        type: "APPOINTMENT_CANCELLED",
        sendEmail: true,
        cancelledBy: normalizedActorRole,
        reason,
        reasonCategory: cancellationReasonCode,
        refundedAmount,
        deductionAmount: cancellationDeduction,
        doctorName: context.doctorName,
        patientName: context.patientName,
      });

      if (normalizedActorRole === "PATIENT") {
        const patientConfirmBody =
          refundedAmount > 0
            ? `Your appointment with Dr. ${context.doctorName} (${context.appointmentTime}) has been cancelled. A refund of AED ${Number(refundedAmount).toFixed(2)} has been initiated.`
            : `Your appointment with Dr. ${context.doctorName} (${context.appointmentTime}) has been cancelled.`;
        schedulerService.notifyAppointmentParty(result, "PATIENT", "Appointment Cancelled", patientConfirmBody, {
          status: "CANCELLED",
          type: "APPOINTMENT_CANCELLED",
          sendEmail: true,
          cancelledBy: normalizedActorRole,
          refundedAmount,
          deductionAmount: cancellationDeduction,
          doctorName: context.doctorName,
          patientName: context.patientName,
        });
      }

      schedulerService.notifyHospitalAdmins(
        result.hospitalId,
        "Appointment Cancelled",
        `Appointment for ${context.patientName} with Dr. ${context.doctorName} (${context.appointmentTime}) was cancelled by ${normalizedActorRole}.`,
        {
          appointmentId: result.id,
          status: "CANCELLED",
          type: "APPOINTMENT_CANCELLED",
          cancelledBy: normalizedActorRole,
          refundedAmount,
          doctorName: context.doctorName,
          patientName: context.patientName,
        }
      );
    }).catch((err) => {
      console.error("[AppointmentService] Failed to send cancellation notification:", err.message);
    });

    return {
      ...result,
      refundOutcome,
    };
  }

  /**
   * Reschedule appointment (cancel old and create new)
   */
  async reschedule(appointmentId, newSlotId, actorRole = "PATIENT") {
    const appointment = await this.findById(appointmentId);
    if (!appointment) {
      throw new Error("Appointment not found");
    }

    if (appointment.status === "COMPLETED") {
      throw new Error("Cannot reschedule a completed appointment");
    }

    if (appointment.status === "CANCELLED") {
      throw new Error("Cannot reschedule a cancelled appointment");
    }

    // FOS 20 Sep 2026 policy rule: Enforce freeCancellationHours (default 4h) cutoff for patient reschedules
    const normalizedActorRole = String(actorRole || "PATIENT").toUpperCase();
    const freeRescheduleHours = Number(appointment.policySnapshot?.freeCancellationHours ?? 4);
    const cutoffMinutes = Math.max(5, freeRescheduleHours * 60);
    const startTime = dayjs(appointment.slot.startTime);
    if (normalizedActorRole === "PATIENT" && startTime.diff(dayjs(), "minute") < cutoffMinutes) {
      throw ApiError.badRequest(
        `Cannot reschedule within ${freeRescheduleHours} hours of the appointment start time.`
      );
    }

    // Check new slot availability
    const newSlot = await slotService.findById(newSlotId);
    if (!newSlot) {
      throw new Error("New slot not found");
    }

    checkInsuranceSlot(newSlot, appointment.policySnapshot);
    if (newSlot.status !== "AVAILABLE") {
      throw new Error("New slot is not available");
    }

    const newAppointment = await prisma.$transaction(async (tx) => {
      // Cancel old appointment and free old slot
      await tx.appointment.update({
        where: { id: appointmentId },
        data: {
          status: "CANCELLED",
          notes: `${appointment.notes || ""}\nRescheduled to new slot`.trim(),
        },
      });

      await tx.slot.update({
        where: { id: appointment.slotId },
        data: { status: "AVAILABLE" },
      });

      const previousRescheduleCount = Number(appointment.policySnapshot?.rescheduleCount ?? 0);
      const nextPolicySnapshot = {
        ...(appointment.policySnapshot && typeof appointment.policySnapshot === "object"
          ? appointment.policySnapshot
          : {}),
        rescheduleCount: previousRescheduleCount + 1,
      };

      // Create new appointment
      const newAppointment = await tx.appointment.create({
        data: {
          patientId: appointment.patientId,
          doctorId: appointment.doctorId,
          hospitalId: appointment.hospitalId,
          slotId: newSlotId,
          policySnapshot: nextPolicySnapshot,
          status:
            appointment.paymentStatus === "PAID" ? "CONFIRMED" : "PENDING",
          paymentStatus: appointment.paymentStatus,
          consultationType: appointment.consultationType,
          reason: appointment.reason,
          familyMemberId: appointment.familyMemberId,
          notes: `Rescheduled from appointment ${appointmentId}`,
        },
        include: {
          slot: true,
        },
      });

      // Update new slot status
      await tx.slot.update({
        where: { id: newSlotId },
        data: { status: "BOOKED" },
      });

      return newAppointment;
    });

    // Remove BullMQ reminders for the old appointment to prevent ghost notifications
    cancelAppointmentReminders(appointmentId).catch((err) => {
      console.error("[AppointmentService] Failed to cancel BullMQ reminders for old appointment:", err.message);
    });

    // Schedule BullMQ reminders for the new appointment
    scheduleAppointmentReminders(newAppointment).catch((err) => {
      console.error("[AppointmentService] Failed to schedule BullMQ reminders for new appointment:", err.message);
    });

    // If this appointment had an insurance verification, flag it for re-verification (date/slot changed)
    if (process.env.PAYMENT_INSURANCE_SERVICE_URL) {
      axios.post(
        `${process.env.PAYMENT_INSURANCE_SERVICE_URL}/internal/insurance/appointment/${appointmentId}/recheck`,
        { reason: `Appointment rescheduled to slot ${newSlotId}.`, actorRole: actorRole || "PATIENT" },
        {
          headers: process.env.INTERNAL_SERVICE_SECRET
            ? { "x-internal-sig": process.env.INTERNAL_SERVICE_SECRET }
            : {},
          timeout: 3000,
        }
      ).catch((err) => {
        console.warn("[AppointmentService] Insurance recheck hook skipped:", err.message);
      });
    }

    schedulerService.fetchAppointmentContext(newAppointment).then((context) => {
      const normalizedActorRole = String(actorRole || "").toUpperCase();
      const targetRole = normalizedActorRole === "DOCTOR" ? "PATIENT" : "DOCTOR";
      const body = targetRole === "DOCTOR"
        ? `${context.patientName} rescheduled the appointment to ${context.appointmentTime}.`
        : `Dr. ${context.doctorName} rescheduled your appointment to ${context.appointmentTime}.`;

      schedulerService.notifyAppointmentParty(newAppointment, targetRole, "Appointment Rescheduled", body, {
        previousAppointmentId: appointmentId,
        status: newAppointment.status,
        type: "APPOINTMENT_RESCHEDULED",
        sendEmail: true,
        rescheduledBy: normalizedActorRole || "PATIENT",
        doctorName: context.doctorName,
        patientName: context.patientName,
      });
    }).catch((err) => {
      console.error("[AppointmentService] Failed to send reschedule notification:", err.message);
    });

    return newAppointment;
  }

  /**
   * Confirm appointment (typically after payment)
   */
  async confirm(id) {
    const appointment = await this.findById(id);
    if (!appointment) {
      throw new Error("Appointment not found");
    }

    if (appointment.status === "CONFIRMED") {
      return appointment;
    }

    if (appointment.status === "CANCELLED") {
      throw new Error("Cannot confirm a cancelled appointment");
    }

    const updatedAppointment = await prisma.appointment.update({
      where: { id },
      data: {
        status: "CONFIRMED",
        paymentStatus: appointment.paymentStatus === "PENDING" ? "PAID" : appointment.paymentStatus,
      },
      include: {
        slot: true,
      },
    });

    this.dispatchBookingConfirmedNotifications(updatedAppointment).catch(() => {});

    return updatedAppointment;
  }

  /**
   * Mark appointment as completed
   */
  async complete(id) {
    const appointment = await this.findById(id);
    if (!appointment) {
      throw new Error("Appointment not found");
    }

    if (appointment.status === "COMPLETED") {
      return appointment;
    }

    if (appointment.status === "CANCELLED") {
      throw new Error("Cannot complete a cancelled appointment");
    }

    // Atomically update the status only if it's not already COMPLETED
    // This prevents duplicate notifications if multiple completion requests arrive simultaneously
    const updated = await prisma.appointment.updateMany({
      where: { 
        id, 
        status: { not: "COMPLETED" } 
      },
      data: {
        status: "COMPLETED",
      }
    });

    // If count is 0, it means it was already COMPLETED or doesn't exist
    if (updated.count === 0) {
      // Re-fetch to return the current state
      return this.findById(id);
    }

    const finalAppointment = await this.findById(id);
    if (!finalAppointment) return null;

    schedulerService.fetchAppointmentContext(finalAppointment).then((context) => {
      schedulerService.notifyAppointmentParty(
        finalAppointment,
        "DOCTOR",
        "Appointment Completed",
        `Your appointment with ${context.patientName} has been completed.`,
        {
          status: "COMPLETED",
          type: "APPOINTMENT_COMPLETED",
          doctorName: context.doctorName,
          patientName: context.patientName,
        }
      );
      schedulerService.notifyAppointmentParty(
        finalAppointment,
        "PATIENT",
        "Appointment Completed",
        `Your consultation with Dr. ${context.doctorName} has been completed.`,
        {
          status: "COMPLETED",
          type: "APPOINTMENT_COMPLETED",
          doctorName: context.doctorName,
          patientName: context.patientName,
        }
      );
    }).catch((err) => {
      console.error("[AppointmentService] Failed to send completion notifications:", err.message);
    });

    return finalAppointment;
  }

  /**
   * Mark missed appointments as no-show (grace window passed, status still CONFIRMED/PENDING, no action taken).
   * Delegates to schedulerService.triggerNoShowCheck so consultation attendance and provider no-shows are respected.
   * @param {string} [doctorId] - Optional: only mark appointments for this doctor
   * @returns {Promise<Object>} { count: number of appointments transitioned }
   */
  async markMissedAsNoShow(doctorId) {
    const graceCutoff = new Date(Date.now() - 10 * 60 * 1000);
    const where = {
      status: { in: ["CONFIRMED", "PENDING"] },
      slot: {
        startTime: { lte: graceCutoff },
      },
    };
    if (doctorId) where.doctorId = doctorId;

    const missed = await prisma.appointment.findMany({
      where,
      include: { slot: true },
      orderBy: { slot: { startTime: "asc" } },
      take: 200,
    });

    let count = 0;
    for (const apt of missed) {
      try {
        const result = await schedulerService.triggerNoShowCheck(apt);
        if (result?.outcome === "NO_SHOW" || result?.outcome === "PROVIDER_NO_SHOW") {
          count += 1;
        }
      } catch (err) {
        console.error(`[AppointmentService] Failed no-show check for ${apt.id}:`, err.message);
      }
    }

    return { count };
  }

  /**
   * Mark appointment as no-show
   */
  async markNoShow(id) {
    const appointment = await this.findById(id);
    if (!appointment) {
      throw new Error("Appointment not found");
    }

    if (appointment.status === "COMPLETED") {
      throw new Error("Cannot mark a completed appointment as no-show");
    }
    if (appointment.status === "CANCELLED") {
      throw new Error("Cannot mark a cancelled appointment as no-show");
    }
    if (appointment.status === "NO_SHOW") {
      return appointment;
    }

    const claim = await prisma.appointment.updateMany({
      where: {
        id,
        status: { in: ["CONFIRMED", "PENDING"] },
      },
      data: {
        status: "NO_SHOW",
      },
    });

    const updated = await this.findById(id);
    if (claim.count > 0 && updated) {
      this._notifyNoShow(updated);
    }
    return updated;
  }

  _notifyNoShow(appointment) {
    schedulerService.fetchAppointmentContext(appointment).then((context) => {
      const payload = {
        status: "NO_SHOW",
        type: "APPOINTMENT_NO_SHOW",
        doctorName: context.doctorName,
        patientName: context.patientName,
      };
      schedulerService.notifyAppointmentParty(
        appointment,
        "DOCTOR",
        "Appointment No-Show",
        `${context.patientName} did not attend the appointment scheduled for ${context.appointmentTime}.`,
        payload
      );
      schedulerService.notifyAppointmentParty(
        appointment,
        "PATIENT",
        "Appointment No-Show",
        `Your appointment with Dr. ${context.doctorName} was marked as no-show.`,
        { ...payload, sendEmail: true }
      );
      if (appointment.hospitalId) {
        schedulerService.notifyHospitalAdmins(
          appointment.hospitalId,
          "Appointment No-Show",
          `${context.patientName} did not attend their appointment with Dr. ${context.doctorName} (${context.appointmentTime}).`,
          { ...payload, appointmentId: appointment.id }
        );
      }
    }).catch((err) => {
      console.error("[AppointmentService] Failed to send no-show notifications:", err.message);
    });
  }
  async getHospitalPatients(hospitalId, pagination = { page: 1, limit: 20 }) {
    const { page = 1, limit = 20 } = pagination;
    const skip = (page - 1) * limit;

    console.log(hospitalId, "Service Hospital ID");

    // 1. Get unique patient IDs from appointments for this hospital
    // We use distinct to get unique patients who have visited this hospital
    const [appointments, groups] = await Promise.all([
      prisma.appointment.findMany({
        where: { hospitalId },
        distinct: ["patientId"],
        select: {
          patientId: true,
          createdAt: true,
        },
        orderBy: {
          createdAt: "desc",
        },
        skip,
        take: parseInt(limit, 10),
      }),
      // For total count of unique patients
      prisma.appointment.groupBy({
        by: ["patientId"],
        where: { hospitalId },
      }),
    ]);

    const patients = appointments.map((apt) => ({
      id: apt.patientId,
      createdAt: apt.createdAt,
    }));

    const total = groups.length;

    console.log("Patients Found (IDs only)------", patients.length);

    return {
      patients,
      pagination: {
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get all unique patient ids for a hospital, ordered by most recent appointment.
   * Used for server-side search over patient profiles (via profile-service bulk lookups).
   */
  async getAllHospitalPatientIds(hospitalId) {
    const groups = await prisma.appointment.groupBy({
      by: ["patientId"],
      where: { hospitalId },
      _max: { createdAt: true },
      orderBy: { _max: { createdAt: "desc" } },
    });

    return groups
      .map((g) => ({
        id: g.patientId,
        lastVisit: g._max?.createdAt || null,
      }))
      .filter((g) => Boolean(g.id));
  }

  async getPreviouslyConsultedDoctors(patientId) {
    const groups = await prisma.appointment.groupBy({
      by: ["doctorId"],
      where: {
        patientId,
      },
      _max: {
        createdAt: true,
      },
      orderBy: {
        _max: {
          createdAt: "desc",
        },
      },
    });

    return groups.map((g) => ({
      doctorId: g.doctorId,
      lastConsultedAt: g._max?.createdAt || null,
    }));
  }

  /**
   * Extend the appointment duration
   */
  async extend(id) {
    const appointment = await this.findById(id);
    if (!appointment) {
      throw ApiError.notFound("Appointment not found");
    }

    if (appointment.status === "CANCELLED" || appointment.status === "COMPLETED") {
      throw ApiError.badRequest(`Cannot extend a ${appointment.status.toLowerCase()} appointment`);
    }

    if (appointment.extend_used) {
      throw ApiError.badRequest("Extension already used for this appointment");
    }

    // Default 5 minutes per user request
    const durationMinutes = parseInt(process.env.CALL_EXTEND_DURATION_MINUTES || "5", 10);
    
    const availability = await slotService.checkNextSlotAvailability(
      appointment.doctorId,
      appointment.slot.endTime,
      durationMinutes
    );

    if (!availability.available) {
      const err = new Error("The next appointment slot is booked. Call cannot be extended.");
      err.statusCode = 409;
      err.reason = "NEXT_SLOT_BOOKED";
      throw err;
    }

    return prisma.$transaction(async (tx) => {
      // Update the slot end time
      const newEndTime = dayjs(appointment.slot.endTime).add(durationMinutes, "minute").toDate();
      
      await tx.slot.update({
        where: { id: appointment.slotId },
        data: { endTime: newEndTime },
      });

      // Mark extension as used
      const updatedAppointment = await tx.appointment.update({
        where: { id },
        data: { extend_used: true },
        include: { slot: true },
      });

      // Notify consultation-service to broadcast
      try {
        const gatewayBase = process.env.BASE_URL;
        const base = gatewayBase
          ? (gatewayBase.endsWith("/") ? gatewayBase : `${gatewayBase}/`)
          : null;
        console.log(`[BROADCAST DEBUG] Initiating extension broadcast for Appointment: ${id}`);
        if (!base) {
          throw new Error("BASE_URL is not configured for gateway-routed consultation broadcast");
        }

        const targetUrl = `${base}consultations/appointment/${id}/broadcast-extension`;
        console.log(`[BROADCAST DEBUG] Target URL: ${targetUrl}`);

        await axios.post(targetUrl, {
          newEndTime,
          extendedByMinutes: durationMinutes,
        }, {
          headers: {
            ...(process.env.INTERNAL_SERVICE_SECRET
              ? { "x-internal-service-key": process.env.INTERNAL_SERVICE_SECRET }
              : {}),
            ...(process.env.INTERNAL_SECRET ? { "x-internal-secret": process.env.INTERNAL_SECRET } : {}),
          },
        });
        
        console.log(`[BROADCAST DEBUG] Extension broadcast successful for Appointment: ${id}`);
      } catch (e) {
        process.stdout.write(`\x1b[31m[BROADCAST ERROR] Failed to notify Consultation Service for Appointment: ${id}\x1b[0m\n`);
        process.stdout.write(`\x1b[31m[BROADCAST ERROR] Error Details: ${e.message}\x1b[0m\n`);
        if (e.response) {
          process.stdout.write(`\x1b[31m[BROADCAST ERROR] Response Status: ${e.response.status}\x1b[0m\n`);
          process.stdout.write(`\x1b[31m[BROADCAST ERROR] Response Data: ${JSON.stringify(e.response.data)}\x1b[0m\n`);
        }
      }

      return updatedAppointment;
    });
  }

  /**
   * Compute comprehensive doctor appointment statistics
   */
  async getDoctorStats(doctorId, { now = new Date() } = {}) {
    const todayStart = dayjs(now).startOf("day").toDate();
    const todayEnd = dayjs(now).endOf("day").toDate();

    const yesterdayStart = dayjs(now).subtract(1, "day").startOf("day").toDate();
    const yesterdayEnd = dayjs(now).subtract(1, "day").endOf("day").toDate();

    const thisMonthStart = dayjs(now).startOf("month").toDate();
    const thisMonthEnd = dayjs(now).endOf("month").toDate();

    // Fetch all doctor appointment records with status and slot time
    const appointments = await prisma.appointment.findMany({
      where: { doctorId },
      select: {
        id: true,
        status: true,
        slot: {
          select: {
            startTime: true,
            endTime: true,
          },
        },
      },
    });

    const stats = {
      today: { total: 0, completed: 0, noShow: 0, cancelled: 0 },
      yesterday: { total: 0, completed: 0, rate: 0 },
      thisMonth: { total: 0, completed: 0 },
      allTime: {
        total: appointments.length,
        completed: 0,
        cancelled: 0,
        noShow: 0,
        completionRate: 0,
        noShowRate: 0,
        cancellationRate: 0,
        avgDurationMinutes: 0,
      },
      trend: [],
    };

    // Initialize 6 monthly buckets for trend (oldest to newest)
    const trendBuckets = [];
    for (let i = 5; i >= 0; i--) {
      const monthDate = dayjs(now).subtract(i, "month");
      trendBuckets.push({
        label: monthDate.format("MMM"),
        yearMonth: monthDate.format("YYYY-MM"),
        start: monthDate.startOf("month").toDate(),
        end: monthDate.endOf("month").toDate(),
        total: 0,
        completed: 0,
      });
    }

    let totalCompletedDurationMs = 0;
    let completedWithDurationCount = 0;

    for (const apt of appointments) {
      const status = apt.status;
      const startTime = apt.slot?.startTime ? new Date(apt.slot.startTime) : null;
      const endTime = apt.slot?.endTime ? new Date(apt.slot.endTime) : null;

      // All-time counts
      if (status === "COMPLETED") {
        stats.allTime.completed++;
        if (startTime && endTime) {
          const duration = endTime.getTime() - startTime.getTime();
          if (duration > 0) {
            totalCompletedDurationMs += duration;
            completedWithDurationCount++;
          }
        }
      } else if (status === "CANCELLED") {
        stats.allTime.cancelled++;
      } else if (status === "NO_SHOW") {
        stats.allTime.noShow++;
      }

      if (startTime) {
        // Today
        if (startTime >= todayStart && startTime <= todayEnd) {
          stats.today.total++;
          if (status === "COMPLETED") stats.today.completed++;
          else if (status === "NO_SHOW") stats.today.noShow++;
          else if (status === "CANCELLED") stats.today.cancelled++;
        }

        // Yesterday
        if (startTime >= yesterdayStart && startTime <= yesterdayEnd) {
          stats.yesterday.total++;
          if (status === "COMPLETED") stats.yesterday.completed++;
        }

        // This Month
        if (startTime >= thisMonthStart && startTime <= thisMonthEnd) {
          stats.thisMonth.total++;
          if (status === "COMPLETED") stats.thisMonth.completed++;
        }

        // Trend buckets
        for (const bucket of trendBuckets) {
          if (startTime >= bucket.start && startTime <= bucket.end) {
            bucket.total++;
            if (status === "COMPLETED") bucket.completed++;
            break;
          }
        }
      }
    }

    // Rates & Averages
    if (stats.allTime.total > 0) {
      stats.allTime.completionRate = Math.round((stats.allTime.completed / stats.allTime.total) * 100);
      stats.allTime.noShowRate = Math.round((stats.allTime.noShow / stats.allTime.total) * 100);
      stats.allTime.cancellationRate = Math.round((stats.allTime.cancelled / stats.allTime.total) * 100);
    }

    if (stats.yesterday.total > 0) {
      stats.yesterday.rate = Math.round((stats.yesterday.completed / stats.yesterday.total) * 100);
    }

    stats.allTime.avgDurationMinutes = completedWithDurationCount > 0
      ? Math.round(totalCompletedDurationMs / (completedWithDurationCount * 60 * 1000))
      : 15;

    stats.trend = trendBuckets.map(({ label, total, completed }) => ({
      label,
      total,
      completed,
    }));

    return stats;
  }

  /**
   * Called only by payment-insurance-service's Stripe webhook handler, once a
   * checkout's outcome is known. Atomically confirms-and-marks-paid, or
   * cancels-and-frees-the-slot — bypassing the 5-minute cancel-cutoff guard in
   * cancel(), because this isn't a patient-initiated cancellation, it's cleanup
   * for a payment that never completed. Idempotent: safe to call more than once
   * with the same outcome (e.g. on a webhook retry).
   */
  async applyPaymentOutcome(id, outcome) {
    const appointment = await this.findById(id);
    if (!appointment) {
      const err = new Error("Appointment not found");
      err.statusCode = 404;
      throw err;
    }

    if (outcome === "PAID") {
      if (
        (appointment.status === "CONFIRMED" ||
          appointment.status === "COMPLETED" ||
          appointment.status === "NO_SHOW") &&
        appointment.paymentStatus === "PAID"
      ) {
        return appointment; // already applied — idempotent no-op
      }
      if (appointment.status === "CANCELLED") {
        const err = new Error("Cannot mark a cancelled appointment as paid — it was already cancelled before payment confirmation arrived.");
        err.statusCode = 409;
        err.code = "APPOINTMENT_ALREADY_CANCELLED";
        throw err;
      }

      const nextStatus =
        appointment.status === "COMPLETED" || appointment.status === "NO_SHOW"
          ? appointment.status
          : "CONFIRMED";
      const updated = await prisma.$transaction(async (tx) => {
        const appt = await tx.appointment.update({
          where: { id },
          data: { status: nextStatus, paymentStatus: "PAID" },
          include: { slot: true },
        });
        await tx.slot.update({
          where: { id: appointment.slotId },
          data: { status: "BOOKED" },
        });
        return appt;
      });

      this.dispatchBookingConfirmedNotifications(updated).catch((err) => {
        console.error("[AppointmentService] dispatchBookingConfirmedNotifications failed:", err.message);
      });

      return updated;
    }

    if (outcome === "FAILED") {
      if (appointment.status === "CANCELLED") {
        return appointment; // already applied — idempotent no-op
      }
      if (appointment.status === "CONFIRMED" || appointment.status === "COMPLETED") {
        // Payment already succeeded and was confirmed by an earlier event —
        // a late/out-of-order "failed" event must never undo a completed booking.
        return appointment;
      }

      return prisma.$transaction(async (tx) => {
        const updated = await tx.appointment.update({
          where: { id },
          data: { status: "CANCELLED", paymentStatus: "FAILED" },
          include: { slot: true },
        });
        await tx.slot.update({
          where: { id: appointment.slotId },
          data: { status: "AVAILABLE" },
        });
        await slotService.unlockSlot(appointment.slotId);
        return updated;
      });
    }

    const err = new Error(`Unknown payment outcome: ${outcome}`);
    err.statusCode = 400;
    throw err;
  }
}

module.exports = new AppointmentService();
