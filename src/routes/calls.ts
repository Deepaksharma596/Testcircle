import { Router } from "express";
import { cert, getApps, initializeApp, type App as FirebaseAdminApp, type ServiceAccount } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import type { AppConfig } from "../config.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";

function ensureAdminApp(config: AppConfig): FirebaseAdminApp | null {
  const existing = getApps();
  if (existing.length > 0) return existing[0] ?? null;
  if (!config.firebaseServiceAccount) return null;
  try {
    return initializeApp({
      credential: cert(config.firebaseServiceAccount as unknown as ServiceAccount),
      projectId: config.firebaseServiceAccount.project_id || config.firebaseProjectId,
    });
  } catch (err) {
    console.error("[calls] Failed to initialize firebase-admin:", (err as Error).message);
    return null;
  }
}

function sanitizeRoomSlug(input: string): string {
  return input.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "studyroom";
}

export function createCallsRouter(config: AppConfig): Router {
  const router = Router();

  // Returns active call room metadata for a circle.
  router.get("/:groupId/active", async (req: AuthenticatedRequest, res) => {
    const adminApp = ensureAdminApp(config);
    if (!adminApp) {
      res.status(503).json({ error: "Firebase Admin is not configured." });
      return;
    }
    const groupId = String(req.params.groupId ?? "").trim();
    if (!groupId) {
      res.status(400).json({ error: "groupId is required." });
      return;
    }
    try {
      const db = getFirestore(adminApp);
      const snap = await db.collection("studyGroups").doc(groupId).get();
      if (!snap.exists) {
        res.status(404).json({ error: "Study circle not found." });
        return;
      }
      const data = snap.data() ?? {};
      const memberIds: string[] = Array.isArray(data.memberIds) ? data.memberIds : [];
      if (req.uid && !memberIds.includes(req.uid)) {
        res.status(403).json({ error: "Caller is not a member of this circle." });
        return;
      }
      res.json({ ok: true, activeCall: data.activeCall ?? null });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message || "Failed to fetch active call." });
    }
  });

  // Starts (or joins existing) chromeless meet.ffmuc.net video call room and dispatches
  // high-priority data-only FCM call alerts for native OS CallStyle ringing.
  router.post("/start", async (req: AuthenticatedRequest, res) => {
    const { groupId, displayName } = (req.body ?? {}) as { groupId?: string; displayName?: string };
    const cleanGroupId = String(groupId ?? "").trim();
    if (!cleanGroupId) {
      res.status(400).json({ error: "groupId is required." });
      return;
    }

    const roomSlug = `StudyCircle_${sanitizeRoomSlug(cleanGroupId)}`;
    const roomUrl = `https://meet.ffmuc.net/${roomSlug}`;
    const hostUid = req.uid ?? "";
    const hostName = String(displayName ?? "A member").trim().slice(0, 60);
    const now = Date.now();

    const adminApp = ensureAdminApp(config);
    if (!adminApp) {
      res.json({
        ok: true,
        provider: "ffmuc_chromeless",
        room: {
          groupId: cleanGroupId,
          roomId: roomSlug,
          roomUrl,
          provider: "ffmuc_chromeless",
          hostUid,
          hostName,
          status: "LIVE",
          startedAt: now,
        },
        push: { sent: 0, skipped: "no_firebase_admin" },
      });
      return;
    }

    try {
      const db = getFirestore(adminApp);
      const groupRef = db.collection("studyGroups").doc(cleanGroupId);
      const groupSnap = await groupRef.get();
      if (!groupSnap.exists) {
        res.status(404).json({ error: "Study circle not found." });
        return;
      }
      const gData = groupSnap.data() ?? {};
      const groupName = String(gData.name ?? "StudyCircle");
      const memberIds: string[] = Array.isArray(gData.memberIds)
        ? gData.memberIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];

      if (hostUid && !memberIds.includes(hostUid)) {
        res.status(403).json({ error: "Caller is not a member of this circle." });
        return;
      }

      const STALE_CALL_MS = 4 * 60 * 60 * 1000;
      const existing = gData.activeCall;
      const existingFresh = Boolean(
        existing &&
          existing.status === "LIVE" &&
          existing.roomId &&
          (!existing.startedAt || now - Number(existing.startedAt) < STALE_CALL_MS)
      );
      const room = existingFresh
        ? {
            ...existing,
            roomUrl: existing.roomUrl || roomUrl,
            provider: "ffmuc_chromeless",
          }
        : {
            groupId: cleanGroupId,
            roomId: roomSlug,
            roomUrl,
            provider: "ffmuc_chromeless",
            hostUid,
            hostName,
            status: "LIVE",
            startedAt: now,
          };

      const isNew = !existingFresh;
      if (isNew) {
        await Promise.all([
          groupRef.update({ activeCall: room }),
          groupRef.collection("calls").doc(room.roomId).set({ ...room, endedAt: null }, { merge: true }),
        ]);
      }

      let sent = 0;
      let failed = 0;
      if (isNew) {
        const recipients = memberIds.filter((uid) => uid !== hostUid);
        const tokenSet = new Set<string>();
        await Promise.all(
          recipients.map(async (uid) => {
            const uRef = db.collection("users").doc(uid);
            const [subSnap, uSnap] = await Promise.all([
              uRef.collection("deviceTokens").get().catch(() => null),
              uRef.get().catch(() => null),
            ]);
            subSnap?.forEach((d) => {
              const t = typeof d.data()?.token === "string" ? d.data().token.trim() : "";
              if (t) tokenSet.add(t);
            });
            const legacy = uSnap?.data()?.fcmTokens;
            if (Array.isArray(legacy)) {
              for (const raw of legacy) {
                if (typeof raw === "string" && raw.trim()) tokenSet.add(raw.trim());
              }
            }
          })
        );
        const tokens = Array.from(tokenSet);
        if (tokens.length > 0) {
          const title = groupName;
          const body = `${hostName} is calling…`;
          const messaging = getMessaging(adminApp);
          for (let i = 0; i < tokens.length; i += 500) {
            const batch = tokens.slice(i, i + 500);
            const result = await messaging.sendEachForMulticast({
              tokens: batch,
              data: {
                groupId: cleanGroupId,
                groupName,
                type: "call",
                roomId: room.roomId,
                roomUrl: room.roomUrl,
                callerName: hostName,
                title,
                body,
                channelId: "study_calls_v2",
              },
              android: {
                priority: "high",
                ttl: 45_000,
              },
              webpush: {
                headers: { Urgency: "high", TTL: "45" },
                notification: { title: `Incoming video call · ${groupName}`, body, tag: `${cleanGroupId}_call` },
              },
            });
            sent += result.successCount;
            failed += result.failureCount;
          }
        }
      }

      res.json({ ok: true, room, isNew, push: { sent, failed } });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message || "Failed to start call." });
    }
  });

  // Ends the active call room for a circle.
  router.post("/end", async (req: AuthenticatedRequest, res) => {
    const { groupId, roomId } = (req.body ?? {}) as { groupId?: string; roomId?: string };
    const cleanGroupId = String(groupId ?? "").trim();
    if (!cleanGroupId) {
      res.status(400).json({ error: "groupId is required." });
      return;
    }
    const adminApp = ensureAdminApp(config);
    if (!adminApp) {
      res.json({ ok: true });
      return;
    }
    try {
      const db = getFirestore(adminApp);
      const groupRef = db.collection("studyGroups").doc(cleanGroupId);
      const updates: Promise<unknown>[] = [groupRef.update({ activeCall: FieldValue.delete() })];
      if (roomId?.trim()) {
        updates.push(
          groupRef.collection("calls").doc(roomId.trim()).set({ status: "ENDED", endedAt: Date.now() }, { merge: true })
        );
      }
      await Promise.all(updates);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message || "Failed to end call." });
    }
  });

  return router;
}
