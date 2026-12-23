import cors from "cors";
import express from "express";
import { loadConfig } from "./config.js";
import { requireFirebaseAuth } from "./middleware/auth.js";
import { createAiRouter } from "./routes/ai.js";
import { createVaultRouter } from "./routes/vault.js";

const config = loadConfig();
const app = express();

app.use(
  cors({
    origin: config.allowedOrigins.includes("*") ? true : config.allowedOrigins,
  })
);
app.use(express.json({ limit: "25mb" }));

// Public health probe — exposes only non-secret readiness flags.
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    env: config.nodeEnv,
    firebaseProjectId: config.firebaseProjectId,
    cloudinaryConfigured: Boolean(config.cloudinary),
    geminiConfigured: Boolean(config.geminiApiKey),
    geminiModel: config.geminiModel,
  });
});

// Protected routes require a valid Firebase ID token.
const authGuard = requireFirebaseAuth(config.firebaseProjectId);
app.use("/v1/vault", authGuard, createVaultRouter(config));
app.use("/v1/ai", authGuard, createAiRouter(config));

app.listen(config.port, "0.0.0.0", () => {
  console.log(
    `[studycircle-backend] listening on 0.0.0.0:${config.port} ` +
      `(cloudinary=${Boolean(config.cloudinary)}, gemini=${Boolean(config.geminiApiKey)}, project=${config.firebaseProjectId})`
  );
});
