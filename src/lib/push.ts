import fs from "node:fs";
import { Role, TenantStatus } from "@prisma/client";
import { env } from "../config/env";
import { prisma } from "./prisma";

// Push notifications to phones through Firebase Cloud Messaging (FCM).
// Everything here is "best effort": a push problem is logged and never breaks the request that caused it.

export interface PushMessage {
  title: string;
  body: string;
  // Extra info the app can use to open the right screen, e.g. { type: "BILL", billId: "..." }. Values must be text.
  data?: Record<string, string>;
}

const BAD_TOKEN_CODES = ["messaging/registration-token-not-registered", "messaging/invalid-registration-token"];
const CHUNK = 500; // FCM accepts at most 500 phones per call

type Messaging = import("firebase-admin/messaging").Messaging;
let messagingPromise: Promise<Messaging> | null = null;

// Starts Firebase the first time it is needed.
function getMessaging(): Promise<Messaging> {
  if (!messagingPromise) {
    messagingPromise = (async () => {
      const { initializeApp, cert, getApps } = await import("firebase-admin/app");
      const { getMessaging } = await import("firebase-admin/messaging");
      const raw = env.FIREBASE_SERVICE_ACCOUNT_BASE64
        ? Buffer.from(env.FIREBASE_SERVICE_ACCOUNT_BASE64, "base64").toString("utf8")
        : fs.readFileSync(env.FIREBASE_SERVICE_ACCOUNT_PATH!, "utf8");
      const app = getApps()[0] ?? initializeApp({ credential: cert(JSON.parse(raw)) });
      return getMessaging(app);
    })();
    // If starting failed (wrong path, bad file), allow another try next time.
    messagingPromise.catch(() => { messagingPromise = null; });
  }
  return messagingPromise;
}

export interface PushResult {
  provider: "console" | "fcm";
  devices: number;
  sent: number;
  failed: number;
}

// Sends one message to every phone registered for these users.
export async function pushToUsers(userIds: string[], message: PushMessage): Promise<PushResult> {
  const result: PushResult = { provider: env.PUSH_PROVIDER, devices: 0, sent: 0, failed: 0 };
  if (userIds.length === 0) return result;

  const devices = await prisma.deviceToken.findMany({
    where: { userId: { in: userIds } },
    select: { token: true },
  });
  result.devices = devices.length;
  if (devices.length === 0) return result;

  if (env.PUSH_PROVIDER === "console") {
    console.log(`[push:console] to ${devices.length} device(s): ${message.title} - ${message.body}`, message.data ?? "");
    result.sent = devices.length;
    return result;
  }

  const messaging = await getMessaging();
  const tokens = devices.map((d) => d.token);
  for (let i = 0; i < tokens.length; i += CHUNK) {
    const batch = tokens.slice(i, i + CHUNK);
    const response = await messaging.sendEachForMulticast({
      tokens: batch,
      notification: { title: message.title, body: message.body },
      data: message.data,
      android: { priority: "high" },
    });
    result.sent += response.successCount;
    result.failed += response.failureCount;

    // Phones that uninstalled the app or reset their token are removed, so we stop trying them.
    const dead = response.responses
      .map((r, index) => (!r.success && r.error && BAD_TOKEN_CODES.includes(r.error.code) ? batch[index] : null))
      .filter((t): t is string => t !== null);
    if (dead.length) await prisma.deviceToken.deleteMany({ where: { token: { in: dead } } });
  }
  return result;
}

// Fire-and-forget wrapper: logs a problem instead of throwing.
function safely(work: Promise<unknown>) {
  work.catch((error) => console.error("Push notification failed:", error instanceof Error ? error.message : error));
}

// Notify one tenant (if they have a login and the app installed).
export function pushToTenant(tenantId: string, message: PushMessage) {
  safely(
    (async () => {
      const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { userId: true } });
      if (tenant?.userId) await pushToUsers([tenant.userId], message);
    })()
  );
}

// Notify tenants who are staying now. Pass propertyId to limit it to one building.
export function pushToStayingTenants(organizationId: string, message: PushMessage, propertyId?: string | null) {
  safely(
    (async () => {
      const tenants = await prisma.tenant.findMany({
        where: {
          organizationId,
          userId: { not: null },
          status: { in: [TenantStatus.ACTIVE, TenantStatus.NOTICE_PERIOD] },
          ...(propertyId ? { stays: { some: { checkOutDate: null, bed: { room: { propertyId } } } } } : {}),
        },
        select: { userId: true },
        take: 1000,
      });
      await pushToUsers(tenants.map((t) => t.userId!), message);
    })()
  );
}

// Notify the owner and staff of a business.
export function pushToOwnerTeam(organizationId: string, message: PushMessage) {
  safely(
    (async () => {
      const team = await prisma.user.findMany({
        where: { organizationId, role: { in: [Role.OWNER, Role.STAFF] }, isActive: true },
        select: { id: true },
      });
      await pushToUsers(team.map((u) => u.id), message);
    })()
  );
}
