import { createHash, timingSafeEqual } from "crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import "./server-types.js";

// Empty means unset, matching server.ts's gate — see the note there.
const API_KEY = process.env.VIBEDECKX_API_KEY || undefined;

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Whether a request may use /api/admin/*: it carries the operator key, or this
 * is a solo no-auth deployment without a key, whose only user IS the operator.
 * A Clerk identity never qualifies. Callers answer 404 rather than 403 so the
 * routes' existence isn't leaked.
 *
 * The key is compared here, not only in server.ts's onRequest gate: that gate
 * matches the raw URL while the router matches the decoded one, so
 * `/api/%61dmin/...` reaches these routes without passing it.
 */
export function isOperatorRequest(
  fastify: Pick<FastifyInstance, "authEnabled">,
  request: Pick<FastifyRequest, "headers">,
): boolean {
  if (API_KEY === undefined) return !fastify.authEnabled;
  const provided = request.headers["x-vibedeckx-api-key"];
  return typeof provided === "string" && timingSafeEqual(digest(provided), digest(API_KEY));
}
