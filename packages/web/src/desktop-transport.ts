import { invoke, isTauri } from '@tauri-apps/api/core';
import { BROWSER_AUTH_CHALLENGE, BROWSER_BOOTSTRAP_HEADER, BROWSER_BOOTSTRAP_PATH } from '@pulse-metric-studio/shared';

interface NativeResponse { status: number; body: string; contentType: string }

export function createBrowserTransport(fetchImpl: typeof fetch) {
  let capability: Promise<string> | undefined;
  async function bootstrap(): Promise<string> {
    const response = await fetchImpl(BROWSER_BOOTSTRAP_PATH, {
      method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: { [BROWSER_BOOTSTRAP_HEADER]: '1' },
    });
    const data: unknown = response.ok ? await response.json().catch(() => null) : null;
    if (data && typeof data === 'object' && 'token' in data && typeof data.token === 'string' && /^[a-f0-9]{64}$/.test(data.token)) return data.token;
    throw new Error('Local application authentication failed. Open Pulse at its local address and reload the page.');
  }

  return async (path: string, init: RequestInit = {}): Promise<Response> => {
    if (!path.startsWith('/api/') || !new URL(path, 'http://localhost').pathname.startsWith('/api/')) {
      throw new TypeError('Pulse requests require a local application API path.');
    }
    if (init.body != null && typeof init.body !== 'string') throw new TypeError('Pulse requests require a JSON string body.');
    for (let attempt = 0; ; attempt++) {
      init.signal?.throwIfAborted();
      const current = capability ??= bootstrap().catch(error => { capability = undefined; throw error; });
      const token = await waitForCapability(current, init.signal);
      init.signal?.throwIfAborted();
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${token}`);
      const response = await fetchImpl(path, { ...init, headers, mode: 'same-origin', redirect: 'error' });
      // Only this pre-handler challenge proves this delivery did not execute.
      if (response.status !== 403 || response.headers.get('WWW-Authenticate') !== BROWSER_AUTH_CHALLENGE) return response;
      if (current === capability) capability = undefined;
      if (attempt === 1) return response;
    }
  };
}

function waitForCapability(pending: Promise<string>, signal?: AbortSignal | null): Promise<string> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

const browserFetch = createBrowserTransport((input, init) => fetch(input, init));

/** The desktop app uses native IPC. Browser development uses HTTP. */
export async function desktopFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (!isTauri()) return browserFetch(input, init);
  if (init.signal?.aborted) throw new DOMException('Request cancelled.', 'AbortError');
  if (init.body != null && typeof init.body !== 'string') throw new TypeError('Desktop requests require a JSON string body.');
  try {
    const response = await invoke<NativeResponse>('pulse_api_request', {
      request: { method: (init.method ?? 'GET').toUpperCase(), path: input, body: init.body ?? null },
    });
    if (init.signal?.aborted) throw new DOMException('Request cancelled.', 'AbortError');
    return new Response(response.status === 204 ? null : response.body, {
      status: response.status,
      headers: { 'Content-Type': response.contentType },
    });
  } catch (error) {
    if (error instanceof DOMException) throw error;
    throw new Error(typeof error === 'string' ? error : 'The desktop service is unavailable. Restart Pulse Metric Studio and inspect Activity before repeating a change.');
  }
}
