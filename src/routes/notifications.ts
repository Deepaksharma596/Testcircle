import { Router } from "express";
import { cert, getApps, initializeApp, type App as FirebaseAdminApp, type ServiceAccount } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import type { AppConfig } from "../config.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";

let cachedAdminApp: FirebaseAdminApp | null = null;

function ensureAdminApp(config: AppConfig): FirebaseAdminApp | null {
  if (cachedAdminApp) return cachedAdminApp;
  const existing = getApps();
  if (existing.length > 0) {
    cachedAdminApp = existing[0] ?? null;
    return cachedAdminApp;
  }
  if (!config.firebaseServiceAccount) return null;
  try {
    cachedAdminApp = initializeApp({
      credential: cert(config.firebaseServiceAccount as unknown as ServiceAccount),
      projectId: config.firebaseServiceAccount.project_id || config.firebaseProjectId,
    });
    return cachedAdminApp;
  } catch (err) {
    console.error("[notifications] Failed to initialize firebase-admin:", (err as Error).message);
    return null;
  }
}

export function isFcmReady(config: AppConfig): boolean {
  return Boolean(config.firebaseServiceAccount);
}

type PushEventType = "message" | "direct" | "task" | "quiz" | "doubt" | "vault" | "call";

interface SendNotificationBody {
  groupId?: string;
  groupName?: string;
  title?: string;
  body?: string;
  type?: PushEventType;
  targetUids?: string[];
  excludeSender?: boolean;
}

interface SendDirectNotificationBody {
  recipientUid?: string;
  senderName?: string;
  body?: string;
  groupId?: string;
  groupName?: string;
}

function channelForType(type: PushEventType): string {
  switch (type) {
    case "direct":
      return "study_direct";
    case "call":
      return "study_calls_v2";
    case "task":
      return "study_tasks";
    case "quiz":
    case "doubt":
      return "study_ai";
    case "vault":
    default:
      return "study_updates";
  }
}

export function createNotificationsRouter(config: AppConfig): Router {
  const router = Router();

  /**
   * Sends a dedicated 1-to-1 Direct Message FCM push with its own channel (`study_direct`),
   * rose accent color, `dm_` grouping tag, and deep-link metadata straight to that peer's DM room.
   */
  router.post("/send-direct", async (req: AuthenticatedRequest, res) => {
    const adminApp = ensureAdminApp(config);
    if (!adminApp) {
      res.status(503).json({
        error: "FCM is not configured on the server. Set FIREBASE_SERVICE_ACCOUNT_KEY in environment variables.",
      });
      return;
    }

    const payload = (req.body ?? {}) as SendDirectNotificationBody;
    const recipientUid = String(payload.recipientUid ?? "").trim();
    const senderName = String(payload.senderName ?? "Member").trim().slice(0, 80);
    const body = String(payload.body ?? "").trim().slice(0, 400);
    const groupId = String(payload.groupId ?? "").trim();
    const groupName = String(payload.groupName ?? "Direct · 1-to-1").trim().slice(0, 80);
    const senderUid = req.uid ?? "";

    if (!recipientUid || !body) {
      res.status(400).json({ error: "recipientUid and body are required." });
      return;
    }
    if (senderUid && recipientUid === senderUid) {
      res.json({ ok: true, sent: 0, failed: 0 });
      return;
    }

    try {
      const db = getFirestore(adminApp);
      const userRef = db.collection("users").doc(recipientUid);
      const [subSnap, userSnap] = await Promise.all([
        userRef.collection("deviceTokens").get().catch(() => null),
        userRef.get().catch(() => null),
      ]);

      const tokenToRefs = new Map<string, Array<{ uid: string; docId?: string }>>();
      subSnap?.forEach((doc) => {
        const token = typeof doc.data()?.token === "string" ? doc.data().token.trim() : "";
        if (!token) return;
        const list = tokenToRefs.get(token) ?? [];
        list.push({ uid: recipientUid, docId: doc.id });
        tokenToRefs.set(token, list);
      });
      const legacyTokens = userSnap?.data()?.fcmTokens;
      if (Array.isArray(legacyTokens)) {
        for (const raw of legacyTokens) {
          if (typeof raw !== "string") continue;
          const token = raw.trim();
          if (token && !tokenToRefs.has(token)) {
            tokenToRefs.set(token, [{ uid: recipientUid }]);
          }
        }
      }

      const allTokens = Array.from(tokenToRefs.keys());
      if (allTokens.length === 0) {
        res.json({ ok: true, sent: 0, failed: 0, reason: "no_device_tokens" });
        return;
      }

      const styledTitle = senderName.startsWith("💌") ? senderName : `💌 ${senderName}`.slice(0, 140);
      const messaging = getMessaging(adminApp);
      let sent = 0;
      let failed = 0;
      const staleTokens: string[] = [];

      for (let i = 0; i < allTokens.length; i += 500) {
        const batch = allTokens.slice(i, i + 500);
        const result = await messaging.sendEachForMulticast({
          tokens: batch,
          notification: { title: styledTitle, body },
          data: {
            type: "direct",
            dmPeerUid: senderUid,
            dmPeerName: senderName,
            groupId,
            groupName,
            title: styledTitle,
            body,
            channelId: "study_direct",
          },
          android: {
            priority: "high",
            notification: {
              channelId: "study_direct",
              color: "#EC4899",
              tag: `dm_${senderUid || recipientUid}`,
              sound: "default",
            },
          },
          webpush: {
            headers: { Urgency: "high" },
            notification: {
              title: styledTitle,
              body,
              tag: `dm_${senderUid || recipientUid}`,
            },
          },
        });
        sent += result.successCount;
        failed += result.failureCount;
        result.responses.forEach((resp, idx) => {
          const code = resp.error?.code;
          if (
            !resp.success &&
            (code === "messaging/registration-token-not-registered" ||
              code === "messaging/invalid-registration-token")
          ) {
            staleTokens.push(batch[idx]);
          }
        });
      }

      if (staleTokens.length > 0) {
        await Promise.allSettled(
          staleTokens.flatMap((token) =>
            (tokenToRefs.get(token) ?? []).map((ref) =>
              ref.docId
                ? db.collection("users").doc(ref.uid).collection("deviceTokens").doc(ref.docId).delete()
                : Promise.resolve()
            )
          )
        );
      }

      res.json({ ok: true, tokens: allTokens.length, sent, failed, pruned: staleTokens.length });
    } catch (err) {
      console.error("[notifications/send-direct] error:", (err as Error).message);
      res.status(502).json({ error: (err as Error).message || "Failed to send direct notification." });
    }
  });

  /**
   * Sends real FCM HTTP v1 push notifications (Android + Web Push payload) to all
   * registered device tokens of the study group's members so background/killed apps
   * receive alerts reliably even when in-app Firestore listeners are stopped.
   */
  router.post("/send", async (req: AuthenticatedRequest, res) => {
    const adminApp = ensureAdminApp(config);
    if (!adminApp) {
      res.status(503).json({
        error: "FCM is not configured on the server. Set FIREBASE_SERVICE_ACCOUNT_KEY in environment variables.",
      });
      return;
    }

    const payload = (req.body ?? {}) as SendNotificationBody;
    const groupId = String(payload.groupId ?? "").trim();
    const title = String(payload.title ?? "").trim().slice(0, 140);
    const body = String(payload.body ?? "").trim().slice(0, 400);
    const groupName = String(payload.groupName ?? "StudyCircle").trim().slice(0, 80);
    const type: PushEventType =
      payload.type === "direct" || payload.type === "task" || payload.type === "quiz" || payload.type === "doubt" || payload.type === "vault" || payload.type === "call"
        ? payload.type
        : "message";
    const excludeSender = payload.excludeSender !== false;
    const senderUid = req.uid ?? "";

    if (!groupId || !title || !body) {
      res.status(400).json({ error: "groupId, title, and body are required." });
      return;
    }

    try {
      const db = getFirestore(adminApp);
      const groupDoc = await db.collection("studyGroups").doc(groupId).get();
      if (!groupDoc.exists) {
        res.status(404).json({ error: "Study group not found." });
        return;
      }

      const groupData = groupDoc.data() ?? {};
      const memberIds: string[] = Array.isArray(groupData.memberIds)
        ? groupData.memberIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];

      if (senderUid && !memberIds.includes(senderUid)) {
        res.status(403).json({ error: "Caller is not a member of this study group." });
        return;
      }

      const requestedTargets = Array.isArray(payload.targetUids) && payload.targetUids.length > 0
        ? memberIds.filter((uid) => payload.targetUids!.includes(uid))
        : memberIds;

      const recipients = excludeSender && senderUid
        ? requestedTargets.filter((uid) => uid !== senderUid)
        : requestedTargets;

      if (recipients.length === 0) {
        res.json({ ok: true, recipients: 0, sent: 0, failed: 0 });
        return;
      }

      // Collect unique FCM registration tokens from users/{uid}/deviceTokens and users/{uid}.fcmTokens
      const tokenToRefs = new Map<string, Array<{ uid: string; docId?: string }>>();
      await Promise.all(
        recipients.map(async (uid) => {
          const userRef = db.collection("users").doc(uid);
          const [subSnap, userSnap] = await Promise.all([
            userRef.collection("deviceTokens").get().catch(() => null),
            userRef.get().catch(() => null),
          ]);

          subSnap?.forEach((doc) => {
            const data = doc.data();
            const token = typeof data?.token === "string" ? data.token.trim() : "";
            if (!token) return;
            const list = tokenToRefs.get(token) ?? [];
            list.push({ uid, docId: doc.id });
            tokenToRefs.set(token, list);
          });

          const legacyTokens = userSnap?.data()?.fcmTokens;
          if (Array.isArray(legacyTokens)) {
            for (const raw of legacyTokens) {
              if (typeof raw !== "string") continue;
              const token = raw.trim();
              if (!token) continue;
              if (!tokenToRefs.has(token)) {
                tokenToRefs.set(token, [{ uid }]);
              }
            }
          }
        })
      );

      const allTokens = Array.from(tokenToRefs.keys());
      if (allTokens.length === 0) {
        res.json({ ok: true, recipients: recipients.length, sent: 0, failed: 0, reason: "no_device_tokens" });
        return;
      }

      const channelId = channelForType(type);
      const badge =
        type === "direct" ? "💌"
          : type === "call" ? "📞"
          : type === "task" ? "⏳"
          : type === "quiz" ? "🧠"
          : type === "doubt" ? "✨"
          : type === "vault" ? "📚"
          : "💬";
      const styledTitle = title.startsWith(badge) ? title : `${badge} ${title}`.slice(0, 140);
      const messaging = getMessaging(adminApp);
      let sent = 0;
      let failed = 0;
      const staleTokens: string[] = [];

      // FCM multicast accepts up to 500 tokens per batch.
      for (let i = 0; i < allTokens.length; i += 500) {
        const batch = allTokens.slice(i, i + 500);
        const result = await messaging.sendEachForMulticast({
          tokens: batch,
          notification: {
            title: styledTitle,
            body,
          },
          data: {
            groupId,
            groupName,
            type,
            ...(type === "direct"
              ? { dmPeerUid: senderUid, dmPeerName: title.replace(/^💌\s*/, "").trim() }
              : {}),
            title: styledTitle,
            body,
            channelId,
          },
          android: {
            priority: "high",
            notification: {
              channelId,
              ...(type === "direct" ? { color: "#EC4899", tag: `dm_${senderUid}` } : {}),
              sound: "default",
            },
          },
          webpush: {
            headers: {
              Urgency: "high",
            },
            notification: {
              title: styledTitle,
              body,
              tag: type === "direct" ? `dm_${senderUid}` : `${groupId}_${type}`,
            },
          },
        });

        sent += result.successCount;
        failed += result.failureCount;

        result.responses.forEach((resp, idx) => {
          const code = resp.error?.code;
          if (
            !resp.success &&
            (code === "messaging/registration-token-not-registered" ||
              code === "messaging/invalid-registration-token")
          ) {
            staleTokens.push(batch[idx]);
          }
        });
      }

      // Best-effort cleanup of expired/unregistered device tokens
      if (staleTokens.length > 0) {
        await Promise.allSettled(
          staleTokens.flatMap((token) =>
            (tokenToRefs.get(token) ?? []).map((ref) =>
              ref.docId
                ? db.collection("users").doc(ref.uid).collection("deviceTokens").doc(ref.docId).delete()
                : Promise.resolve()
            )
          )
        );
      }

      res.json({
        ok: true,
        recipients: recipients.length,
        tokens: allTokens.length,
        sent,
        failed,
        pruned: staleTokens.length,
      });
    } catch (err) {
      console.error("[notifications/send] error:", (err as Error).message);
      res.status(502).json({ error: (err as Error).message || "Failed to send push notification." });
    }
  });

  return router;
}
