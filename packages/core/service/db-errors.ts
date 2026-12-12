/** Recognizes database errors the same way on SQLite and PostgreSQL. */

/** True for a unique-constraint violation on either adapter. */
export function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === '23505') return true;
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return true;
  const cause = (error as { cause?: unknown }).cause;
  return cause !== undefined && cause !== error ? isUniqueViolation(cause) : false;
}
