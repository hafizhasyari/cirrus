import type { FastifyReply } from 'fastify';
import { env } from '../env.js';

// The OIDC callback and /dev-login are both reached via a top-level browser
// navigation (redirect from Microsoft, or window.location in dev), never a
// fetch/XHR — so a raw JSON error body just renders as text in the user's
// tab. Redirect back to the login screen instead, carrying the failure
// reason as a query param the frontend can turn into a friendly toast.
//
// `ref` is a short prefix of this request's id (nginx's 32-hex $request_id
// in a real deployment), shown in the toast so a user's screenshot can be
// matched to the auth log line — `grep <ref>` finds it, since the full id is
// logged on every line as `reqId`.
export function redirectWithError(reply: FastifyReply, code: string) {
  const url = new URL(env.postLoginRedirect);
  url.searchParams.set('authError', code);
  url.searchParams.set('ref', shortRef(reply.request.id));
  return reply.redirect(url.toString());
}

export function shortRef(requestId: string): string {
  return requestId.slice(0, 8);
}
