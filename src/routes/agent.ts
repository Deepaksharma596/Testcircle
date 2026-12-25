import { Router, type NextFunction, type Request, type Response } from "express";
import { cert, getApps, initializeApp, type App as FirebaseAdminApp, type ServiceAccount } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import type { AppConfig } from "../config.js";

function ensureAdminApp(config: AppConfig): FirebaseAdminApp | null {
  const existing = getApps();
  if (existing.length > 0) return existing[0] ?? null;
  if (!config.firebaseServiceAccount) return null;
  return initializeApp({
    credential: cert(config.firebaseServiceAccount as unknown as ServiceAccount),
    projectId: config.firebaseServiceAccount.project_id || config.firebaseProjectId,
  });
}

function requireAgentKey(req: Request, res: Response, next: NextFunction): void {
  const expected = (process.env.STUDYCIRCLE_AGENT_API_KEY ?? "").trim();
  if (!expected) {
    res.status(503).json({ error: "STUDYCIRCLE_AGENT_API_KEY is not configured on the server." });
    return;
  }
  const headerKey = String(req.headers["x-agent-api-key"] ?? "").trim();
  const authHeader = String(req.headers.authorization ?? "");
  const bearerKey = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const provided = headerKey || bearerKey;
  if (!provided || provided !== expected) {
    res.status(401).json({ error: "Invalid or missing agent API key." });
    return;
  }
  next();
}

async function sendGroupPushFromAgent(
  adminApp: FirebaseAdminApp,
  groupId: string,
  title: string,
  body: string,
  type: "message" | "task" | "quiz"
): Promise<{ sent: number; failed: number; tokens: number }> {
  const db = getFirestore(adminApp);
  const groupDoc = await db.collection("studyGroups").doc(groupId).get();
  if (!groupDoc.exists) return { sent: 0, failed: 0, tokens: 0 };
  const gData = groupDoc.data() ?? {};
  const groupName = String(gData.name ?? "StudyCircle");
  const memberIds: string[] = Array.isArray(gData.memberIds)
    ? gData.memberIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const tokenSet = new Set<string>();
  await Promise.all(
    memberIds.map(async (uid) => {
      const userRef = db.collection("users").doc(uid);
      const [subSnap, userSnap] = await Promise.all([
        userRef.collection("deviceTokens").get().catch(() => null),
        userRef.get().catch(() => null),
      ]);
      subSnap?.forEach((d) => {
        const tok = typeof d.data()?.token === "string" ? d.data().token.trim() : "";
        if (tok) tokenSet.add(tok);
      });
      const legacy = userSnap?.data()?.fcmTokens;
      if (Array.isArray(legacy)) {
        for (const raw of legacy) {
          if (typeof raw === "string" && raw.trim()) tokenSet.add(raw.trim());
        }
      }
    })
  );
  const tokens = Array.from(tokenSet);
  if (tokens.length === 0) return { sent: 0, failed: 0, tokens: 0 };
  const channelId = type === "task" ? "study_tasks" : type === "quiz" ? "study_ai" : "study_updates";
  const messaging = getMessaging(adminApp);
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500);
    const result = await messaging.sendEachForMulticast({
      tokens: batch,
      notification: { title: title.slice(0, 140), body: body.slice(0, 400) },
      data: { groupId, groupName, type, title: title.slice(0, 140), body: body.slice(0, 400), channelId },
      android: { priority: "high", notification: { channelId, sound: "default" } },
      webpush: { headers: { Urgency: "high" }, notification: { title: title.slice(0, 140), body: body.slice(0, 400), tag: `${groupId}_${type}` } },
    });
    sent += result.successCount;
    failed += result.failureCount;
  }
  return { sent, failed, tokens: tokens.length };
}

interface RawV2Question {
  question?: string;
  options?: unknown[];
  correct_index?: number;
  correctIndex?: number;
  explanation?: string;
  topic?: string;
  type?: string;
  list_1?: string[];
  list_2?: string[];
  list1?: string[];
  list2?: string[];
  target_time_sec?: number;
  targetTimeSec?: number;
}

interface RawExamPattern {
  name?: string;
  total_questions?: number;
  positive_marks?: number;
  negative_marks?: number;
  target_time_factual_sec?: number;
  target_time_other_sec?: number;
  avg_exam_time_sec?: number;
  scoring_model?: string;
}

function normalizeV2QuizQuestions(rawQuestions: RawV2Question[]): {
  ok: true;
  questions: Array<Record<string, unknown>>;
} | { ok: false; error: string } {
  const normalized: Array<Record<string, unknown>> = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i];
    const prompt = String(q?.question ?? "").trim();
    const opts = Array.isArray(q?.options) ? q.options.map((o) => String(o ?? "").trim()).filter(Boolean) : [];
    if (!prompt || opts.length < 2) {
      return { ok: false, error: `Question #${i + 1} must have non-empty text and at least 2 options.` };
    }
    let zeroBasedIdx: number;
    if (typeof q.correct_index === "number" && Number.isInteger(q.correct_index)) {
      if (q.correct_index < 1 || q.correct_index > opts.length) {
        return { ok: false, error: `Question #${i + 1} has out-of-range 1-based correct_index=${q.correct_index} (expected 1..${opts.length}).` };
      }
      zeroBasedIdx = q.correct_index - 1;
    } else if (typeof q.correctIndex === "number" && Number.isInteger(q.correctIndex)) {
      if (q.correctIndex < 0 || q.correctIndex >= opts.length) {
        return { ok: false, error: `Question #${i + 1} has out-of-range 0-based correctIndex=${q.correctIndex} (expected 0..${opts.length - 1}).` };
      }
      zeroBasedIdx = q.correctIndex;
    } else {
      return { ok: false, error: `Question #${i + 1} is missing integer correct_index (1-based).` };
    }
    const list1 = Array.isArray(q.list_1) ? q.list_1.map(String) : Array.isArray(q.list1) ? q.list1.map(String) : [];
    const list2 = Array.isArray(q.list_2) ? q.list_2.map(String) : Array.isArray(q.list2) ? q.list2.map(String) : [];
    const targetTime = typeof q.target_time_sec === "number" && q.target_time_sec > 0
      ? Math.round(q.target_time_sec)
      : typeof q.targetTimeSec === "number" && q.targetTimeSec > 0
        ? Math.round(q.targetTimeSec)
        : null;
    normalized.push({
      question: prompt,
      options: opts,
      correctIndex: zeroBasedIdx,
      explanation: String(q.explanation ?? "").trim(),
      topic: String(q.topic ?? "").trim(),
      type: String(q.type ?? "").trim(),
      list1,
      list2,
      targetTimeSec: targetTime,
    });
  }
  return { ok: true, questions: normalized };
}

/**
 * Scoped, non-destructive Agent API:
 * - POST /v1/agent/messages
 * - GET  /v1/agent/groups/:groupId/quiz-metrics
 * - POST /v1/agent/quizzes
 * - POST /v1/agent/tasks
 * No DELETE endpoints; never exposes Firebase Admin credentials or raw FCM tokens.
 */
export function createAgentRouter(config: AppConfig): Router {
  const router = Router();
  router.use(requireAgentKey);

  // 1. Send message to circle chat (tagged as agent, optional push alert, dry_run supported)
  router.post("/messages", async (req, res) => {
    const adminApp = ensureAdminApp(config);
    if (!adminApp) {
      res.status(503).json({ error: "Firebase Admin is not configured." });
      return;
    }
    const { groupId, text, agentName, sendPush, dry_run } = req.body as {
      groupId?: string;
      text?: string;
      agentName?: string;
      sendPush?: boolean;
      dry_run?: boolean;
    };
    if (!groupId?.trim() || !text?.trim()) {
      res.status(400).json({ error: "groupId and text are required." });
      return;
    }
    const senderName = (agentName ?? "StudyCircle Agent").trim().slice(0, 60);
    const payload = {
      senderId: "studycircle_agent",
      senderName,
      text: text.trim(),
      type: "TEXT",
      isAgentMessage: true,
      createdAt: Date.now(),
    };
    if (dry_run) {
      res.json({ ok: true, dry_run: true, sendPush: Boolean(sendPush), preview: payload });
      return;
    }
    const db = getFirestore(adminApp);
    const ref = await db.collection("studyGroups").doc(groupId.trim()).collection("messages").add(payload);
    const pushResult = sendPush
      ? await sendGroupPushFromAgent(adminApp, groupId.trim(), senderName, payload.text, "message").catch(() => ({ sent: 0, failed: 0, tokens: 0 }))
      : null;
    res.json({ ok: true, messageId: ref.id, push: pushResult });
  });

  // 2. Read circle quiz result metrics (scores, accuracy, speed, risk discipline, rankings — no private tokens/credentials)
  router.get("/groups/:groupId/quiz-metrics", async (req, res) => {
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
    const db = getFirestore(adminApp);
    const quizzesSnap = await db.collection("studyGroups").doc(groupId).collection("quizzes").get();
    const metrics = await Promise.all(
      quizzesSnap.docs.map(async (qDoc) => {
        const qData = qDoc.data();
        let targetPerQ = Number(qData.perQuestionLimitSeconds ?? 0);
        if (targetPerQ <= 0 && typeof qData.examPatternJson === "string" && qData.examPatternJson.trim()) {
          try {
            const p = JSON.parse(qData.examPatternJson) as { avgExamTimeSec?: number; targetTimeOtherSec?: number };
            targetPerQ = Number(p.avgExamTimeSec || p.targetTimeOtherSec || 45);
          } catch {
            targetPerQ = 45;
          }
        }
        if (targetPerQ <= 0) targetPerQ = 45;

        const attemptsSnap = await qDoc.ref.collection("attempts").get();
        const rankings = attemptsSnap.docs
          .map((aDoc) => {
            const a = aDoc.data();
            const correct = Number(a.score ?? 0);
            const wrong = Number(a.wrongCount ?? 0);
            const skipped = Number(a.skippedCount ?? 0);
            const totalQ = Math.max(1, Number(a.totalQuestions ?? correct + wrong + skipped));
            const maxScore = Number(a.maxScore ?? totalQ);
            const effectiveScore = Number(a.effectiveScore ?? correct);
            const attempted = correct + wrong;
            const accuracyPercent = Number(
              a.accuracyPercent ?? (attempted > 0 ? (correct / attempted) * 100 : 0)
            );
            const durationSeconds = Number(a.durationSeconds ?? 0);
            const actualAvgTime = durationSeconds / totalQ;
            const speedPercent = actualAvgTime > 0
              ? Math.min(100, Math.max(0, Math.round((targetPerQ / actualAvgTime) * 100)))
              : 0;
            const safeBenchmark = maxScore * 0.7;
            const safeRatio = safeBenchmark > 0 ? Math.min(1, Math.max(0, effectiveScore) / safeBenchmark) : 0;
            const skipPrecision = (Math.max(0, skipped) / totalQ) * (accuracyPercent / 100);
            const riskDisciplinePercent = Math.min(
              100,
              Math.max(0, Math.round(100 * (0.6 * safeRatio + 0.4 * Math.min(1, skipPrecision * 2.5))))
            );

            return {
              userId: String(a.userId ?? ""),
              userName: String(a.userName ?? "Member"),
              effectiveScore: Math.round(effectiveScore * 100) / 100,
              maxScore: Math.round(maxScore * 100) / 100,
              accuracyPercent: Math.round(accuracyPercent * 10) / 10,
              speedPercent,
              riskDisciplinePercent,
              durationSeconds,
              correctCount: correct,
              incorrectCount: wrong,
              unattemptedCount: skipped,
              totalQuestions: totalQ,
            };
          })
          .sort((a, b) =>
            b.effectiveScore - a.effectiveScore ||
            b.accuracyPercent - a.accuracyPercent ||
            a.durationSeconds - b.durationSeconds
          )
          .map((row, idx) => ({ rank: idx + 1, ...row }));

        return {
          quizId: qDoc.id,
          title: String(qData.title ?? ""),
          topic: String(qData.topic ?? ""),
          folderId: typeof qData.folderId === "string" ? qData.folderId : null,
          rankings,
        };
      })
    );
    res.json({ ok: true, groupId, quizzes: metrics });
  });

  // 3. Validate/create v2 quiz (strictly compatible with Android GroupQuizDto questionsJson, dry_run supported)
  router.post("/quizzes", async (req, res) => {
    const adminApp = ensureAdminApp(config);
    if (!adminApp) {
      res.status(503).json({ error: "Firebase Admin is not configured." });
      return;
    }
    const body = req.body as {
      groupId?: string;
      quiz_title?: string;
      topic?: string;
      language?: string;
      difficulty?: string;
      folderId?: string | null;
      exam_pattern?: RawExamPattern;
      questions?: RawV2Question[];
      sendPush?: boolean;
      dry_run?: boolean;
    };
    if (!body.groupId?.trim() || !body.quiz_title?.trim() || !Array.isArray(body.questions) || body.questions.length === 0) {
      res.status(400).json({ error: "groupId, quiz_title, and non-empty questions are required." });
      return;
    }
    const validated = normalizeV2QuizQuestions(body.questions);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }
    const ep = body.exam_pattern;
    const positiveMarks = typeof ep?.positive_marks === "number" && ep.positive_marks > 0 ? ep.positive_marks : 1.0;
    const negativeMarks = typeof ep?.negative_marks === "number" && ep.negative_marks >= 0 ? ep.negative_marks : 0.0;
    const examPatternObj = ep
      ? {
          name: String(ep.name ?? "").trim(),
          totalQuestions: Number(ep.total_questions ?? validated.questions.length),
          positiveMarks,
          negativeMarks,
          targetTimeFactualSec: Number(ep.target_time_factual_sec ?? 40),
          targetTimeOtherSec: Number(ep.target_time_other_sec ?? 45),
          avgExamTimeSec: Number(ep.avg_exam_time_sec ?? 56),
          scoringModel: String(ep.scoring_model ?? "expected_value_ratio").trim(),
        }
      : null;

    const difficultyRaw = String(body.difficulty ?? "MEDIUM").toUpperCase();
    const difficulty = difficultyRaw === "EASY" || difficultyRaw === "HARD" ? difficultyRaw : "MEDIUM";
    const docPayload = {
      title: body.quiz_title.trim(),
      topic: (body.topic ?? "General").trim(),
      difficulty,
      importSource: "JSON",
      questionsJson: JSON.stringify(validated.questions),
      positiveMarks,
      negativeMarks,
      timeLimitSeconds: null,
      perQuestionLimitSeconds: examPatternObj?.targetTimeOtherSec ?? null,
      language: (body.language ?? "en").trim() || "en",
      examPatternJson: examPatternObj ? JSON.stringify(examPatternObj) : "",
      isPinned: false,
      isArchived: false,
      folderId: body.folderId?.trim() || null,
      createdByUid: "studycircle_agent",
      createdByName: "StudyCircle Agent",
      createdAt: Date.now(),
    };
    if (body.dry_run) {
      res.json({
        ok: true,
        dry_run: true,
        questionCount: validated.questions.length,
        examPattern: examPatternObj,
        previewTitle: docPayload.title,
      });
      return;
    }
    const db = getFirestore(adminApp);
    const ref = await db.collection("studyGroups").doc(body.groupId.trim()).collection("quizzes").add(docPayload);
    const pushResult = body.sendPush
      ? await sendGroupPushFromAgent(
          adminApp,
          body.groupId.trim(),
          `New Quiz: ${docPayload.title}`,
          `${validated.questions.length} questions · ${docPayload.topic}`,
          "quiz"
        ).catch(() => ({ sent: 0, failed: 0, tokens: 0 }))
      : null;
    res.json({ ok: true, quizId: ref.id, questionCount: validated.questions.length, push: pushResult });
  });

  // 4. Create task in a circle (optional quiz attachment and push alert, dry_run supported)
  router.post("/tasks", async (req, res) => {
    const adminApp = ensureAdminApp(config);
    if (!adminApp) {
      res.status(503).json({ error: "Firebase Admin is not configured." });
      return;
    }
    const { groupId, title, description, topic, frequency, quizId, colorHex, dueAt, sendPush, dry_run } = req.body as {
      groupId?: string;
      title?: string;
      description?: string;
      topic?: string;
      frequency?: string;
      quizId?: string;
      colorHex?: string;
      dueAt?: number;
      sendPush?: boolean;
      dry_run?: boolean;
    };
    if (!groupId?.trim() || !title?.trim()) {
      res.status(400).json({ error: "groupId and title are required." });
      return;
    }
    const now = Date.now();
    const normFreq = String(frequency ?? "DAILY").toUpperCase();
    const resolvedFreq = normFreq === "WEEKLY" || normFreq === "ONCE" ? normFreq : "DAILY";
    const resolvedDueAt = typeof dueAt === "number" && dueAt > now
      ? dueAt
      : resolvedFreq === "WEEKLY"
        ? now + 7 * 24 * 60 * 60 * 1000
        : now + 24 * 60 * 60 * 1000;
    const payload = {
      groupId: groupId.trim(),
      title: title.trim(),
      description: (description ?? "").trim(),
      topic: (topic ?? "General").trim() || "General",
      frequency: resolvedFreq,
      colorHex: (colorHex ?? "#2563EB").trim() || "#2563EB",
      dueAt: resolvedDueAt,
      subTasks: [],
      attachedResources: [],
      quizId: quizId?.trim() || null,
      isPinned: false,
      isArchived: false,
      responses: {},
      createdByUid: "studycircle_agent",
      createdByName: "StudyCircle Agent",
      createdAt: now,
    };
    if (dry_run) {
      res.json({ ok: true, dry_run: true, sendPush: Boolean(sendPush), preview: payload });
      return;
    }
    const db = getFirestore(adminApp);
    const ref = await db.collection("studyGroups").doc(groupId.trim()).collection("tasks").add(payload);
    const pushResult = sendPush
      ? await sendGroupPushFromAgent(
          adminApp,
          groupId.trim(),
          `New Task: ${payload.title}`,
          payload.description || `${resolvedFreq} task · ${payload.topic}`,
          "task"
        ).catch(() => ({ sent: 0, failed: 0, tokens: 0 }))
      : null;
    res.json({ ok: true, taskId: ref.id, push: pushResult });
  });

  return router;
}
