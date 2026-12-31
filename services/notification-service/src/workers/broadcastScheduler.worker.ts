import cron from "node-cron";
import { BroadcastService } from "../services/broadcast.service";

let isRunning = false;

export const startBroadcastScheduler = (): void => {
  cron.schedule("* * * * *", async () => {
    if (isRunning) return;
    isRunning = true;
    try {
      const processed = await BroadcastService.processDueBroadcasts();
      if (processed > 0) {
        console.log(
          `[BroadcastScheduler] Processed ${processed} scheduled broadcast(s).`,
        );
      }
    } catch (error) {
      console.error("[BroadcastScheduler] Tick error:", error);
    } finally {
      isRunning = false;
    }
  });

  console.log("⏰ Broadcast Scheduler started (runs every minute)");
};
