// Shared reading of backend JSON responses and their error messages (used by the backend client and auth login).

export async function readResponseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function errorMessageFromJson(value: unknown): string | null {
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
