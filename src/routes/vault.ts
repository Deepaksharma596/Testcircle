import { randomUUID } from "node:crypto";
import { v2 as cloudinary } from "cloudinary";
import { Router } from "express";
import type { AppConfig } from "../config.js";
import type { AuthenticatedRequest } from "../middleware/auth.js";

function sanitizeSegment(raw: string): string {
  return (
    raw
      .trim()
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 80) || "file"
  );
}

export function buildPdfThumbnailUrl(cloudName: string, publicId: string): string {
  const cleanId = publicId.replace(/\.pdf$/i, "");
  return `https://res.cloudinary.com/${cloudName}/image/upload/pg_1,c_fill,w_480,h_640,q_auto,f_jpg/${cleanId}.jpg`;
}

export function buildImageThumbnailUrl(cloudName: string, publicId: string): string {
  return `https://res.cloudinary.com/${cloudName}/image/upload/c_fill,w_480,h_640,q_auto,f_jpg/${publicId}`;
}

export function createVaultRouter(config: AppConfig): Router {
  const router = Router();

  if (config.cloudinary) {
    cloudinary.config({
      cloud_name: config.cloudinary.cloudName,
      api_key: config.cloudinary.apiKey,
      api_secret: config.cloudinary.apiSecret,
      secure: true,
    });
  }

  /**
   * Issues a short-lived signed upload payload scoped strictly to
   * `{vaultRoot}/{groupId}/` so Cloudinary API secrets never leave the server.
   */
  router.post("/sign-upload", (req: AuthenticatedRequest, res) => {
    const cld = config.cloudinary;
    if (!cld) {
      res.status(503).json({
        error: "Cloudinary is not configured. Set CLOUDINARY_URL or CLOUDINARY_* env vars.",
      });
      return;
    }

    const { groupId, fileName, mimeType, sizeBytes } = req.body as {
      groupId?: string;
      fileName?: string;
      mimeType?: string;
      sizeBytes?: number;
    };

    if (!groupId || !fileName) {
      res.status(400).json({ error: "groupId and fileName are required." });
      return;
    }

    if ((sizeBytes ?? 0) > config.maxUploadBytes) {
      res.status(413).json({
        error: `File exceeds max upload limit of ${Math.round(config.maxUploadBytes / (1024 * 1024))} MB.`,
      });
      return;
    }

    const safeGroupId = sanitizeSegment(groupId);
    const baseName = sanitizeSegment(fileName.replace(/\.[^.]+$/, ""));
    const folder = `${cld.vaultRoot}/${safeGroupId}`;
    const publicId = `${Date.now()}_${randomUUID().slice(0, 8)}_${baseName}`;
    const timestamp = Math.floor(Date.now() / 1000);

    const normalizedMime = (mimeType ?? "").toLowerCase();
    const isPdf = normalizedMime === "application/pdf" || fileName.toLowerCase().endsWith(".pdf");
    const isImage = normalizedMime.startsWith("image/");
    // Upload PDFs as resource_type="image" so Cloudinary can generate page-1 JPG thumbnails via pg_1.
    const resourceType: "image" | "raw" = isPdf || isImage ? "image" : "raw";

    const paramsToSign: Record<string, string | number> = {
      folder,
      public_id: publicId,
      timestamp,
    };

    const signature = cloudinary.utils.api_sign_request(paramsToSign, cld.apiSecret);
    const fullPublicId = `${folder}/${publicId}`;

    const thumbnailUrl = isPdf
      ? buildPdfThumbnailUrl(cld.cloudName, fullPublicId)
      : isImage
        ? buildImageThumbnailUrl(cld.cloudName, fullPublicId)
        : null;

    res.json({
      cloudName: cld.cloudName,
      apiKey: cld.apiKey,
      uploadUrl: `https://api.cloudinary.com/v1_1/${cld.cloudName}/${resourceType}/upload`,
      timestamp,
      signature,
      folder,
      publicId,
      fullPublicId,
      resourceType,
      thumbnailUrl,
    });
  });

  /**
   * Returns a clean Cloudinary page-1 image thumbnail URL for an existing PDF or image asset.
   */
  router.post("/thumbnail-url", (req: AuthenticatedRequest, res) => {
    const cld = config.cloudinary;
    if (!cld) {
      res.status(503).json({ error: "Cloudinary is not configured." });
      return;
    }

    const { publicId, isPdf } = req.body as { publicId?: string; isPdf?: boolean };
    if (!publicId || publicId.includes("..")) {
      res.status(400).json({ error: "A valid publicId is required." });
      return;
    }

    const thumbnailUrl = isPdf
      ? buildPdfThumbnailUrl(cld.cloudName, publicId)
      : buildImageThumbnailUrl(cld.cloudName, publicId);

    res.json({ thumbnailUrl });
  });

  /**
   * Generates a signed Cloudinary delivery URL for PDFs/raw files when direct
   * unsigned delivery returns HTTP 401/403 due to Cloudinary PDF security settings.
   */
  router.post("/sign-download", (req: AuthenticatedRequest, res) => {
    const cld = config.cloudinary;
    if (!cld) {
      res.status(503).json({ error: "Cloudinary is not configured." });
      return;
    }

    const { publicId, resourceType } = req.body as {
      publicId?: string;
      resourceType?: "image" | "raw";
    };
    if (!publicId || publicId.includes("..")) {
      res.status(400).json({ error: "A valid publicId is required." });
      return;
    }

    const rType: "image" | "raw" = resourceType === "raw" ? "raw" : "image";
    const format = rType === "raw" ? "" : (publicId.toLowerCase().endsWith(".pdf") ? "pdf" : "pdf");
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    const cleanId = rType === "image" ? publicId.replace(/\.pdf$/i, "") : publicId;

    const signedUrl = cloudinary.url(cleanId, {
      resource_type: rType,
      type: "upload",
      secure: true,
      sign_url: true,
      ...(rType === "image" ? { format: "pdf" } : {}),
    });

    const privateDownloadUrl = cloudinary.utils.private_download_url(
      cleanId,
      rType === "raw" ? "" : format,
      {
        resource_type: rType,
        type: "upload",
        expires_at: expiresAt,
      }
    );

    const altType: "image" | "raw" = rType === "raw" ? "image" : "raw";
    const altDownloadUrl = cloudinary.utils.private_download_url(
      altType === "image" ? publicId.replace(/\.pdf$/i, "") : publicId,
      altType === "raw" ? "" : "pdf",
      {
        resource_type: altType,
        type: "upload",
        expires_at: expiresAt,
      }
    );

    res.json({ signedUrl, privateDownloadUrl, altDownloadUrl, expiresAt });
  });

  /**
   * Deletes an asset owned by the specified group. Cross-group shared copies reference
   * the same asset via Firestore `sharedWithGroups`, so only the owning group deletes it.
   */
  router.delete("/asset", async (req: AuthenticatedRequest, res) => {
    const cld = config.cloudinary;
    if (!cld) {
      res.status(503).json({ error: "Cloudinary is not configured." });
      return;
    }

    const { groupId, publicId, resourceType } = req.body as {
      groupId?: string;
      publicId?: string;
      resourceType?: "image" | "raw";
    };

    if (!groupId || !publicId) {
      res.status(400).json({ error: "groupId and publicId are required." });
      return;
    }

    const expectedPrefix = `${cld.vaultRoot}/${sanitizeSegment(groupId)}/`;
    if (!publicId.startsWith(expectedPrefix) || publicId.includes("..")) {
      res.status(403).json({ error: "Asset does not belong to the specified group." });
      return;
    }

    try {
      const result = await cloudinary.uploader.destroy(publicId, {
        resource_type: resourceType === "raw" ? "raw" : "image",
        invalidate: true,
      });
      res.json({ deleted: result.result === "ok" || result.result === "not found", result: result.result });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  return router;
}
