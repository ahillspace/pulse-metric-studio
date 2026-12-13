import { verifyExpectedSession, type ExpectedSessionOwner } from "../application/context.js";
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

export function expectedSessionOwner(request?: FastifyRequest): ExpectedSessionOwner | undefined {
  const encoded = (request?.query as { expectedOwner?: unknown } | undefined)?.expectedOwner;
  if (encoded === undefined) return undefined;
  let input: unknown;
  try {
    if (typeof encoded !== "string" || encoded.length > 8192) throw new Error();
    input = JSON.parse(encoded);
  } catch { throw new PulseApplicationError("invalid_request", "expectedOwner must be a valid session owner."); }
  const parsed = ExpectedOwnerSchema.safeParse(input);
  if (!parsed.success) throw new PulseApplicationError("invalid_request", "expectedOwner must be a valid session owner.");
  return parsed.data;
}

export function requireSession(request?: FastifyRequest) {
  const s = verifyExpectedSession(expectedSessionOwner(request));
  if (!s) {
    const err = new Error("Not connected to Tableau") as Error & {
      statusCode?: number;
    };
    err.statusCode = 401;
    throw err;
  }
  return s;
}
