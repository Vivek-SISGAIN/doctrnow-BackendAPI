import { Router } from "express";
import {
  createNotification,
  createSingleNotification,
  createBulkNotification,
  createBroadcastNotification,
  listBroadcasts,
  cancelBroadcast,
  broadcastBannerNotification,
  listNotifications,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  deleteNotification,
  sendPrescriptionEmail,
} from "../controllers/notification.controller";

import { registerDevice, unregisterDevice } from "../controllers/device.controller";
import { listDevicesForUser } from "../controllers/device.controller";
import { sendOtp } from "../controllers/otp.controller";

const router = Router();

router.post("/notifications", createNotification);
router.delete("/devices", unregisterDevice);
router.post("/notifications/single", createSingleNotification);
router.post("/notifications/bulk", createBulkNotification);
router.post("/notifications/banner-broadcast", broadcastBannerNotification);
router.post("/notifications/broadcast", createBroadcastNotification);
router.get("/notifications/broadcasts", listBroadcasts);
router.delete("/notifications/broadcasts/:id", cancelBroadcast);
router.get("/notifications", listNotifications);
router.patch("/notifications/read-all", markAllNotificationsAsRead);
router.patch("/notifications/:id/read", markNotificationAsRead);
router.delete("/notifications/:id", deleteNotification);
router.post("/emails/prescription", sendPrescriptionEmail);
router.post("/devices", registerDevice);
router.get("/devices/:userId", listDevicesForUser);
// Backward/forward-compatible alias (most clients call under /notifications)
router.post("/notifications/devices", registerDevice);
router.get("/notifications/devices/:userId", listDevicesForUser);
router.post("/otp/send", sendOtp);

export default router;
