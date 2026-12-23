import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";

const FIREBASE_JWKS = createRemoteJWKSet(
  new URL(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
  )
);

export interface AuthenticatedRequest extends Request {
  uid?: string;
}

export function requireFirebaseAuth(projectId: string) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization ?? "";
    if (!authHeader.startsWith("Bearer ")) {
      res.status(401).json({ error: "Missing Bearer Firebase ID token." });
      return;
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      res.status(401).json({ error: "Empty Firebase ID token." });
      return;
    }

    try {
      const { payload } = await jwtVerify(token, FIREBASE_JWKS, {
        issuer: `https://securetoken.google.com/${projectId}`,
        audience: projectId,
      });
      if (!payload.sub) {
        res.status(401).json({ error: "Firebase token missing subject (uid)." });
        return;
      }
      req.uid = payload.sub;
      next();
    } catch {
      res.status(401).json({ error: "Invalid or expired Firebase ID token." });
    }
  };
}
