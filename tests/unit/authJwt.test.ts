import express from "express";
import { SignJWT } from "jose";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { authJwt } from "../../src/api/middleware/authJwt.js";
import { traceContext } from "../../src/api/middleware/traceContext.js";
import { createLogger } from "../../src/observability/logger.js";

const JWT_SECRET = "test-jwt-secret-at-least-16-chars";

async function createSignedToken(
  payload: Record<string, unknown>,
  options?: {
    secret?: string;
    alg?: "HS256" | "HS384" | "HS512";
    expiresIn?: string | number;
  },
): Promise<string> {
  const secretKey = new TextEncoder().encode(options?.secret ?? JWT_SECRET);
  const builder = new SignJWT(payload).setProtectedHeader({
    alg: options?.alg ?? "HS256",
  });
  if (options?.expiresIn !== undefined) {
    builder.setExpirationTime(options.expiresIn);
  } else {
    builder.setExpirationTime("5m");
  }
  return builder.sign(secretKey);
}

function createAuthTestApp() {
  const logger = createLogger({ LOG_LEVEL: "silent", LOG_ASYNC: false });
  const app = express();
  app.use(traceContext(logger));
  app.get("/admin/ping", authJwt(JWT_SECRET), (req, res) => {
    res.status(200).json({ ok: true, traceId: req.traceId });
  });
  return app;
}

describe("authJwt middleware", () => {
  it('calls next() for valid HS256 JWT with role: "admin"', async () => {
    const app = createAuthTestApp();
    const token = await createSignedToken({ sub: "ops-1", role: "admin" });

    const res = await request(app)
      .get("/admin/ping")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("accepts case-insensitive Bearer scheme", async () => {
    const app = createAuthTestApp();
    const token = await createSignedToken({ sub: "ops-1", role: "admin" });

    const res = await request(app)
      .get("/admin/ping")
      .set("Authorization", `bearer ${token}`);

    expect(res.status).toBe(200);
  });

  it('returns 403 for valid HS256 JWT with role: "viewer" or missing role', async () => {
    const app = createAuthTestApp();
    const viewerToken = await createSignedToken({ sub: "user-1", role: "viewer" });
    const noRoleToken = await createSignedToken({ sub: "user-2" });

    const viewerRes = await request(app)
      .get("/admin/ping")
      .set("Authorization", `Bearer ${viewerToken}`);
    expect(viewerRes.status).toBe(403);
    expect(viewerRes.body.error).toBe("Forbidden");

    const noRoleRes = await request(app)
      .get("/admin/ping")
      .set("Authorization", `Bearer ${noRoleToken}`);
    expect(noRoleRes.status).toBe(403);
  });

  it("returns 401 when Authorization header is missing or non-Bearer", async () => {
    const app = createAuthTestApp();

    const missingRes = await request(app).get("/admin/ping");
    expect(missingRes.status).toBe(401);

    const basicRes = await request(app)
      .get("/admin/ping")
      .set("Authorization", "Basic dXNlcjpwYXNz");
    expect(basicRes.status).toBe(401);
  });

  it("returns 401 for malformed, expired, wrong-secret, or non-HS256 JWTs", async () => {
    const app = createAuthTestApp();

    const malformedRes = await request(app)
      .get("/admin/ping")
      .set("Authorization", "Bearer not-a-valid-jwt");
    expect(malformedRes.status).toBe(401);

    const expiredToken = await createSignedToken(
      { sub: "ops-1", role: "admin" },
      { expiresIn: -60 },
    );
    const expiredRes = await request(app)
      .get("/admin/ping")
      .set("Authorization", `Bearer ${expiredToken}`);
    expect(expiredRes.status).toBe(401);

    const wrongSecretToken = await createSignedToken(
      { sub: "ops-1", role: "admin" },
      { secret: "different-jwt-secret-16-chars" },
    );
    const wrongSecretRes = await request(app)
      .get("/admin/ping")
      .set("Authorization", `Bearer ${wrongSecretToken}`);
    expect(wrongSecretRes.status).toBe(401);

    const hs512Token = await createSignedToken(
      { sub: "ops-1", role: "admin" },
      { alg: "HS512" },
    );
    const nonHs256Res = await request(app)
      .get("/admin/ping")
      .set("Authorization", `Bearer ${hs512Token}`);
    expect(nonHs256Res.status).toBe(401);
  });
});
