/**
 * @fileoverview Fetch client with offline detection, timeouts, and typed API helpers.
 */

import { $, state, setConnectionState } from './state.js';

/**
 * Sends an HTTP request to `/api/<path>` with timeout and network-error handling.
 * @param {string} path - Relative endpoint under `/api/`.
 * @param {string} [method='GET'] - HTTP method.
 * @param {unknown} [body] - Optional JSON payload.
 * @param {AbortSignal} [signal] - Optional abort signal.
 * @param {Record<string, string>} [extraHeaders={}] - Additional request headers.
 * @returns {Promise<any>} Parsed JSON response body.
 */
export async function api(path, method = 'GET', body, signal, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const reqSignal =
    signal ||
    (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined);

  let res;
  try {
    res = await fetch('/api/' + path, {
      method,
      signal: reqSignal,
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
  } catch (err) {
    if (err?.name === 'AbortError' && signal?.aborted) throw err;
    const isOff = typeof navigator !== 'undefined' && navigator.onLine === false;
    const netErr = new Error(
      isOff
        ? 'You are offline — check mobile data or Wi-Fi.'
        : 'Connection timed out or server unreachable.'
    );
    netErr.isNetwork = true;
    setConnectionState(isOff ? 'offline' : 'error');
    throw netErr;
  }

  let data = {};
  try {
    data = await res.json();
  } catch {
    // Non-JSON or empty response body falls back to empty object
    data = {};
  }

  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status}).`);
    err.status = res.status;
    if (data.retryAfterSeconds) err.retryAfterSeconds = data.retryAfterSeconds;
    throw err;
  }

  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    if (!state.online || state.usingCache || !$('netBanner')?.hidden) {
      setConnectionState('online');
    }
  }
  return data;
}
