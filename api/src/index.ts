import { timingSafeEqual } from "node:crypto";

import { ErrorBody } from "@outfitting/contract";
import { Hono } from "hono";

import { jsonEncoded } from "@/http";
import { registerLockfileRoutes } from "@/routes";
import type { AppEnv } from "@/routes";
import { registerStatusRoutes } from "@/status";

const app = new Hono<AppEnv>();

function tokensMatch(authorization: string | undefined, token: string): boolean {
  const prefix = "Bearer ";
  if (!authorization?.startsWith(prefix)) {
    return false;
  }

  const encoder = new TextEncoder();
  const supplied = encoder.encode(authorization.slice(prefix.length));
  const expected = encoder.encode(token);
  return supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected);
}

app.use("*", async (c, next) => {
  const token = await c.env.OUTFITTING_SYNC_TOKEN.get();
  const authorization = c.req.header("Authorization");

  if (!token || !tokensMatch(authorization, token)) {
    return jsonEncoded(c, ErrorBody, { error: "Unauthorized" }, 401);
  }

  return next();
});

registerLockfileRoutes(app);
registerStatusRoutes(app);

app.notFound((c) => jsonEncoded(c, ErrorBody, { error: "Not found" }, 404));

app.onError((error, c) => {
  console.error(
    JSON.stringify({
      message: "Unhandled lockfiles Worker error",
      error: error.message,
    }),
  );
  return jsonEncoded(c, ErrorBody, { error: "Internal server error" }, 500);
});

export { app };
export default app;
