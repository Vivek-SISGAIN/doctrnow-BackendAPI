/**
 * ticket.notification.js
 *
 * Fires IN_APP and PUSH notifications for support ticket lifecycle events.
 * All calls route through the API Gateway → notification-service.
 *
 * Events:
 *  - TICKET_CREATED     → notify target admins (HOSPITAL_ADMIN for hospital L1 tickets, else SUPER_ADMIN)
 *  - TICKET_ESCALATED   → notify SUPER_ADMIN + ticket owner
 *  - STATUS_UPDATED     → notify the ticket owner (and target admins if owner closed it)
 *  - REPLY_FROM_ADMIN   → notify the ticket owner
 *  - REPLY_FROM_USER    → notify target admins + confirmation to user
 */

import axios from "axios";
import { randomUUID } from "crypto";

const CHANNELS = ["IN_APP", "PUSH"];

function buildInternalHeaders() {
  const secret = process.env.INTERNAL_SERVICE_SECRET || "";
  return {
    "X-Correlation-ID": randomUUID(),
    "x-internal-secret": secret,
    "x-internal-service-key": secret,
    "Content-Type": "application/json",
  };
}

const GATEWAY = () => {
  const gw = process.env.API_GATEWAY;
  if (!gw) throw new Error("[TicketNotification] API_GATEWAY env var is not set");
  return gw;
};

/**
 * Post a single notification for one userId via the gateway.
 */
async function sendSingle({ userId, title, body, payload }) {
  try {
    await axios.post(
      `${GATEWAY()}/notifications/single`,
      { userId, channels: CHANNELS, title, body, payload },
      { headers: buildInternalHeaders(), timeout: 5000 }
    );
  } catch (err) {
    console.warn("[TicketNotification] sendSingle failed:", err?.response?.data || err?.message);
  }
}

/**
 * Broadcast to the appropriate admin audience for a ticket:
 * - HOSPITAL_ADMIN scope (with hospitalId) -> Hospital Admins of that hospital
 * - SUPER_ADMIN scope -> Platform Super Admins
 */
async function broadcastToTargetAdmins({ ticket, title, body, payload, forceSuperAdmin = false }) {
  const isHospitalScoped =
    !forceSuperAdmin &&
    ticket?.targetScope === "HOSPITAL_ADMIN" &&
    Boolean(ticket?.hospitalId);

  const requestBody = isHospitalScoped
    ? {
        roles: ["HOSPITAL_ADMIN"],
        hospitalId: ticket.hospitalId,
        channels: CHANNELS,
        title,
        body,
        payload: { ...payload, route: "/support" },
      }
    : {
        roles: ["SUPER_ADMIN"],
        channels: CHANNELS,
        title,
        body,
        payload,
      };

  try {
    await axios.post(`${GATEWAY()}/notifications/broadcast`, requestBody, {
      headers: buildInternalHeaders(),
      timeout: 5000,
    });
  } catch (err) {
    console.warn("[TicketNotification] broadcastToTargetAdmins failed:", err?.response?.data || err?.message);
  }
}

// ─── Event Handlers ──────────────────────────────────────────────────────────

/**
 * Called when a user creates a new ticket.
 */
export async function notifyTicketCreated({ ticket }) {
  await broadcastToTargetAdmins({
    ticket,
    title: `New Support Ticket: ${ticket.category.replace(/_/g, " ")}`,
    body: `[${ticket.ticketCode}] ${ticket.subject}`,
    payload: {
      type: "SUPPORT_TICKET",
      event: "TICKET_CREATED",
      ticketId: ticket.id,
      ticketCode: ticket.ticketCode,
      route: `/support/tickets/${ticket.id}`,
    },
  });
}

/**
 * Called when a Hospital Admin escalates a ticket to Platform Super Admin.
 */
export async function notifyTicketEscalated({ ticket }) {
  await broadcastToTargetAdmins({
    ticket,
    forceSuperAdmin: true,
    title: `Escalated Support Ticket: ${ticket.ticketCode}`,
    body: `[${ticket.ticketCode}] ${ticket.subject} (Escalated by Hospital Admin)`,
    payload: {
      type: "SUPPORT_TICKET",
      event: "TICKET_ESCALATED",
      ticketId: ticket.id,
      ticketCode: ticket.ticketCode,
      route: `/support/tickets/${ticket.id}`,
    },
  });

  await sendSingle({
    userId: ticket.userId,
    title: `Ticket ${ticket.ticketCode} Escalated`,
    body: `Your ticket has been escalated to DoctrNow Platform Support.`,
    payload: {
      type: "SUPPORT_TICKET",
      event: "TICKET_ESCALATED",
      ticketId: ticket.id,
      ticketCode: ticket.ticketCode,
      route: `/support/ticket`,
    },
  });
}

/**
 * Called when admin or user updates ticket status.
 */
export async function notifyStatusUpdated({ ticket, newStatus, actorRole }) {
  const readableStatus = newStatus.replace(/_/g, " ");
  const upperRole = (actorRole || "").toUpperCase();
  const isAdminAction =
    upperRole === "SUPER_ADMIN" ||
    (upperRole === "HOSPITAL_ADMIN" && ticket.targetScope === "HOSPITAL_ADMIN");

  await sendSingle({
    userId: ticket.userId,
    title: isAdminAction ? `Ticket ${ticket.ticketCode} Updated` : `Ticket Closed Successfully`,
    body: isAdminAction
      ? `Your support ticket is now "${readableStatus}".`
      : `You have successfully closed ticket ${ticket.ticketCode}.`,
    payload: {
      type: "SUPPORT_TICKET",
      event: "STATUS_UPDATED",
      ticketId: ticket.id,
      ticketCode: ticket.ticketCode,
      newStatus,
      route: `/support/ticket`,
    },
  });

  if (newStatus === "closed" && !isAdminAction) {
    await broadcastToTargetAdmins({
      ticket,
      title: `Ticket Closed by User: ${ticket.ticketCode}`,
      body: `The user has closed their ticket: "${ticket.subject}".`,
      payload: {
        type: "SUPPORT_TICKET",
        event: "STATUS_UPDATED",
        ticketId: ticket.id,
        ticketCode: ticket.ticketCode,
        newStatus,
        route: `/support/tickets/${ticket.id}`,
      },
    });
  }
}

/**
 * Called when admin adds a reply.
 * Notifies the ticket owner (user).
 */
export async function notifyAdminReplied({ ticket }) {
  await sendSingle({
    userId: ticket.userId,
    title: `New Reply on ${ticket.ticketCode}`,
    body: `The support team has replied to your ticket: "${ticket.subject}".`,
    payload: {
      type: "SUPPORT_TICKET",
      event: "REPLY_FROM_ADMIN",
      ticketId: ticket.id,
      ticketCode: ticket.ticketCode,
      route: `/support/ticket`,
    },
  });
}

/**
 * Called when the user (patient/doctor/hospital-admin owner) adds a reply.
 * Notifies target admins AND provides a confirmation to the user.
 */
export async function notifyUserReplied({ ticket }) {
  await broadcastToTargetAdmins({
    ticket,
    title: `User replied on ${ticket.ticketCode}`,
    body: `New message on ticket: "${ticket.subject}".`,
    payload: {
      type: "SUPPORT_TICKET",
      event: "REPLY_FROM_USER",
      ticketId: ticket.id,
      ticketCode: ticket.ticketCode,
      route: `/support/tickets/${ticket.id}`,
    },
  });

  await sendSingle({
    userId: ticket.userId,
    title: `Message Sent: ${ticket.ticketCode}`,
    body: `Your comment has been added to the ticket.`,
    payload: {
      type: "SUPPORT_TICKET",
      event: "REPLY_CONFIRMATION",
      ticketId: ticket.id,
      ticketCode: ticket.ticketCode,
      route: `/support/ticket`,
    },
  });
}
