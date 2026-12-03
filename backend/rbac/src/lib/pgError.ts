// Maps the Postgres errors a client can legitimately trigger to a proper
// 4xx, instead of letting them fall into the error handler's generic 500
// (which reads as an rbac bug and gives the user nothing actionable).
// drizzle-orm wraps the pg driver's error in DrizzleQueryError, with the
// original (carrying the SQLSTATE `code` and `constraint`) on `.cause`.

interface PgLikeError {
  code?: string;
  constraint?: string;
}

function findPgError(err: unknown): PgLikeError | null {
  for (let e: unknown = err, depth = 0; e && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as PgLikeError).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return e as PgLikeError;
  }
  return null;
}

export function pgErrorToHttp(err: unknown): { status: number; code: string; message: string } | null {
  const pg = findPgError(err);
  if (!pg) return null;
  switch (pg.code) {
    case '23505': // unique_violation
      return {
        status: 409,
        code: 'CONFLICT',
        message:
          pg.constraint === 'users_email_lower_idx'
            ? 'A user with this email already exists.'
            : 'This conflicts with an existing record.',
      };
    case '23503': // foreign_key_violation — e.g. assigning a connection deleted meanwhile
      return { status: 400, code: 'VALIDATION_ERROR', message: 'A referenced record no longer exists. Refresh and try again.' };
    case '22P02': // invalid_text_representation — a non-UUID :id in the URL
      return { status: 404, code: 'NOT_FOUND', message: 'Not found.' };
    default:
      return null;
  }
}
