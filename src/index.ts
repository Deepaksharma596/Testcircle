import cors from "cors";
import express from "express";
import { loadConfig } from "./config.js";
import { requireFirebaseAuth } from "./middleware/auth.js";
import { createAiRouter } from "./routes/ai.js";
import { createAgentRouter } from "./routes/agent.js";
import { createCallsRouter } from "./routes/calls.js";
import { createNotificationsRouter, isFcmReady } from "./routes/notifications.js";
import { createVaultRouter } from "./routes/vault.js";

const config = loadConfig();
const app = express();

app.use(
  cors({
    origin: config.allowedOrigins.includes("*") ? true : config.allowedOrigins,
  })
);
app.use(express.json({ limit: "25mb" }));

// Clean root status endpoint — exposes only non-secret service metadata.
app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "studycircle-backend",
    health: "/health",
  });
});

// Public health probe — exposes only non-secret readiness flags.
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    env: config.nodeEnv,
    firebaseProjectId: config.firebaseProjectId,
    cloudinaryConfigured: Boolean(config.cloudinary),
    geminiConfigured: Boolean(config.geminiApiKey),
    fcmConfigured: isFcmReady(config),
    callsConfigured: true,
    livekitConfigured: Boolean(config.livekit),
    livekitMode: config.livekit?.apiSecret && config.livekit?.apiKey
      ? "key_secret"
      : config.livekit?.tokenEndpoint
        ? "token_endpoint"
        : "none",
    fallbackCallProvider: "ffmuc",
    geminiModel: config.geminiModel,
  });
});

// Protected routes require a valid Firebase ID token.
const authGuard = requireFirebaseAuth(config.firebaseProjectId);
app.use("/v1/vault", authGuard, createVaultRouter(config));
app.use("/v1/ai", authGuard, createAiRouter(config));
app.use("/v1/notifications", authGuard, createNotificationsRouter(config));
app.use("/v1/calls", authGuard, createCallsRouter(config));
app.use("/v1/agent", createAgentRouter(config));

// Export app for Vercel serverless deployment (`api/index.ts`).
export default app;

// Only bind a TCP port when running outside Vercel serverless runtime (e.g. Render/Docker/local).
if (!process.env.VERCEL) {
  app.listen(config.port, "0.0.0.0", () => {
    console.log(
      `[studycircle-backend] listening on 0.0.0.0:${config.port} ` +
        `(cloudinary=${Boolean(config.cloudinary)}, gemini=${Boolean(config.geminiApiKey)}, fcm=${isFcmReady(config)}, project=${config.firebaseProjectId})`
    );
  });
}
