import type { RequestHandler } from "express";
import { jwtVerify } from "jose";

const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;

export function authJwt(jwtSecret: string): RequestHandler {
  const secretKey = new TextEncoder().encode(jwtSecret);

  return async (req, res, next) => {
    const authHeader = req.header("authorization");
    const match = typeof authHeader === "string" ? BEARER_PATTERN.exec(authHeader) : null;
    const token = match?.[1];

    if (!token) {
      res.status(401).json({ error: "Unauthorized", traceId: req.traceId });
      return;
    }

    let role: unknown;
    try {
      const { payload } = await jwtVerify(token, secretKey, {
        algorithms: ["HS256"],
      });
      role = payload.role;
    } catch {
      res.status(401).json({ error: "Unauthorized", traceId: req.traceId });
      return;
    }

    if (role !== "admin") {
      res.status(403).json({ error: "Forbidden", traceId: req.traceId });
      return;
    }

    next();
  };
}
