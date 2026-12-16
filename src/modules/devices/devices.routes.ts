import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { validateBody } from "../../middleware/validate";
import { authenticate } from "../../middleware/auth";
import { pushToUsers } from "../../lib/push";

// The app registers its phone here after login, so the backend knows where to send push notifications.
// Works for every role (owner, staff, tenant).

const registerSchema = z.object({
  token: z.string().trim().min(20).max(4096), // the FCM token the app gets from Firebase
  platform: z.enum(["android", "ios"]),
});
const removeSchema = z.object({ token: z.string().trim().min(20).max(4096) });

const MAX_DEVICES_PER_USER = 10;

export const devicesRouter = Router();
devicesRouter.use(authenticate);

// POST /api/devices  { "token": "<fcm token>", "platform": "android" }
// Safe to call on every app start. If another person used this phone before, it moves to the new user.
devicesRouter.post(
  "/",
  validateBody(registerSchema),
  asyncHandler(async (req, res) => {
    const userId = req.auth!.userId;
    const { token, platform } = req.body as z.infer<typeof registerSchema>;

    await prisma.deviceToken.upsert({
      where: { token },
      create: { token, platform, userId },
      update: { platform, userId },
    });

    // Keep only the newest phones for one user.
    const all = await prisma.deviceToken.findMany({ where: { userId }, orderBy: { updatedAt: "desc" }, select: { id: true } });
    if (all.length > MAX_DEVICES_PER_USER) {
      await prisma.deviceToken.deleteMany({ where: { id: { in: all.slice(MAX_DEVICES_PER_USER).map((d) => d.id) } } });
    }
    res.status(201).json({ message: "Device registered" });
  })
);

// DELETE /api/devices  { "token": "<fcm token>" }   -> call on logout so this phone stops getting alerts
devicesRouter.delete(
  "/",
  validateBody(removeSchema),
  asyncHandler(async (req, res) => {
    await prisma.deviceToken.deleteMany({ where: { token: req.body.token, userId: req.auth!.userId } });
    res.json({ message: "Device removed" });
  })
);

// POST /api/devices/test  -> sends a test notification to your own registered phones
devicesRouter.post(
  "/test",
  asyncHandler(async (req, res) => {
    const result = await pushToUsers([req.auth!.userId], {
      title: "Test notification",
      body: "Push notifications are working.",
      data: { type: "TEST" },
    });
    res.json(result);
  })
);
