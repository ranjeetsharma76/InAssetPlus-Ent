/**
 * Audit A-14: typed request properties set by the authentication middleware, so handlers can use
 * `req.user` instead of `(req as any).user`. Existing `(req as any)` reads keep working; new and
 * edited code should use these typed properties.
 */
import type { AuthenticatedUser } from '../authHelpers.ts';

declare global {
  namespace Express {
    interface Request {
      /** Set by apiAuthGuard for authenticated requests. */
      user?: AuthenticatedUser | null;
      /** Session row id of the caller's current session. */
      currentSessionId?: number;
      /** Correlation id, also returned in the X-Request-Id header. */
      requestId?: string;
    }
  }
}

export {};
