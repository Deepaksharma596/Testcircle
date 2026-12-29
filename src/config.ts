import "dotenv/config";

export interface CloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  vaultRoot: string;
}

export interface ServiceAccountLike {
  project_id?: string;
  client_email?: string;
  private_key?: string;
  [key: string]: unknown;
}

export interface LiveKitConfig {
  url: string;
  apiKey?: string;
  apiSecret?: string;
  tokenEndpoint?: string;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  allowedOrigins: string[];
  maxUploadBytes: number;
  firebaseProjectId: string;
  firebaseServiceAccount: ServiceAccountLike | null;
  cloudinary: CloudinaryConfig | null;
  livekit: LiveKitConfig | null;
  geminiApiKey: string | null;
  geminiModel: string;
}

function parseCloudinaryUrl(rawUrl: string): { cloudName: string; apiKey: string; apiSecret: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "cloudinary:") return null;
    const cloudName = parsed.hostname.trim();
    const apiKey = decodeURIComponent(parsed.username).trim();
    const apiSecret = decodeURIComponent(parsed.password).trim();
    // Reject literal template placeholders like <your_api_key> or <12345>.
    if (
      !cloudName || !apiKey || !apiSecret ||
      apiKey.includes("<") || apiKey.includes(">") ||
      apiSecret.includes("<") || apiSecret.includes(">")
    ) {
      return null;
    }
    return { cloudName, apiKey, apiSecret };
  } catch {
    return null;
  }
}

function parseServiceAccount(raw: string): ServiceAccountLike | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const decoded = trimmed.startsWith("{")
      ? trimmed
      : Buffer.from(trimmed, "base64").toString("utf8");
    const parsed = JSON.parse(decoded) as ServiceAccountLike;
    if (typeof parsed.private_key === "string") {
      parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
    }
    if (!parsed.client_email || !parsed.private_key) return null;
    return parsed;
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
    cloudName && apiKey && apiSecret && !apiKey.includes("<") && !apiSecret.includes("<")
      ? { cloudName, apiKey, apiSecret, vaultRoot }
      : null;

  const firebaseServiceAccount = parseServiceAccount(
    process.env.FIREBASE_SERVICE_ACCOUNT_KEY ??
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON ??
      ""
  );

  const livekitUrl = (process.env.LIVEKIT_URL ?? "").trim();
  const livekitApiKey = (process.env.LIVEKIT_API_KEY ?? "").trim();
  const livekitApiSecret = (process.env.LIVEKIT_API_SECRET ?? "").trim();
  const livekitTokenEndpoint = (process.env.LIVEKIT_TOKEN_ENDPOINT ?? "").trim();
  const livekit: LiveKitConfig | null =
    livekitUrl && ((livekitApiKey && livekitApiSecret) || livekitTokenEndpoint)
      ? {
          url: livekitUrl,
          ...(livekitApiKey ? { apiKey: livekitApiKey } : {}),
          ...(livekitApiSecret ? { apiSecret: livekitApiSecret } : {}),
          ...(livekitTokenEndpoint ? { tokenEndpoint: livekitTokenEndpoint } : {}),
        }
      : null;

  const geminiApiKey = (process.env.GEMINI_API_KEY ?? "").trim() || null;
  const geminiModel = (process.env.GEMINI_MODEL ?? "gemini-3.8-flash").trim();

  return {
    port,
    nodeEnv,
    allowedOrigins,
    maxUploadBytes: maxUploadMb * 1024 * 1024,
    firebaseProjectId,
    firebaseServiceAccount,
    cloudinary,
    livekit,
    geminiApiKey,
    geminiModel,
  };
}
