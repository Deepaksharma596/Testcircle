import crypto from "node:crypto";
import { Router } from "express";
import { cert, getApps, initializeApp, type App as FirebaseAdminApp, type ServiceAccount } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import type { AppConfig } from "../config.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function mintLiveKitToken(params: {
  apiKey: string;
  apiSecret: string;
  identity: string;
  name: string;
  room: string;
  ttlSeconds?: number;
}): string {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + (params.ttlSeconds ?? 7200);
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: params.apiKey,
      sub: params.identity,
      nbf: now - 10,
      iat: now,
      exp,
      name: params.name,
      video: {
        roomJoin: true,
        room: params.room,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      },
    })
  );
  const signingInput = `${header}.${payload}`;
  const sig = crypto
    .createHmac("sha256", params.apiSecret)
    .update(signingInput)
    .digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

async function fetchLiveKitTokenFromEndpoint(params: {
  endpoint: string;
  room: string;
  identity: string;
  name: string;
}): Promise<{ token: string; wsUrl?: string } | { error: string }> {
  const parseResponse = async (
    res: Response
  ): Promise<{ token: string; wsUrl?: string } | { error: string }> => {
    const raw = await res.text().catch(() => "");
    if (!res.ok) {
      return { error: `HTTP ${res.status}${raw ? `: ${raw.slice(0, 140)}` : ""}` };
    }
    const data = (() => {
      try {
        return JSON.parse(raw) as {
          participantToken?: string;
          participant_token?: string;
          token?: string;
          accessToken?: string;
          serverUrl?: string;
          server_url?: string;
          wsUrl?: string;
          url?: string;
        };
      } catch {
        return {};
      }
    })();
    const token = (
      data.participantToken ??
      data.participant_token ??
      data.token ??
      data.accessToken ??
      ""
    ).trim();
    if (!token) return { error: "Token endpoint response missing token field." };
    const wsUrl =
      (data.serverUrl ?? data.server_url ?? data.wsUrl ?? data.url ?? "").trim() || undefined;
    return { token, wsUrl };
  };

  // Standard LiveKit token endpoint POST (supports both camelCase & snake_case servers).
  const postRes = await fetch(params.endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      room_name: params.room,
      roomName: params.room,
      participant_identity: params.identity,
      participantIdentity: params.identity,
      participant_name: params.name,
      participantName: params.name,
    }),
  }).catch((err: Error) => err);

  let postErr = "";
  if (postRes instanceof Response) {
    const parsed = await parseResponse(postRes);
    if ("token" in parsed) return parsed;
    postErr = parsed.error;
  } else {
    postErr = postRes.message;
  }

  // Fallback GET format used by several LiveKit Cloud token servers.
  const sep = params.endpoint.includes("?") ? "&" : "?";
  const getUrl =
    `${params.endpoint}${sep}roomName=${encodeURIComponent(params.room)}` +
    `&participantName=${encodeURIComponent(params.name)}` +
    `&identity=${encodeURIComponent(params.identity)}`;
  const getRes = await fetch(getUrl, { method: "GET" }).catch((err: Error) => err);
  if (getRes instanceof Response) {
    const parsed = await parseResponse(getRes);
    if ("token" in parsed) return parsed;
    return { error: `POST (${postErr}) / GET (${parsed.error})` };
  }
  return { error: `POST (${postErr}) / GET (${getRes.message})` };
}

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

function requireLiveKitMessage(): string {
  return "LiveKit is not configured. Set LIVEKIT_URL + LIVEKIT_API_KEY + LIVEKIT_API_SECRET (or LIVEKIT_TOKEN_ENDPOINT) in backend env.";
}

export function createCallsRouter(config: AppConfig): Router {
  const router = Router();

  // Mints a scoped LiveKit Cloud access token for an authenticated circle member.
  // No third-party fallback provider is used.
  router.post("/token", async (req: AuthenticatedRequest, res) => {
    if (!config.livekit) {
      res.status(503).json({ error: requireLiveKitMessage() });
      return;
    }

    const { groupId, roomId, displayName } = (req.body ?? {}) as {
      groupId?: string;
      roomId?: string;
      displayName?: string;
    };
    const cleanGroupId = String(groupId ?? "").trim();
    if (!cleanGroupId) {
      res.status(400).json({ error: "groupId is required." });
      return;
    }

    const identity = req.uid || `member_${crypto.randomBytes(4).toString("hex")}`;
    const name = String(displayName ?? "Student").trim().slice(0, 60) || "Student";
    const roomName = sanitizeRoomSlug(roomId || `StudyCircle_${cleanGroupId}`);

    const adminApp = ensureAdminApp(config);
    if (adminApp && req.uid) {
      try {
        const db = getFirestore(adminApp);
        const snap = await db.collection("studyGroups").doc(cleanGroupId).get();
        if (snap.exists) {
          const memberIds: string[] = Array.isArray(snap.data()?.memberIds) ? snap.data()?.memberIds : [];
          if (!memberIds.includes(req.uid)) {
            res.status(403).json({ error: "Caller is not a member of this circle." });
            return;
          }
        }
      } catch {
        // Proceed if Firestore membership check hits a transient error
      }
    }

    try {
      let token = "";
      let wsUrl = config.livekit.url;

      if (config.livekit.apiKey && config.livekit.apiSecret) {
        token = mintLiveKitToken({
          apiKey: config.livekit.apiKey,
          apiSecret: config.livekit.apiSecret,
          identity,
          name,
          room: roomName,
        });
      } else if (config.livekit.tokenEndpoint) {
        const fetched = await fetchLiveKitTokenFromEndpoint({
          endpoint: config.livekit.tokenEndpoint,
          room: roomName,
          identity,
          name,
        });
        if ("error" in fetched) {
          res.status(502).json({ error: `Token endpoint failed: ${fetched.error}` });
          return;
        }
        token = fetched.token;
        if (fetched.wsUrl) wsUrl = fetched.wsUrl;
      } else {
        res.status(503).json({ error: requireLiveKitMessage() });
        return;
      }

      res.json({
        ok: true,
        wsUrl,
        roomName,
        identity,
        displayName: name,
        token,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message || "Failed to generate LiveKit token." });
    }
  });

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

  // Starts (or joins existing) video call room: LiveKit primary, automatic chromeless ffmuc fallback.
  // Sends a high-priority data-only FCM message so Android shows an OS CallStyle incoming call screen.
  router.post("/start", async (req: AuthenticatedRequest, res) => {
    const { groupId, displayName } = (req.body ?? {}) as { groupId?: string; displayName?: string };
    const cleanGroupId = String(groupId ?? "").trim();
    if (!cleanGroupId) {
      res.status(400).json({ error: "groupId is required." });
      return;
    }

    const roomSlug = `StudyCircle_${sanitizeRoomSlug(cleanGroupId)}`;
    const wsUrl = config.livekit?.url ?? "";
    const fallbackRoomUrl = `https://meet.ffmuc.net/${roomSlug}`;
    const provider = config.livekit ? "livekit" : "ffmuc";
    const hostUid = req.uid ?? "";
    const hostName = String(displayName ?? "A member").trim().slice(0, 60);
    const now = Date.now();

    const adminApp = ensureAdminApp(config);
    if (!adminApp) {
      res.json({
        ok: true,
        provider,
        room: {
          groupId: cleanGroupId,
          roomId: roomSlug,
          wsUrl,
          roomUrl: fallbackRoomUrl,
          provider,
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
            wsUrl: existing.wsUrl || wsUrl,
            roomUrl: existing.roomUrl || fallbackRoomUrl,
            provider: existing.provider || provider,
          }
        : {
            groupId: cleanGroupId,
            roomId: roomSlug,
            wsUrl,
            roomUrl: fallbackRoomUrl,
            provider,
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

      // Send high-priority data-only incoming call push so Android wakes StudyCircleMessagingService
      // and renders native OS CallStyle (ringtone, Answer/Decline, full-screen intent) even when killed.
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
                wsUrl,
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
