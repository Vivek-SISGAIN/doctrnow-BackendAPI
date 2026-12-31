/**
 * ticket.service.js
 *
 * Core business logic for Support Tickets.
 *
 * KEY DESIGN:
 *  - All DB operations use Prisma (super_admin_db PostgreSQL).
 *  - After DB queries, user profiles are fetched via profile.integration.js
 *    (which routes through the API Gateway) and merged into the response.
 *  - Notification triggers delegate to ticket.notification.js.
 */

import prisma from "../prisma/client.js";
import { fetchUserProfile, fetchUserProfilesBatch } from "./profile.integration.js";
import {
  notifyTicketCreated,
  notifyTicketEscalated,
  notifyStatusUpdated,
  notifyAdminReplied,
  notifyUserReplied,
} from "./ticket.notification.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Generate the next sequential ticket code: TK-001, TK-002, ...
 */
async function generateTicketCode() {
  const count = await prisma.supportTicket.count();
  const next = count + 1;
  return `TK-${String(next).padStart(3, "0")}`;
}

/**
 * Convert frontend category string (with spaces) to Prisma enum value (underscores).
 * "Booking Issue" → "Booking_Issue"
 */
function toCategoryEnum(cat) {
  return cat?.replace(/ /g, "_");
}

/**
 * Convert Prisma enum category back to display string.
 * "Booking_Issue" → "Booking Issue"
 */
function fromCategoryEnum(cat) {
  return cat?.replace(/_/g, " ");
}

/**
 * Map a raw Prisma ticket + its profile data to the final API shape.
 */
function formatTicket(ticket, profileMap = {}) {
  const profile = profileMap[ticket.userId] ?? null;

  return {
    id: ticket.id,
    ticketCode: ticket.ticketCode,
    category: fromCategoryEnum(ticket.category),
    subject: ticket.subject,
    description: ticket.description,
    status: ticket.status,
    priority: ticket.priority,
    hospitalId: ticket.hospitalId ?? null,
    targetScope: ticket.targetScope ?? "SUPER_ADMIN",
    escalatedAt: ticket.escalatedAt ?? null,
    assignedToId: ticket.assignedToId ?? null,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    // Aggregated user info — no extra API call required by frontend
    user: profile
      ? {
        profileId: profile.profileId ?? null,
        userId: profile.userId,
        name: `${profile.firstName} ${profile.lastName}`.trim() || profile.email || "User",
        email: profile.email,
        phone: profile.phone,
        avatarUrl: profile.avatarUrl,
        hospitalId: profile.hospitalId ?? ticket.hospitalId ?? null,
        mrn: profile.mrn ?? null,
        specialization: profile.specialization ?? null,
        licenseNumber: profile.licenseNumber ?? null,
        emiratesId: profile.emiratesId ?? null,
        gender: profile.gender ?? null,
        role: ticket.userRole,
      }
      : {
        profileId: null,
        userId: ticket.userId,
        name: "Unknown User",
        email: "",
        phone: "",
        avatarUrl: null,
        hospitalId: ticket.hospitalId ?? null,
        mrn: null,
        specialization: null,
        licenseNumber: null,
        emiratesId: null,
        gender: null,
        role: ticket.userRole,
      },
    // Timeline entries — actor field tells frontend if it was user or admin
    timeline: (ticket.timeline ?? []).map((entry) => ({
      id: entry.id,
      text: entry.text,
      isPatient: entry.actor === "USER",
      isSystem: entry.isSystem,
      actor: entry.actor,
      userId: entry.userId,
      timestamp: entry.createdAt,
    })),
  };
}

// ─── Service Methods ──────────────────────────────────────────────────────────

class TicketService {
  /**
   * Create a new support ticket.
   * Fires a notification to all SUPER_ADMINs.
   *
   * @param {{ userId, userRole, category, priority, subject, description }} data
   */
  async createTicket(data) {
    const ticketCode = await generateTicketCode();
    const upperRole = (data.userRole || "").toUpperCase();
    const profile = await fetchUserProfile(data.userId, data.userRole);
    const resolvedHospitalId = profile?.hospitalId ?? data.hospitalId ?? null;

    // Tiered routing:
    // - DOCTOR affiliated with a hospital -> HOSPITAL_ADMIN (L1) unless it's a platform-level "Technical Issue"
    // - PATIENT / HOSPITAL_ADMIN / independent DOCTOR -> SUPER_ADMIN
    const isDoctorOpsTicket =
      upperRole === "DOCTOR" &&
      Boolean(resolvedHospitalId) &&
      data.category !== "Technical Issue";
    const targetScope = isDoctorOpsTicket ? "HOSPITAL_ADMIN" : "SUPER_ADMIN";

    const ticket = await prisma.supportTicket.create({
      data: {
        ticketCode,
        userId: data.userId,
        userRole: data.userRole,
        hospitalId: resolvedHospitalId,
        targetScope,
        category: toCategoryEnum(data.category),
        subject: data.subject,
        description: data.description,
        priority: data.priority || "Medium",
        status: "open",
        timeline: {
          create: {
            text:
              targetScope === "HOSPITAL_ADMIN"
                ? "Ticket submitted to Hospital Admin"
                : "Ticket submitted to Platform Support",
            actor: "USER",
            userId: data.userId,
            isSystem: true,
          },
        },
      },
      include: { timeline: { orderBy: { createdAt: "desc" } } },
    });

    // Fire notification async — do not await so we don't block the response
    notifyTicketEscalated({ ticket }).catch(() => { });

    const profileMap = profile ? { [ticket.userId]: profile } : {};
    return formatTicket(ticket, profileMap);
  }

  /**
   * Build Prisma `where` clause for a caller's role and requested scope.
   */
  async _buildAccessWhere({ userId, role, scope }) {
    const upperRole = (role || "").toUpperCase();
    if (upperRole === "SUPER_ADMIN") {
      if (scope === "all") return {};
      return { targetScope: "SUPER_ADMIN" };
    }

    if (upperRole === "HOSPITAL_ADMIN" && scope === "hospital") {
      const adminProfile = await fetchUserProfile(userId, "HOSPITAL_ADMIN");
      if (!adminProfile?.hospitalId) {
        // No hospital linked -> return impossible filter so no other tenant's tickets leak
        return { id: "__none__" };
      }
      return {
        hospitalId: adminProfile.hospitalId,
        targetScope: "HOSPITAL_ADMIN",
      };
    }

    return userId ? { userId } : { id: "__none__" };
  }

  /**
   * List tickets.
   * - PATIENT / DOCTOR: own tickets.
   * - HOSPITAL_ADMIN: scope="hospital" (their doctors' L1 tickets) or scope="mine" (own tickets to Super Admin).
   * - SUPER_ADMIN: targetScope="SUPER_ADMIN" (Patients, Hospital Admins, escalated Doctor tickets, platform bugs).
   */
  async getTickets({ userId, role, status, category, priority, search, scope, filterUserRole, startDate, endDate, page = 1, limit = 20 }) {
    const skip = (page - 1) * limit;
    const where = await this._buildAccessWhere({ userId, role, scope });

    if (status && status !== "all") where.status = status;
    if (priority) where.priority = priority;
    if (category) where.category = toCategoryEnum(category);
    if (filterUserRole && (role || "").toUpperCase() === "SUPER_ADMIN") {
      where.userRole = filterUserRole;
    }

    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) {
        const start = new Date(startDate);
        if (!Number.isNaN(start.getTime())) where.createdAt.gte = start;
      }
      if (endDate) {
        let end = new Date(endDate);
        if (!Number.isNaN(end.getTime())) {
          if (typeof endDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(endDate.trim())) {
            end = new Date(`${endDate.trim()}T23:59:59.999Z`);
          }
          where.createdAt.lte = end;
        }
      }
      if (Object.keys(where.createdAt).length === 0) delete where.createdAt;
    }

    if (search) {
      where.OR = [
        { subject: { contains: search, mode: "insensitive" } },
        { ticketCode: { contains: search, mode: "insensitive" } },
        { description: { contains: search, mode: "insensitive" } },
      ];
    }

    const [tickets, total] = await Promise.all([
      prisma.supportTicket.findMany({
        where,
        include: {
          timeline: {
            orderBy: { createdAt: "desc" },
            // take: 1, // Only the latest entry for list view (saves data)
          },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: parseInt(limit, 10),
      }),
      prisma.supportTicket.count({ where }),
    ]);

    // Batch-fetch all user profiles in one go to reduce API Gateway round-trips
    const usersToFetch = tickets.map((t) => ({ userId: t.userId, role: t.userRole }));
    const profileMap = await fetchUserProfilesBatch(usersToFetch);

    return {
      tickets: tickets.map((t) => formatTicket(t, profileMap)),
      pagination: {
        total,
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async _canActAsHospitalAdmin(ticket, userId, role) {
    if ((role || "").toUpperCase() !== "HOSPITAL_ADMIN") return false;
    if (ticket.targetScope !== "HOSPITAL_ADMIN" || !ticket.hospitalId) return false;
    const adminProfile = await fetchUserProfile(userId, "HOSPITAL_ADMIN");
    return Boolean(adminProfile?.hospitalId && adminProfile.hospitalId === ticket.hospitalId);
  }

  /**
   * Get full ticket details including entire timeline.
   */
  async getTicketById({ ticketId, userId, role }) {
    const isSuperAdmin = (role || "").toUpperCase() === "SUPER_ADMIN";

    const ticket = await prisma.supportTicket.findUnique({
      where: { id: ticketId },
      include: {
        timeline: { orderBy: { createdAt: "desc" } },
      },
    });

    if (!ticket) {
      const err = new Error("Ticket not found");
      err.statusCode = 404;
      throw err;
    }

    const isHospitalAdmin = await this._canActAsHospitalAdmin(ticket, userId, role);

    if (!isSuperAdmin && !isHospitalAdmin && ticket.userId !== userId) {
      const err = new Error("Forbidden");
      err.statusCode = 403;
      throw err;
    }

    const profile = await fetchUserProfile(ticket.userId, ticket.userRole);
    const profileMap = profile ? { [ticket.userId]: profile } : {};
    return formatTicket(ticket, profileMap);
  }

  /**
   * Update ticket status and/or priority.
   * Access: SUPER_ADMIN | HOSPITAL_ADMIN (for own hospital L1 tickets) | Owner (close only)
   */
  async updateTicketStatus({ ticketId, userId, role, status, priority }) {
    const existing = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
    if (!existing) {
      const err = new Error("Ticket not found");
      err.statusCode = 404;
      throw err;
    }

    const isSuperAdmin = (role || "").toUpperCase() === "SUPER_ADMIN";
    const isHospitalAdmin = await this._canActAsHospitalAdmin(existing, userId, role);
    const isAdmin = isSuperAdmin || isHospitalAdmin;

    if (!isAdmin) {
      if (existing.userId !== userId) {
        const err = new Error("Forbidden");
        err.statusCode = 403;
        throw err;
      }
      if (priority) {
        const err = new Error("Only admins can change ticket priority");
        err.statusCode = 403;
        throw err;
      }
      if (status && status !== "closed") {
        const err = new Error("Users can only change status to 'closed'");
        err.statusCode = 403;
        throw err;
      }
    }

    const systemEntries = [];
    const updateData = { updatedAt: new Date() };

    if (status && status !== existing.status) {
      updateData.status = status;

      let entryText = `Status changed to "${status.replace(/_/g, " ")}"`;
      if (status === "closed") {
        entryText = isAdmin
          ? `Ticket closed by ${isHospitalAdmin ? "hospital admin" : "admin"}`
          : "Ticket closed by user";
      }

      systemEntries.push({
        text: entryText,
        actor: isAdmin ? "ADMIN" : "USER",
        userId: userId,
        isSystem: true,
      });
    }

    if (priority && priority !== existing.priority) {
      updateData.priority = priority;
      systemEntries.push({
        text: `Priority changed to "${priority}"`,
        actor: "SYSTEM",
        userId: userId,
        isSystem: true,
      });
    }

    const ticket = await prisma.supportTicket.update({
      where: { id: ticketId },
      data: {
        ...updateData,
        ...(systemEntries.length > 0
          ? { timeline: { createMany: { data: systemEntries } } }
          : {}),
      },
      include: { timeline: { orderBy: { createdAt: "desc" } } },
    });

    if (status) {
      notifyStatusUpdated({ ticket, newStatus: status, actorRole: role }).catch(() => { });
    }

    const profile = await fetchUserProfile(ticket.userId, ticket.userRole);
    const profileMap = profile ? { [ticket.userId]: profile } : {};
    return formatTicket(ticket, profileMap);
  }

  /**
   * Add a reply/comment to the ticket timeline.
   */
  async addTimelineEntry({ ticketId, actorId, actorRole, text }) {
    const existing = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
    if (!existing) {
      const err = new Error("Ticket not found");
      err.statusCode = 404;
      throw err;
    }

    const isSuperAdmin = (actorRole || "").toUpperCase() === "SUPER_ADMIN";
    const isHospitalAdmin = await this._canActAsHospitalAdmin(existing, actorId, actorRole);
    const isAdmin = isSuperAdmin || isHospitalAdmin;

    if (!isAdmin && existing.userId !== actorId) {
      const err = new Error("Forbidden");
      err.statusCode = 403;
      throw err;
    }

    if (!isAdmin && (existing.status === "resolved" || existing.status === "closed")) {
      const err = new Error("Cannot reply to a resolved or closed ticket");
      err.statusCode = 400;
      throw err;
    }

    const actor = isAdmin ? "ADMIN" : "USER";

    const ticket = await prisma.supportTicket.update({
      where: { id: ticketId },
      data: {
        updatedAt: new Date(),
        timeline: {
          create: { text, actor, userId: actorId, isSystem: false },
        },
      },
      include: { timeline: { orderBy: { createdAt: "desc" } } },
    });

    if (isAdmin) {
      notifyAdminReplied({ ticket }).catch(() => { });
    } else {
      notifyUserReplied({ ticket }).catch(() => { });
    }

    const profile = await fetchUserProfile(ticket.userId, ticket.userRole);
    const profileMap = profile ? { [ticket.userId]: profile } : {};
    return formatTicket(ticket, profileMap);
  }

  /**
   * Escalate a HOSPITAL_ADMIN-scoped ticket to Platform SUPER_ADMIN.
   */
  async escalateTicket({ ticketId, actorId, actorRole, note }) {
    const existing = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
    if (!existing) {
      const err = new Error("Ticket not found");
      err.statusCode = 404;
      throw err;
    }

    const canEscalate = await this._canActAsHospitalAdmin(existing, actorId, actorRole);
    if (!canEscalate) {
      const err = new Error("Forbidden: only the assigned Hospital Admin can escalate this ticket");
      err.statusCode = 403;
      throw err;
    }

    const timelineText = note?.trim()
      ? `Escalated to Platform Support by Hospital Admin: "${note.trim()}"`
      : "Escalated to Platform Support by Hospital Admin";

    const ticket = await prisma.supportTicket.update({
      where: { id: ticketId },
      data: {
        targetScope: "SUPER_ADMIN",
        escalatedAt: new Date(),
        updatedAt: new Date(),
        timeline: {
          create: {
            text: timelineText,
            actor: "SYSTEM",
            userId: actorId,
            isSystem: true,
          },
        },
      },
      include: { timeline: { orderBy: { createdAt: "desc" } } },
    });

    notifyTicketEscalated({ ticket }).catch(() => { });

    const profile = await fetchUserProfile(ticket.userId, ticket.userRole);
    const profileMap = profile ? { [ticket.userId]: profile } : {};
    return formatTicket(ticket, profileMap);
  }

  /**
   * Get summary stats for the dashboard.
   */
  async getStats({ userId, role, scope }) {
    const base = await this._buildAccessWhere({ userId, role, scope });

    const [total, open, inProgress, resolved, closed] = await Promise.all([
      prisma.supportTicket.count({ where: base }),
      prisma.supportTicket.count({ where: { ...base, status: "open" } }),
      prisma.supportTicket.count({ where: { ...base, status: "in_progress" } }),
      prisma.supportTicket.count({ where: { ...base, status: "resolved" } }),
      prisma.supportTicket.count({ where: { ...base, status: "closed" } }),
    ]);

    return { total, open, inProgress, resolved, closed };
  }
}

export default new TicketService();
