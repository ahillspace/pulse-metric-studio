import { desktopFetch } from "../desktop-transport";
import { TableauGroupCreationAccessSchema, type DatasourceCatalog, type TableauGroupCreationAccess } from "@pulse-metric-studio/shared";

/**
 * Pull a human-readable message out of an error response body. The server can
 * return `error` as a bare string OR as a structured object (e.g. an MQS
 * validation error). A prior version passed the raw value to `new Error(...)`,
 * so an object surfaced in the UI as the useless string "[object Object]".
 */
export function extractErrorMessage(data: unknown, status: number): string {
  const record =
    data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  const err = record?.error;
  if (typeof err === "string" && err.trim()) return err;
  if (err && typeof err === "object") {
    const nested = (err as Record<string, unknown>).message;
    if (typeof nested === "string" && nested.trim()) return nested;
    try {
      return JSON.stringify(err);
    } catch {
      // fall through to the generic message
    }
  }
  if (typeof record?.message === "string" && record.message.trim())
    return record.message;
  return `Request failed (${status})`;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

async function req<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const resp = await desktopFetch(url, {
    method,
    headers:
      body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    throw new ApiError(extractErrorMessage(data, resp.status), resp.status);
  }
  return data as T;
}

// -- tableau ------------------------------------------------------------------

export interface TableauSessionInfo {
  connectionId: string;
  sessionGeneration: number;
  serverUrl: string;
  siteContentUrl: string;
  siteId: string;
  userId: string;
  userName?: string;
  siteRole?: string;
  groupCreation?: TableauGroupCreationAccess;
}

export interface ConnectionSummary {
  id: string;
  label: string;
  serverUrl: string;
  siteContentUrl: string;
  isActive: boolean;
}

function isStatusSession(value: unknown): value is TableauSessionInfo {
  if (!value || typeof value !== "object") return false;
  const session = value as Partial<TableauSessionInfo>;
  return [session.connectionId, session.serverUrl, session.siteId, session.userId]
    .every((id) => typeof id === "string" && id.trim() !== "")
    && typeof session.siteContentUrl === "string"
    && typeof session.sessionGeneration === "number"
    && Number.isSafeInteger(session.sessionGeneration)
    && session.sessionGeneration >= 0
    && (session.userName === undefined || typeof session.userName === "string")
    && (session.siteRole === undefined || typeof session.siteRole === "string")
    && (session.groupCreation === undefined || TableauGroupCreationAccessSchema.safeParse(session.groupCreation).success);
}

export const api = {
  async status(options?: { restore?: boolean }) {
    const status = await req<{
      connected: boolean;
      reachable?: boolean;
      availabilityError?: string;
      restored?: boolean;
      hasStoredProfile?: boolean;
      session?: TableauSessionInfo;
    }>(`/api/tableau/status${options?.restore === false ? "?restore=false" : ""}`);
    if (typeof status?.connected !== "boolean"
      || (status.connected && !isStatusSession(status.session))
      || (status.reachable !== undefined && typeof status.reachable !== "boolean")
      || (status.availabilityError !== undefined && typeof status.availabilityError !== "string")) {
      throw new Error("The server returned an invalid Tableau connection status. Retry the status check.");
    }
    return status;
  },
  disconnect: (owner: Pick<TableauSessionInfo, "connectionId" | "sessionGeneration">) =>
    req<{ ok: true }>("/api/tableau/disconnect", "POST", owner),
  connections: () =>
    req<{ connections: ConnectionSummary[] }>("/api/tableau/connections"),
  deleteConnection: (id: string) =>
    req<{ ok: true }>(`/api/tableau/connections/${id}`, "DELETE"),
  activateConnection: (id: string) =>
    req<{ ok: true }>(`/api/tableau/connections/${id}/activate`, "POST"),

  datasources: () =>
    req<{
      datasources: Array<{ luid: string; name: string; projectName: string }>;
    }>("/api/datasources"),
  fields: (luid: string, refresh = false) =>
    req<{ catalog: DatasourceCatalog }>(
      `/api/datasources/${encodeURIComponent(luid)}/fields${refresh ? "?refresh=1" : ""}`,
    ),
};
