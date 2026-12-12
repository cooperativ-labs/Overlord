/**
 * Display text for a caught value. An `Error` (including `ApiRequestError`, whose message already
 * folds in the server's `error`/`detail`) yields its non-empty message; anything else yields
 * `fallback`. Without a fallback, a non-Error is stringified.
 */
export function errorMessage(error: unknown, fallback?: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (fallback !== undefined) return fallback;
  return error instanceof Error ? error.message : String(error);
}
