import { normalizeBaseUrl } from '@overlord/contract';

import { readStoredAuthCredentials } from './auth-credentials.js';
import { loadConfig, resolveBackendUrl } from './config.js';
import { clientDeviceIdentity } from './device-identity.js';
import { CliError, isExecutionRequestAlreadyLinkedPayload } from './errors.js';

export type BackendClient = {
  baseUrl: string;
  health: () => Promise<{ ok: boolean; [key: string]: unknown }>;
  get: <T>(path: string) => Promise<T>;
  getBytes: (path: string) => Promise<Buffer>;
  post: <T>({ path, body }: { path: string; body?: unknown }) => Promise<T>;
  patch: <T>({ path, body }: { path: string; body?: unknown }) => Promise<T>;
  delete: <T>(path: string) => Promise<T>;
  /**
   * Upload raw bytes (e.g. an image file), mirroring the web client's
   * `api.uploadImage`: the body rides as-is (no JSON encoding) and the
   * filename travels in a header since the server parses it without
   * multipart support.
   */
  postRaw: <T>({
    path,
    body,
    contentType,
    filename
  }: {
    path: string;
    body: Buffer;
    contentType?: string;
    filename: string;
  }) => Promise<T>;
};

function resolveAuthHeaders({ baseUrl }: { baseUrl: string }): {
  headers: Record<string, string>;
  fromStored: boolean;
  storedCredentialBackendUrl: string | null;
} {
  const fromEnv =
    process.env.OVERLORD_USER_TOKEN?.trim() ||
    process.env.OVLD_USER_TOKEN?.trim() ||
    process.env.USER_TOKEN?.trim();
  if (fromEnv) {
    return {
      headers: { Authorization: `Bearer ${fromEnv}` },
      fromStored: false,
      storedCredentialBackendUrl: null
    };
  }

  const stored = readStoredAuthCredentials();
  if (!stored) return { headers: {}, fromStored: false, storedCredentialBackendUrl: null };
  if (normalizeBaseUrl(stored.backendUrl) !== normalizeBaseUrl(baseUrl)) {
    return { headers: {}, fromStored: false, storedCredentialBackendUrl: stored.backendUrl };
  }

  return {
    headers: { Authorization: `Bearer ${stored.token}` },
    fromStored: true,
    storedCredentialBackendUrl: null
  };
}

async function readResponseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function errorMessageFromJson(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const error =
    typeof record.error === 'string'
      ? record.error
      : typeof record.message === 'string'
        ? record.message
        : null;
  if (!error) return null;

  const parts = [error];
  const detail = typeof record.detail === 'string' ? record.detail.trim() : '';
  if (detail && detail !== error) parts.push(detail);
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (code) parts.push(`(${code})`);
  return parts.join(' — ');
}

export function createBackendClient(): BackendClient {
  const baseUrl = normalizeBaseUrl(resolveBackendUrl(loadConfig()));
  const clientDevice = clientDeviceIdentity();

  async function request<T>({
    method,
    path,
    body,
    extraHeaders,
    rawBody,
    responseType = 'json'
  }: {
    method: string;
    path: string;
    body?: unknown;
    extraHeaders?: Record<string, string>;
    rawBody?: Buffer;
    responseType?: 'json' | 'bytes';
  }): Promise<T> {
    const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const auth = resolveAuthHeaders({ baseUrl });
    if (auth.storedCredentialBackendUrl) {
      throw new CliError({
        message:
          `Saved credentials are for ${normalizeBaseUrl(auth.storedCredentialBackendUrl)}, but this CLI is configured for ${baseUrl}.\n` +
          'The backend URL may have changed. Run `ovld auth login` to sign in to the current backend.'
      });
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Accept: responseType === 'bytes' ? 'application/octet-stream' : 'application/json',
          ...(rawBody === undefined && body !== undefined
            ? { 'Content-Type': 'application/json' }
            : {}),
          'x-overlord-device-fingerprint': clientDevice.deviceFingerprint,
          'x-overlord-device-label': clientDevice.deviceLabel,
          'x-overlord-device-platform': clientDevice.devicePlatform,
          ...auth.headers,
          ...extraHeaders
        },
        body:
          rawBody !== undefined
            ? Uint8Array.from(rawBody)
            : body === undefined
              ? undefined
              : JSON.stringify(body)
      });
    } catch (error) {
      throw new CliError({
        message:
          `Could not reach Overlord backend at ${baseUrl}.\n` +
          'Start the Desktop/local backend or run `ovld config set cloud <url>`.\n' +
          (error instanceof Error ? error.message : String(error))
      });
    }

    const payload =
      response.ok && responseType === 'bytes'
        ? Buffer.from(await response.arrayBuffer())
        : await readResponseJson(response);
    if (!response.ok) {
      const invalidProtocolSession =
        path.startsWith('/api/protocol/') &&
        payload !== null &&
        typeof payload === 'object' &&
        'code' in payload &&
        payload.code === 'invalid_session';
      if (
        response.status === 401 &&
        auth.headers.Authorization &&
        !invalidProtocolSession &&
        !isExecutionRequestAlreadyLinkedPayload(payload)
      ) {
        // Do NOT delete stored credentials here. A 401 can be transient (backend
        // restart, momentary session-lookup failure, an edge revocation) and
        // wiping auth.json on the first one forced a full re-login even when the
        // credential was still recoverable. Leave the file in place and prompt the
        // user to re-authenticate; `ovld auth login` overwrites it when they do.
        const detail =
          errorMessageFromJson(payload) ??
          `Backend request failed: ${method} ${path} (${response.status})`;
        throw new CliError({
          status: response.status,
          message:
            `${detail}\n` +
            (auth.fromStored
              ? 'Your saved credentials were rejected. Run `ovld auth login` to sign in again.'
              : 'Run `ovld auth login` or refresh your USER_TOKEN environment variable.')
        });
      }

      throw new CliError({
        message:
          errorMessageFromJson(payload) ??
          `Backend request failed: ${method} ${path} (${response.status})`,
        payload,
        status: response.status
      });
    }
    return payload as T;
  }

  return {
    baseUrl,
    health: () => request({ method: 'GET', path: '/api/health' }),
    get: path => request({ method: 'GET', path }),
    getBytes: path => request<Buffer>({ method: 'GET', path, responseType: 'bytes' }),
    post: ({ path, body }) => request({ method: 'POST', path, body }),
    patch: ({ path, body }) => request({ method: 'PATCH', path, body }),
    delete: path => request({ method: 'DELETE', path }),
    postRaw: ({ path, body, contentType, filename }) =>
      request({
        method: 'POST',
        path,
        rawBody: body,
        extraHeaders: {
          'Content-Type': contentType || 'application/octet-stream',
          'X-Upload-Filename': encodeURIComponent(filename)
        }
      })
  };
}
