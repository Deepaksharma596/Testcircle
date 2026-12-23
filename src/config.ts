import "dotenv/config";

export interface CloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  vaultRoot: string;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  allowedOrigins: string[];
  maxUploadBytes: number;
  firebaseProjectId: string;
  cloudinary: CloudinaryConfig | null;
  geminiApiKey: string | null;
  geminiModel: string;
}

function parseCloudinaryUrl(rawUrl: string): { cloudName: string; apiKey: string; apiSecret: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "cloudinary:") return null;
    const cloudName = parsed.hostname;
    const apiKey = decodeURIComponent(parsed.username);
    const apiSecret = decodeURIComponent(parsed.password);
    if (!cloudName || !apiKey || !apiSecret) return null;
    return { cloudName, apiKey, apiSecret };
  } catch {
    return null;
  }
}

export function loadConfig(): AppConfig {
  const port = Number(process.env.PORT ?? 8080);
  const nodeEnv = (process.env.NODE_ENV ?? "development").trim();
  const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const maxUploadMb = Math.max(1, Number(process.env.MAX_UPLOAD_MB ?? 50));
  const firebaseProjectId = (process.env.FIREBASE_PROJECT_ID ?? "study-347c5").trim();
  const vaultRoot = (process.env.CLOUDINARY_VAULT_ROOT ?? "studycircle/vault")
    .trim()
    .replace(/^\/+|\/+$/g, "");

  const fromUrl = parseCloudinaryUrl(process.env.CLOUDINARY_URL ?? "");
  const cloudName = fromUrl?.cloudName || (process.env.CLOUDINARY_CLOUD_NAME ?? "").trim();
  const apiKey = fromUrl?.apiKey || (process.env.CLOUDINARY_API_KEY ?? "").trim();
  const apiSecret = fromUrl?.apiSecret || (process.env.CLOUDINARY_API_SECRET ?? "").trim();

  const cloudinary: CloudinaryConfig | null =
    cloudName && apiKey && apiSecret
      ? { cloudName, apiKey, apiSecret, vaultRoot }
      : null;

  const geminiApiKey = (process.env.GEMINI_API_KEY ?? "").trim() || null;
  const geminiModel = (process.env.GEMINI_MODEL ?? "gemini-3.8-flash").trim();

  return {
    port,
    nodeEnv,
    allowedOrigins,
    maxUploadBytes: maxUploadMb * 1024 * 1024,
    firebaseProjectId,
    cloudinary,
    geminiApiKey,
    geminiModel,
  };
}
