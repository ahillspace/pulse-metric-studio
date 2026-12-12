import '@fastify/sensible';
import { z } from 'zod';
import { credentialOperationFingerprint } from '../db/crypto.js';
import type { FastifyInstance } from 'fastify';
import {
  createCredentialBrokerClient,
  CredentialBrokerError,
  type CredentialBrokerClient,
} from './credential-broker.js';
import { apiPath, classifyStatus, DEFAULT_MAX_RESPONSE_BYTES, getTableauThrottleStatus, readBoundedBody, parseTableauProviderError, TableauError, TableauResponseSizeError, type TableauSession } from './rest-client.js';
import { invalidateFieldsCache, listDatasources } from './vds-fields.js';
import { discoverRestApiVersion, patSignin } from './signin.js';
import { createTableauCallTrace, observedTableauFetch, finishObservedTableauResponse, type TableauCallTrace } from './telemetry.js';
import {
  clearSession,
  beginTableauUserAccessCheck,
  captureTableauUserAccess,
  getGroupCreationAccess,
  markTableauUserAccessUnavailable,
  deleteConnection,
  getStoredConnection,
  getSession,
  getSessionContext,
  getSessionGeneration,
  isSessionCurrent,
  isTableauUserAccessCheckCurrent,
  listConnections,
  normalizeServerUrl,
  replaceCredentialWithRetirement,
  credentialRetirements,
  credentialRetirement,
  credentialReplacement,
  isCurrentCredentialReplacement,
  markCredentialRetired,
  resolveConnectionSecret,
  saveConnection,
  setActiveConnection,
  setSession,
  StoredCredentialError,
  type CredentialStorageKind,
  type ConnectionProfile,
  type StoredConnection,
  type TableauUserAccessCheck,
} from './session.js';

export interface TableauRouteDependencies {
  credentialBroker?: CredentialBrokerClient & { delete?: (credentialRef: string) => Promise<boolean> };
  discoverRestApiVersion?: typeof discoverRestApiVersion;
  patSignin?: typeof patSignin;
  fetchImpl?: typeof fetch;
}

const ThrottleOwnerSchema = z.object({
  connectionId: z.string().min(1).max(512),
  serverUrl: z.string().url().max(2048),
  siteId: z.string().min(1).max(512),
  userId: z.string().min(1).max(512),
  sessionGeneration: z.number().int().nonnegative(),
}).strict();

function currentStatusAfterSwitch() {
  const current = getSession();
  return current
    ? { connected: true, reachable: false, session: publicSession(current), availabilityError: 'The Tableau connection changed during the status check. Retry connection status.' }
    : { connected: false, hasStoredProfile: getStoredConnection() != null };
}

type TableauStatusResult = ReturnType<typeof currentStatusAfterSwitch> | {
  connected: true;
  reachable: boolean;
  restored?: false;
  session: ReturnType<typeof publicSession>;
  availabilityError?: string;
};
const latestStatusChecks = new WeakMap<TableauSession, {
  check: TableauUserAccessCheck;
  result: Promise<TableauStatusResult>;
}>();

let credentialMutationLock: Promise<void> = Promise.resolve();
async function withCredentialMutationLock<T>(work: () => Promise<T>): Promise<T> {
  const previous = credentialMutationLock;
  let release!: () => void;
  credentialMutationLock = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await work(); } finally { release(); }
}

async function verifyCredentialForCommit(credential: { storageKind: CredentialStorageKind; credentialRef?: string; patSecret: string }, broker: CredentialBrokerClient): Promise<void> {
  if (credential.storageKind === 'os' && (!credential.credentialRef || await broker.resolve(credential.credentialRef) !== credential.patSecret)) {
    throw new Error('The staged OS credential changed before the connection was saved.');
  }
}

type CredentialInput = {
  storageKind?: CredentialStorageKind;
  credentialRef?: string;
  patSecret?: string;
  explicitFallback?: boolean;
};

type ConnectInput = CredentialInput & {
  operationId?: string;
  serverUrl?: string;
  siteContentUrl?: string;
  patName?: string;
  label?: string;
};

type CredentialReconciliationInput = {
  operationId?: string;
  kind?: string;
  connectionId?: string;
  credentialRef?: string;
};

/** Register connection and datasource routes without exposing PAT values. */
export function registerTableauRoutes(
  app: FastifyInstance,
  dependencies: TableauRouteDependencies = {},
): void {
  app.get<{ Querystring: { expectedOwner?: string } }>('/api/tableau/throttle', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const session = getSession();
    const encodedOwner = request.query.expectedOwner;
    if (encodedOwner !== undefined) {
      let owner: z.infer<typeof ThrottleOwnerSchema>;
      try {
        if (typeof encodedOwner !== 'string' || encodedOwner.length > 8192) throw new Error();
        owner = ThrottleOwnerSchema.parse(JSON.parse(encodedOwner));
      } catch { return reply.badRequest('expectedOwner must be a valid session owner.'); }
      const context = session && getSessionContext(session);
      if (!session || !context || !isSessionCurrent(session) || owner.connectionId !== context.connectionId ||
        owner.sessionGeneration !== context.generation || owner.serverUrl !== session.serverUrl ||
        owner.siteId !== session.siteId || owner.userId !== session.userId)
        return reply.code(409).send({ error: 'The Tableau session changed before checking request cooldown.', code: 'tableau_context_changed' });
    }
    if (!session) return reply.unauthorized('Connect to Tableau before checking request cooldown.');
    return getTableauThrottleStatus(session);
  });
  const broker = dependencies.credentialBroker ?? createCredentialBrokerClient();
  const discoverVersion = dependencies.discoverRestApiVersion ?? discoverRestApiVersion;
  const signIn = dependencies.patSignin ?? patSignin;
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const pendingCredentialMutations = new Map<string, PendingCredentialMutation>();
  const pendingActivations = new Map<string, Promise<TableauSession>>();

  async function activateConnection(stored: StoredConnection): Promise<TableauSession> {
    const key = JSON.stringify([getSessionGeneration(), stored.id]);
    const pending = pendingActivations.get(key);
    if (pending) return pending;
    const promise = activateStoredConnection(stored, broker, discoverVersion, signIn, fetchImpl);
    pendingActivations.set(key, promise);
    try { return await promise; }
    finally { if (pendingActivations.get(key) === promise) pendingActivations.delete(key); }
  }

  app.post('/api/tableau/connect', async (req) => {
    const body = req.body as ConnectInput;
    const operationId = parseOperationId(app, body.operationId);
    const coordinates = parseCoordinates(app, body);
    const fingerprint = credentialMutationFingerprint('connect', operationId, body, coordinates);

    return runCredentialMutation(app, pendingCredentialMutations, operationId, fingerprint, async () => {
      const generation = getSessionGeneration();
      if (credentialReplacement(operationId)) throw app.httpErrors.conflict('The connection operation ID is already assigned to another request.');
      const existing = getStoredConnection(operationId);
      if (existing) {
        if (!connectionMatchesCreateAttempt(existing, body, coordinates)) {
          throw app.httpErrors.conflict('The connection operation ID is already assigned to another request.');
        }
        return resumeCommittedCredentialMutation(
          app,
          publicConnection(operationId)!,
          body,
          coordinates,
          broker,
          discoverVersion,
          signIn,
          fetchImpl,
        );
      }

      const credential = await parseCredentialInput(app, body, broker);
      const session = await createTableauSession(coordinates, credential.patSecret, discoverVersion, signIn, fetchImpl);
      return withCredentialMutationLock(async () => {
        await verifyCredentialForCommit(credential, broker);
        assertSessionGeneration(generation);
        if (credentialReplacement(operationId)) throw app.httpErrors.conflict('The connection operation ID is already assigned to another request.');
        let profile: ConnectionProfile;
        try {
          profile = saveConnection({
            id: operationId,
            label: body.label?.trim() || connectionLabel(coordinates.serverUrl, coordinates.siteContentUrl),
            ...coordinates,
            ...(credential.storageKind === 'os'
              ? { storageKind: 'os' as const, credentialRef: credential.credentialRef }
              : { storageKind: 'encrypted' as const, patSecret: credential.patSecret }),
          });
        } catch (saveError) {
          const committed = getStoredConnection(operationId);
          if (!committed || !connectionMatchesCreateAttempt(committed, body, coordinates)) throw saveError;
          profile = publicConnection(operationId)!;
        }
        setSession(session, { connectionId: profile.id, patSecret: credential.patSecret });

        return {
          ok: true as const,
          connection: profile,
          session: publicSession(session),
        };
      });
    });
  });

  app.get<{ Querystring: { restore?: boolean } }>('/api/tableau/status', {
    schema: { querystring: { type: 'object', properties: { restore: { type: 'boolean' } } } },
  }, async (req) => {
    const session = getSession();
    if (!session) {
      if (req.query.restore === false) return { connected: false };
      let stored: ReturnType<typeof getStoredConnection>;
      try {
        stored = getStoredConnection();
      } catch (error) {
        const restoreError = publicCredentialError(error);
        app.log.warn({ code: restoreError.code }, 'Stored Tableau connection could not be read');
        return { connected: false, hasStoredProfile: true, restoreError };
      }
      if (!stored) return { connected: false, hasStoredProfile: false };
      try {
        const restored = await activateConnection(stored);
        return {
          connected: true,
          restored: true,
          connectionId: stored.id,
          session: publicSession(restored),
        };
      } catch (error) {
        const restoreError = publicCredentialError(error);
        app.log.warn({ code: restoreError.code }, 'Stored Tableau connection could not be restored');
        return {
          connected: false,
          hasStoredProfile: true,
          connectionId: stored.id,
          restoreError,
        };
      }
    }

    const check = beginTableauUserAccessCheck(session);
    const result = checkCurrentSessionStatus(session, check);
    latestStatusChecks.set(session, { check, result });
    return result;
  });

  function supersededStatus(session: TableauSession, check: TableauUserAccessCheck): Promise<TableauStatusResult> | TableauStatusResult {
    if (!isSessionCurrent(session) || getSessionContext(session) !== check.context) return currentStatusAfterSwitch();
    const latest = latestStatusChecks.get(session);
    return latest && latest.check !== check ? latest.result : currentStatusAfterSwitch();
  }

  async function checkCurrentSessionStatus(session: TableauSession, check: TableauUserAccessCheck, retried = false, trace: TableauCallTrace = createTableauCallTrace()): Promise<TableauStatusResult> {
    if (retried) trace.retryReason = 'authentication';
    const checkedToken = session.token;
    let response: Response | undefined;
    try {
      response = await observedTableauFetch(
        `${session.serverUrl}${apiPath(session, `/sites/${encodeURIComponent(session.siteId)}/users/${encodeURIComponent(session.userId)}`)}`,
        {
          headers: { 'X-Tableau-Auth': checkedToken, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        }, trace, fetchImpl,
      );
      if (!response.ok) {
        const body = await readBoundedBody(response, DEFAULT_MAX_RESPONSE_BYTES, 10_000).catch(() => '');
        const info = parseTableauProviderError(body, [checkedToken, session.token, session.userId, session.siteId, session.serverUrl]);
        throw new TableauError('Tableau profile check failed.', response.status, '', classifyStatus(response.status, body), info.providerCode, info);
      }
      const payload = await readBoundedBody(response, DEFAULT_MAX_RESPONSE_BYTES, 10_000).then(text => JSON.parse(text)).catch((error: unknown) => {
        if (error instanceof SyntaxError || error instanceof TableauResponseSizeError) return null;
        throw error;
      });
      finishObservedTableauResponse(response);
      if (!isTableauUserAccessCheckCurrent(session, check)) return supersededStatus(session, check);
      if (session.token !== checkedToken) return retried
        ? { connected: true, reachable: true, restored: false, session: publicSession(session) }
        : checkCurrentSessionStatus(session, check, true, trace);
      captureCurrentUserName(session, payload);
      return { connected: true, reachable: true, restored: false, session: publicSession(session) };
    } catch (error) {
      if (!isTableauUserAccessCheckCurrent(session, check)) return supersededStatus(session, check);
      if (session.token !== checkedToken) return retried
        ? { connected: true, reachable: true, restored: false, session: publicSession(session) }
        : checkCurrentSessionStatus(session, check, true, trace);
      if (error instanceof TableauError && error.kind === 'auth') {
        clearSession();
        return { connected: false, hasStoredProfile: getStoredConnection() != null };
      }
      const optionalProfileFailure = error instanceof TableauError && (error.status === 403 || error.status === 404);
      markTableauUserAccessUnavailable(session, optionalProfileFailure);
      const timeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      const status = error instanceof TableauError ? error.status : undefined;
      const code = error instanceof TableauError && /^\d{3,12}$/.test(error.providerCode ?? '') ? error.providerCode : undefined;
      const cause = error instanceof Error && error.cause && typeof error.cause === 'object' ? (error.cause as { code?: unknown }).code : undefined;
      const networkCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID']);
      const networkCode = !status && typeof cause === 'string' && networkCodes.has(cause) ? cause : undefined;
      const reason = optionalProfileFailure ? 'profile_unavailable' : status === 429 ? 'rate_limited' : status ? 'http_error' : timeout ? 'timeout' : 'network_error';
      app.log.warn({ reason, ...(status ? { status } : {}), ...(code ? { code } : {}), ...(networkCode ? { networkCode } : {}) }, 'Tableau account profile check failed');
      if (optionalProfileFailure) return { connected: true, reachable: true, restored: false, session: publicSession(session) };
      const detail = status ? `failed (HTTP ${status}${code ? `, code ${code}` : ''})` : timeout ? 'timed out' : 'could not reach the server';
      return { connected: true, reachable: false, session: publicSession(session),
        availabilityError: `The Tableau account profile check ${detail}. Retry connection status to check again.` };
    } finally { finishObservedTableauResponse(response); }
  }

  app.get('/api/tableau/connections', async () => ({ connections: listConnections() }));
  app.get('/api/tableau/credential-retirements', async () => ({
    retirements: credentialRetirements().filter(item => item.state === 'pending').map(({ ticket, connectionId }) => ({ ticket, connectionId })),
  }));
  app.post('/api/tableau/credential-retirements/:ticket', async (req) => {
    const { ticket } = req.params as { ticket: string };
    return withCredentialMutationLock(async () => {
      const record = credentialRetirement(ticket);
      if (!record) throw app.httpErrors.notFound('Credential retirement not found.');
      if (record.state === 'removed') return { status: 'removed' as const };
      if (listConnections().some(connection => connection.storageKind === 'os' && connection.credentialRef === record.oldRef)) return { status: 'in_use' as const };
      try {
        if (!('delete' in broker) || typeof broker.delete !== 'function') return { status: 'cleanup_failed' as const };
        await broker.delete(record.oldRef);
        markCredentialRetired(record);
        return { status: 'removed' as const };
      } catch { return { status: 'cleanup_failed' as const }; }
    });
  });

  app.post('/api/tableau/connections/reconcile', async (req) => {
    const body = req.body as CredentialReconciliationInput;
    const operationId = parseOperationId(app, body.operationId);
    const credentialRef = body.credentialRef?.trim();
    if (!credentialRef) throw app.httpErrors.badRequest('credentialRef is required for reconciliation.');

    if (body.kind === 'connect') {
      const connection = publicConnection(operationId);
      if (connection?.storageKind === 'os' && connection.credentialRef === credentialRef) {
        return { status: 'committed' as const, connection };
      }
    } else if (body.kind === 'replace') {
      const connectionId = body.connectionId?.trim();
      if (!connectionId) throw app.httpErrors.badRequest('connectionId is required for replacement reconciliation.');
      const recorded = credentialReplacement(operationId);
      if (recorded) {
        if (recorded.connectionId !== connectionId || recorded.profile.storageKind !== 'os' || recorded.profile.credentialRef !== credentialRef) {
          throw app.httpErrors.conflict('The connection operation ID is already assigned to another request.');
        }
        const connection = publicConnection(connectionId);
        const superseded = !connection || !isCurrentCredentialReplacement(operationId, connectionId);
        return { status: 'committed' as const, connection: connection ?? recorded.profile,
          ...(superseded ? { superseded: true as const } : {}),
          ...(recorded.retirement ? { retirement: recorded.retirement } : {}) };
      }
      const connection = publicConnection(connectionId);
      if (connection?.storageKind === 'os' && connection.credentialRef === credentialRef) {
        const saved = credentialRetirements().find(item => item.operationId === operationId && item.connectionId === connectionId && item.newRef === credentialRef);
        return { status: 'committed' as const, connection, ...(saved ? { retirement: { ticket: saved.ticket } } : {}) };
      }
    } else {
      throw app.httpErrors.badRequest('kind must be connect or replace.');
    }

    if (pendingCredentialMutations.has(operationId)) return { status: 'pending' as const };
    return { status: 'not_committed' as const };
  });

  app.post('/api/tableau/connections/:id/activate', async (req) => {
    const { id } = req.params as { id: string };
    const stored = getStoredConnection(id);
    if (!stored) throw app.httpErrors.notFound('Saved Tableau connection not found.');
    try {
      const session = await activateConnection(stored);
      return {
        ok: true,
        connectionId: stored.id,
        session: publicSession(session),
      };
    } catch (error) {
      throwCredentialAccessError(app, error);
    }
  });

  app.put('/api/tableau/connections/:id/credential', async (req) => {
    const { id } = req.params as { id: string };
    const body = req.body as CredentialInput & { operationId?: string; patName?: string };
    const operationId = parseOperationId(app, body.operationId);
    const recorded = credentialReplacement(operationId);
    const stored = getStoredConnection(id);
    const basis = recorded?.profile ?? stored;
    if (!basis) throw app.httpErrors.notFound('Saved Tableau connection not found.');
    const patName = body.patName?.trim() || basis.patName;
    const coordinates = { serverUrl: basis.serverUrl, siteContentUrl: basis.siteContentUrl, patName };
    const fingerprint = credentialMutationFingerprint('replace', operationId, body, coordinates, id);

    return runCredentialMutation(app, pendingCredentialMutations, operationId, fingerprint, async () => {
      const prior = credentialReplacement(operationId);
      if (prior) return replayCredentialReplacement(app, prior, fingerprint);
      const generation = getSessionGeneration();
      if (!stored) throw app.httpErrors.notFound('Saved Tableau connection not found.');
      const credential = await parseCredentialInput(app, body, broker);
      const session = await createTableauSession(coordinates, credential.patSecret, discoverVersion, signIn, fetchImpl);
      return withCredentialMutationLock(async () => {
        const committed = credentialReplacement(operationId);
        if (committed) return replayCredentialReplacement(app, committed, fingerprint);
        await verifyCredentialForCommit(credential, broker);
        assertSessionGeneration(generation);
        const replaced = replaceCredentialWithRetirement(id, {
          patName,
          ...(credential.storageKind === 'os'
            ? { storageKind: 'os' as const, credentialRef: credential.credentialRef }
            : { storageKind: 'encrypted' as const, patSecret: credential.patSecret }),
        }, operationId, fingerprint);
        if (!replaced) throw app.httpErrors.notFound('Saved Tableau connection not found.');
        const { profile, retirement } = replaced;
        const activated = setActiveConnection(id);
        if (activated) setSession(session, { connectionId: id, patSecret: credential.patSecret });
        return {
          ok: true as const, connection: profile, session: activated ? publicSession(session) : null,
          ...(!activated ? { activationError: activationUnavailable() } : {}),
          ...(retirement ? { retirement } : {}),
        };
      });
    });
  });

  app.delete('/api/tableau/connections/:id', async (req) => {
    const { id } = req.params as { id: string };
    const stored = getStoredConnection(id);
    if (!stored) throw app.httpErrors.notFound('Saved Tableau connection not found.');
    const { credentialDisposition } = req.query as { credentialDisposition?: string };
    if (stored.storageKind === 'os' && !['removed', 'retained'].includes(credentialDisposition ?? '')) {
      throw app.httpErrors.badRequest(
        'credentialDisposition must be removed or retained for an OS-managed credential.',
      );
    }
    if (stored.storageKind === 'encrypted' && credentialDisposition !== 'database') {
      throw app.httpErrors.badRequest(
        'credentialDisposition must be database for an encrypted fallback credential.',
      );
    }
    deleteConnection(id);
    return { ok: true, credentialDisposition };
  });

  app.post('/api/tableau/disconnect', async (req) => {
    const body = req.body as { connectionId?: unknown; sessionGeneration?: unknown } | null;
    if (typeof body?.connectionId !== 'string' || !body.connectionId.trim()
      || !Number.isSafeInteger(body.sessionGeneration) || Number(body.sessionGeneration) < 0) {
      throw app.httpErrors.badRequest('connectionId and sessionGeneration are required to disconnect.');
    }
    const active = getSession();
    const connectionId = active ? getSessionContext(active)?.connectionId : getStoredConnection()?.id;
    if (body.connectionId !== connectionId || body.sessionGeneration !== getSessionGeneration()) {
      throw app.httpErrors.conflict('The Tableau connection changed. The newer session was not disconnected.');
    }
    clearSession();
    return { ok: true };
  });

  app.get('/api/datasources', async () => {
    const session = requireSession();
    const datasources = await listDatasources(session);
    return { datasources };
  });

  app.get('/api/datasources/:luid/fields', async (req) => {
    const session = requireSession();
    const { luid } = req.params as { luid: string };
    const refresh = (req.query as { refresh?: string }).refresh === '1';
    if (refresh) invalidateFieldsCache(luid);
    return { catalog: await import('./vds-fields.js').then((module) => module.getFieldCatalog(session, luid)) };
  });

  function requireSession(): TableauSession {
    const session = getSession();
    if (!session) throw app.httpErrors.unauthorized('Not connected to Tableau');
    return session;
  }
}

type CredentialMutationResponse = {
  ok: true;
  connection: ConnectionProfile;
  session: ReturnType<typeof publicSession> | null;
  activationError?: ReturnType<typeof activationUnavailable>;
  retirement?: { ticket: string };
  superseded?: true;
};

function replayCredentialReplacement(
  app: FastifyInstance,
  outcome: NonNullable<ReturnType<typeof credentialReplacement>>,
  fingerprint: string,
): CredentialMutationResponse {
  if (outcome.fingerprint !== fingerprint) throw app.httpErrors.conflict('The connection operation ID is already assigned to another request.');
  const current = publicConnection(outcome.connectionId);
  const superseded = !current || !isCurrentCredentialReplacement(outcome.operationId, outcome.connectionId);
  const active = getSession();
  const session = !superseded && active && isSessionCurrent(active) && getSessionContext(active)?.connectionId === outcome.connectionId ? publicSession(active) : null;
  return { ok: true, connection: current ?? outcome.profile, session,
    ...(superseded ? { superseded: true as const } : !session ? { activationError: activationUnavailable() } : {}),
    ...(outcome.retirement ? { retirement: outcome.retirement } : {}) };
}

type PendingCredentialMutation = {
  fingerprint: string;
  promise: Promise<CredentialMutationResponse>;
};

async function runCredentialMutation(
  app: FastifyInstance,
  pendingMutations: Map<string, PendingCredentialMutation>,
  operationId: string,
  fingerprint: string,
  mutation: () => Promise<CredentialMutationResponse>,
): Promise<CredentialMutationResponse> {
  const pending = pendingMutations.get(operationId);
  if (pending) {
    if (pending.fingerprint !== fingerprint) {
      throw app.httpErrors.conflict('The connection operation ID is already assigned to another request.');
    }
    return pending.promise;
  }

  const promise = mutation();
  pendingMutations.set(operationId, { fingerprint, promise });
  try {
    return await promise;
  } finally {
    if (pendingMutations.get(operationId)?.promise === promise) pendingMutations.delete(operationId);
  }
}

function parseOperationId(app: FastifyInstance, value: string | undefined): string {
  const operationId = value?.trim();
  if (!operationId || !UUID_PATTERN.test(operationId)) {
    throw app.httpErrors.badRequest('operationId must be a UUID.');
  }
  return operationId.toLowerCase();
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function credentialMutationFingerprint(
  kind: 'connect' | 'replace',
  operationId: string,
  body: CredentialInput & { label?: string; patName?: string },
  coordinates: { serverUrl: string; siteContentUrl: string; patName: string },
  connectionId?: string,
): string {
  return JSON.stringify({
    kind,
    operationId,
    connectionId: connectionId ?? null,
    serverUrl: coordinates.serverUrl,
    siteContentUrl: coordinates.siteContentUrl,
    patName: coordinates.patName,
    label: kind === 'connect' ? body.label?.trim() || null : null,
    storageKind: body.storageKind ?? null,
    credentialRef: body.storageKind === 'os' ? body.credentialRef?.trim() ?? null : null,
    explicitFallback: body.storageKind === 'encrypted' ? body.explicitFallback === true : null,
    secretFingerprint: body.storageKind === 'encrypted' && typeof body.patSecret === 'string' ? credentialOperationFingerprint(body.patSecret) : null,
  });
}

function connectionMatchesCreateAttempt(
  connection: StoredConnection,
  body: CredentialInput,
  coordinates: { serverUrl: string; siteContentUrl: string; patName: string },
): boolean {
  return connection.serverUrl === coordinates.serverUrl
    && connection.siteContentUrl === coordinates.siteContentUrl
    && connection.patName === coordinates.patName
    && connection.storageKind === body.storageKind
    && (body.storageKind !== 'os' || connection.credentialRef === body.credentialRef?.trim());
}

function publicConnection(id: string): ConnectionProfile | null {
  const connection = listConnections().find((candidate) => candidate.id === id);
  if (!connection) return null;
  const { isActive: _isActive, ...profile } = connection;
  return profile;
}

async function resumeCommittedCredentialMutation(
  app: FastifyInstance,
  connection: ConnectionProfile,
  body: CredentialInput,
  coordinates: { serverUrl: string; siteContentUrl: string; patName: string },
  broker: CredentialBrokerClient,
  discoverVersion: typeof discoverRestApiVersion,
  signIn: typeof patSignin,
  fetchImpl: typeof fetch = fetch,
): Promise<CredentialMutationResponse> {
  const generation = getSessionGeneration();
  try {
    const credential = await parseCredentialInput(app, body, broker);
    const session = await createTableauSession(coordinates, credential.patSecret, discoverVersion, signIn, fetchImpl);
    return await withCredentialMutationLock(async () => {
      await verifyCredentialForCommit(credential, broker);
      assertSessionGeneration(generation);
      const current = getStoredConnection(connection.id);
      if (!current || current.storageKind !== connection.storageKind || current.credentialRef !== connection.credentialRef || current.patName !== connection.patName) throw new Error('Connection changed during activation.');
      if (!setActiveConnection(connection.id)) return { ok: true as const, connection, session: null, activationError: activationUnavailable() };
      setSession(session, { connectionId: connection.id, patSecret: credential.patSecret });
      return { ok: true as const, connection, session: publicSession(session) };
    });
  } catch {
    return { ok: true, connection, session: null, activationError: activationUnavailable() };
  }
}

function activationUnavailable(): {
  code: 'activation_unavailable';
  message: string;
} {
  return {
    code: 'activation_unavailable',
    message: 'The connection was saved, but Tableau activation could not be confirmed. Use the saved connection to retry.',
  };
}

async function parseCredentialInput(
  app: FastifyInstance,
  input: CredentialInput,
  broker: CredentialBrokerClient,
): Promise<
  | { storageKind: 'os'; credentialRef: string; patSecret: string }
  | { storageKind: 'encrypted'; patSecret: string }
> {
  if (input.storageKind === 'os') {
    if (input.patSecret !== undefined) {
      throw app.httpErrors.badRequest('OS-managed connection requests must not contain a PAT secret.');
    }
    const credentialRef = input.credentialRef?.trim();
    if (!credentialRef) throw app.httpErrors.badRequest('credentialRef is required for OS credential storage.');
    try {
      return { storageKind: 'os', credentialRef, patSecret: await broker.resolve(credentialRef) };
    } catch (error) {
      throwCredentialAccessError(app, error);
    }
  }

  if (input.storageKind === 'encrypted') {
    if (input.explicitFallback !== true) {
      throw app.httpErrors.badRequest('Encrypted credential storage requires explicitFallback=true.');
    }
    const patSecret = input.patSecret?.trim();
    if (!patSecret) throw app.httpErrors.badRequest('patSecret is required for encrypted fallback storage.');
    if (input.credentialRef !== undefined) {
      throw app.httpErrors.badRequest('Encrypted fallback requests must not contain credentialRef.');
    }
    return { storageKind: 'encrypted', patSecret };
  }

  throw app.httpErrors.badRequest('storageKind must be os or encrypted.');
}

function parseCoordinates(
  app: FastifyInstance,
  body: ConnectInput,
): { serverUrl: string; siteContentUrl: string; patName: string } {
  if (!body.serverUrl || !body.patName) {
    throw app.httpErrors.badRequest('serverUrl and patName are required.');
  }
  let serverUrl: string;
  try {
    serverUrl = normalizeServerUrl(body.serverUrl);
  } catch (error) {
    throw app.httpErrors.badRequest(`Invalid server URL: ${(error as Error).message}`);
  }
  return {
    serverUrl,
    siteContentUrl: (body.siteContentUrl ?? '').trim(),
    patName: body.patName.trim(),
  };
}

async function activateStoredConnection(
  stored: StoredConnection,
  broker: CredentialBrokerClient,
  discoverVersion: typeof discoverRestApiVersion,
  signIn: typeof patSignin,
  fetchImpl: typeof fetch = fetch,
): Promise<TableauSession> {
  const generation = getSessionGeneration();
  const patSecret = await resolveConnectionSecret(stored, broker);
  const session = await createTableauSession(stored, patSecret, discoverVersion, signIn, fetchImpl);
  return withCredentialMutationLock(async () => {
    if (stored.storageKind === 'os' && (!stored.credentialRef || await broker.resolve(stored.credentialRef) !== patSecret)) throw new Error('Saved OS credential changed during activation.');
    assertSessionGeneration(generation);
    const current = getStoredConnection(stored.id);
    if (!current || current.storageKind !== stored.storageKind || current.credentialRef !== stored.credentialRef || current.patName !== stored.patName || current.patSecretEnc !== stored.patSecretEnc) throw new Error('Saved Tableau connection changed during activation.');
    if (!setActiveConnection(stored.id)) throw new Error('Saved Tableau connection disappeared during activation.');
    setSession(session, { connectionId: stored.id, patSecret });
    return session;
  });
}

function assertSessionGeneration(generation: number): void {
  if (generation !== getSessionGeneration()) {
    throw new TableauError('The Tableau connection changed during sign-in. Retry the connection.', 401, '', 'auth');
  }
}

async function createTableauSession(
  input: { serverUrl: string; siteContentUrl: string; patName: string },
  patSecret: string,
  discoverVersion: typeof discoverRestApiVersion,
  signIn: typeof patSignin,
  fetchImpl: typeof fetch = fetch,
): Promise<TableauSession> {
  const apiVersion = await discoverVersion(input.serverUrl);
  const signin = await signIn({ ...input, patSecret, apiVersion });
  const session: TableauSession = {
    serverUrl: input.serverUrl,
    siteContentUrl: input.siteContentUrl,
    siteId: signin.siteId,
    userId: signin.userId,
    token: signin.token,
    apiVersion,
  };
  // Sign-in does not return a display name, so resolve it here (best-effort).
  // This is the single funnel for connect/activate/replace/restore, so the
  // picker's "(you)" label reaches the real name on every path.
  await ensureCurrentUserName(session, fetchImpl);
  return session;
}

function throwCredentialAccessError(app: FastifyInstance, error: unknown): never {
  if (error instanceof CredentialBrokerError) {
    if (error.code === 'not_found') {
      throw app.httpErrors.conflict('The saved OS credential was not found. Replace or remove this connection.');
    }
    if (error.code === 'invalid_response') {
      throw app.httpErrors.failedDependency('The OS credential broker returned an invalid response.');
    }
    throw app.httpErrors.failedDependency(
      error.code === 'unauthorized'
        ? 'The OS credential broker rejected the server token.'
        : 'The OS credential broker is unavailable.',
    );
  }
  if (error instanceof StoredCredentialError) {
    throw app.httpErrors.conflict(`${error.message} Replace or remove this connection.`);
  }
  throw error;
}

function publicCredentialError(error: unknown): { code: string; message: string } {
  if (error instanceof CredentialBrokerError) {
    const code = error.code === 'not_found'
      ? 'credential_not_found'
      : error.code === 'unauthorized'
        ? 'credential_broker_unauthorized'
        : error.code === 'invalid_response'
          ? 'credential_broker_invalid_response'
          : 'credential_broker_unavailable';
    return { code, message: error.message };
  }
  if (error instanceof StoredCredentialError) {
    return { code: error.code, message: error.message };
  }
  return { code: 'tableau_signin_failed', message: 'Tableau sign-in failed for the saved connection.' };
}

function connectionLabel(serverUrl: string, siteContentUrl: string): string {
  return `${serverUrl}${siteContentUrl ? ` / ${siteContentUrl}` : ''}`;
}

function publicSession(session: TableauSession) {
  const context = getSessionContext(session);
  if (!context) throw new Error('The Tableau session has no owning connection.');
  return {
    connectionId: context.connectionId,
    sessionGeneration: context.generation,
    serverUrl: session.serverUrl,
    siteContentUrl: session.siteContentUrl,
    siteId: session.siteId,
    userId: session.userId,
    ...(session.siteRole ? { siteRole: session.siteRole } : {}),
    groupCreation: getGroupCreationAccess(session),
    ...(session.userName ? { userName: session.userName } : {}),
  };
}

/** Extract the current user's display name from an own-user profile payload onto the session. */
function captureCurrentUserName(session: TableauSession, payload: unknown): void {
  if (!captureTableauUserAccess(session, payload)) return;
  const user = payload && typeof payload === 'object' ? (payload as { user?: unknown }).user : undefined;
  if (!user || typeof user !== 'object') return;
  const { fullName, name } = user as { fullName?: unknown; name?: unknown };
  const resolved = typeof fullName === 'string' && fullName.trim()
    ? fullName.trim()
    : typeof name === 'string' && name.trim()
      ? name.trim()
      : undefined;
  if (resolved) session.userName = resolved;
}

/** Best-effort fetch of the current user's display name (used on connection restore). */
async function ensureCurrentUserName(
  session: TableauSession,
  fetchImpl: typeof fetch,
): Promise<void> {
  const check = beginTableauUserAccessCheck(session);
  let response: Response | undefined;
  try {
    response = await observedTableauFetch(
      `${session.serverUrl}${apiPath(session, `/sites/${encodeURIComponent(session.siteId)}/users/${encodeURIComponent(session.userId)}`)}`,
      {
        headers: { 'X-Tableau-Auth': session.token, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      }, createTableauCallTrace(), fetchImpl,
    );
    if (!response.ok) {
      if (isTableauUserAccessCheckCurrent(session, check)) markTableauUserAccessUnavailable(session, response.status === 403 || response.status === 404);
      return;
    }
    const payload = await readBoundedBody(response, DEFAULT_MAX_RESPONSE_BYTES, 10_000).then(text => JSON.parse(text)).catch(() => null);
    if (isTableauUserAccessCheckCurrent(session, check)) captureCurrentUserName(session, payload);
  } catch {
    if (isTableauUserAccessCheckCurrent(session, check)) markTableauUserAccessUnavailable(session);
    // display name is best-effort; the picker falls back to a generic "(you)" label
  } finally { finishObservedTableauResponse(response); }
}
