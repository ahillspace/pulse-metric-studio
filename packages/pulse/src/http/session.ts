import { getSession, getSessionContext, isSessionCurrent } from "@pulse-metric-studio/core";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { PulseApplicationError } from "../application/errors.js";

const ExpectedOwnerSchema = z.object({
  connectionId: z.string().min(1).max(512),
  serverUrl: z.string().url().max(2048),
  siteId: z.string().min(1).max(512),
  userId: z.string().min(1).max(512),
  sessionGeneration: z.number().int().nonnegative(),
}).strict();

/** Match the session captured by the renderer before admitting a reviewed command. */
export function verifyExpectedSession(request?: FastifyRequest) {
  const s = getSession();
  const encodedOwner = (request?.query as { expectedOwner?: unknown } | undefined)?.expectedOwner;
  if (encodedOwner !== undefined) {
    let input: unknown;
    try {
      if (typeof encodedOwner !== "string" || encodedOwner.length > 8192) throw new Error();
      input = JSON.parse(encodedOwner);
    } catch { throw new PulseApplicationError("invalid_request", "expectedOwner must be a valid session owner."); }
    const parsed = ExpectedOwnerSchema.safeParse(input);
    if (!parsed.success) throw new PulseApplicationError("invalid_request", "expectedOwner must be a valid session owner.");
    const owner = parsed.data;
    const context = s && getSessionContext(s);
    if (!s || !context || !isSessionCurrent(s) || owner.connectionId !== context.connectionId ||
      owner.sessionGeneration !== context.generation || owner.serverUrl !== s.serverUrl ||
      owner.siteId !== s.siteId || owner.userId !== s.userId)
      throw new PulseApplicationError("tableau_context_changed", "The Tableau session changed before this request started. Retry from the current connection.", 409);
  }
  return s;
}

export function requireSession(request?: FastifyRequest) {
  const s = verifyExpectedSession(request);
  if (!s) {
    const err = new Error("Not connected to Tableau") as Error & {
      statusCode?: number;
    };
    err.statusCode = 401;
    throw err;
  }
  return s;
}
