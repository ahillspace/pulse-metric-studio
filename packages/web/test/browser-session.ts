import { before } from 'node:test';
import { desktopFetch } from '../src/desktop-transport';

export function useTestBrowserSession() {
  before(async () => {
    const original = globalThis.fetch;
    try {
      globalThis.fetch = async () => Response.json({ token: 'f'.repeat(64) });
      await desktopFetch('/api/fixture');
    } finally {
      globalThis.fetch = original;
    }
  });
}
