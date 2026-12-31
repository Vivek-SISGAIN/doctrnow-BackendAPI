import { PrismaClient, Prisma, Broadcast, BroadcastStatus } from "@prisma/client";
import { NotificationService } from "./notification.service";

const prisma = new PrismaClient();

export interface CreateBroadcastInput {
  roles: string[];
  channels: string[];
  title: string;
  body: string;
  payload?: Prisma.InputJsonValue;
  hospitalId?: string;
  scheduledAt?: Date;
  createdBy?: string;
}

export class BroadcastService {
  static async scheduleBroadcast(input: CreateBroadcastInput): Promise<Broadcast> {
    return prisma.broadcast.create({
      data: {
        title: input.title,
        body: input.body,
        roles: input.roles,
        channels: input.channels,
        payload: input.payload ?? {},
        hospitalId: input.hospitalId,
        status: BroadcastStatus.SCHEDULED,
        scheduledAt: input.scheduledAt,
        createdBy: input.createdBy,
      },
    });
  }

  static async createAndSendBroadcast(input: CreateBroadcastInput): Promise<{
    broadcast: Broadcast;
    recipientCount: number;
  }> {
    const broadcast = await prisma.broadcast.create({
      data: {
        title: input.title,
        body: input.body,
        roles: input.roles,
        channels: input.channels,
        payload: input.payload ?? {},
        hospitalId: input.hospitalId,
        status: BroadcastStatus.PROCESSING,
        createdBy: input.createdBy,
      },
    });

    try {
      const notifications =
        await NotificationService.createBroadcastNotifications(
          input.roles,
          input.channels,
          input.title,
          input.body,
          input.payload,
          input.hospitalId,
        );

      const updated = await prisma.broadcast.update({
        where: { id: broadcast.id },
        data: {
          status: BroadcastStatus.SENT,
          sentAt: new Date(),
          recipientCount: notifications.length,
        },
      });

      return { broadcast: updated, recipientCount: notifications.length };
    } catch (error) {
      await prisma.broadcast.update({
        where: { id: broadcast.id },
        data: {
          status: BroadcastStatus.FAILED,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
      });
      throw error;
    }
  }

  static async listBroadcasts(options?: { page?: number; limit?: number }): Promise<{
    broadcasts: Broadcast[];
    total: number;
  }> {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    const page = Math.max(options?.page ?? 1, 1);
    const skip = (page - 1) * limit;

    const [broadcasts, total] = await Promise.all([
      prisma.broadcast.findMany({
        orderBy: [{ createdAt: "desc" }],
        take: limit,
        skip,
      }),
      prisma.broadcast.count(),
    ]);

    return { broadcasts, total };
  }

  static async cancelBroadcast(id: string): Promise<Broadcast | null> {
    const existing = await prisma.broadcast.findUnique({ where: { id } });
    if (!existing || existing.status !== BroadcastStatus.SCHEDULED) {
      return null;
    }

    const updated = await prisma.broadcast.updateMany({
      where: { id, status: BroadcastStatus.SCHEDULED },
      data: { status: BroadcastStatus.CANCELLED },
    });

    if (updated.count === 0) return null;

    return prisma.broadcast.findUnique({ where: { id } });
  }

  static async processDueBroadcasts(): Promise<number> {
    const now = new Date();
    const due = await prisma.broadcast.findMany({
      where: {
        status: BroadcastStatus.SCHEDULED,
        scheduledAt: { lte: now },
      },
      orderBy: { scheduledAt: "asc" },
      take: 20,
    });

    let processed = 0;

    for (const item of due) {
      // Atomically claim the broadcast so multiple instances never double-send
      const claim = await prisma.broadcast.updateMany({
        where: { id: item.id, status: BroadcastStatus.SCHEDULED },
        data: { status: BroadcastStatus.PROCESSING },
      });

      if (claim.count === 0) continue;

      try {
        const notifications =
          await NotificationService.createBroadcastNotifications(
            item.roles,
            item.channels,
            item.title,
            item.body,
            (item.payload ?? undefined) as Prisma.InputJsonValue | undefined,
            item.hospitalId ?? undefined,
          );

        await prisma.broadcast.update({
          where: { id: item.id },
          data: {
            status: BroadcastStatus.SENT,
            sentAt: new Date(),
            recipientCount: notifications.length,
            errorMessage: null,
          },
        });
        processed++;
      } catch (error) {
        console.error(
          `[BroadcastService] Failed to send scheduled broadcast ${item.id}:`,
          error,
        );
        await prisma.broadcast.update({
          where: { id: item.id },
          data: {
            status: BroadcastStatus.FAILED,
            errorMessage:
              error instanceof Error ? error.message : String(error),
          },
        });
      }
    }

    return processed;
  }
}
