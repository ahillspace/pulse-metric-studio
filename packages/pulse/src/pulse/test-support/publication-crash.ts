// Subprocess used by the restart regression. Exit inside the provider boundary
// so neither a job finalizer nor a clean SQLite shutdown can run.
import fs from 'node:fs';
import Fastify from 'fastify';
import { config, setSession, type TableauSession } from '@pulse-metric-studio/core';
import type { DatasourceCatalog, PulseDraftRecord } from '@pulse-metric-studio/shared';
import { registerPulseRoutes } from '../routes.js';

const { dbPath, session, draft, catalog, phase, commandId } = JSON.parse(fs.readFileSync(0, 'utf8')) as {
  dbPath: string; session: TableauSession; draft: PulseDraftRecord; catalog: DatasourceCatalog;
  phase: 'preparing' | 'admitted'; commandId: string;
};
config.dbPath = dbPath;
setSession(session, { connectionId: draft.context.connectionId, patSecret: '' });
let publishing = false;
let writes = 0;
globalThis.fetch = async () => {
  if (++writes === 2) process.exit(73);
  return Response.json({ definition: { metadata: { id: 'confirmed-first-definition' } } });
};
const server = Fastify();
registerPulseRoutes(server, { catalog: async () => {
  if (publishing && phase === 'preparing') process.exit(73);
  return catalog;
}, publish: { resolve: async () => 'confirmed-first-metric' } });
const path = `/api/pulse/drafts/${draft.id}`;
const preview = await server.inject({ method: 'POST', url: `${path}/publish-preview`, payload: { expectedRevision: draft.revision } });
if (preview.statusCode !== 200) throw Error(preview.body);
publishing = true;
const response = await server.inject({ method: 'POST', url: `${path}/publish`, payload: {
  commandId, expectedRevision: draft.revision, previewFingerprint: preview.json().previewFingerprint,
} });
throw Error(`Expected an interrupted request, got ${response.statusCode}: ${response.body}`);
