import type { MiddlewareHandler } from 'hono';

/**
 * Login guard (plan section 14). Phase a has no login, so with AUTH_REQUIRED=true
 * every API call except /api/health is refused. The server also refuses to start in that case.
 */
export function authGuard(authRequired: boolean): MiddlewareHandler {
  return async (c, next) => {
    if (!authRequired || c.req.path === '/api/health') {
      return next();
    }
    return c.json({ error: { code: 'auth_required', message: 'Sign-in is required, and it is not built yet.' } }, 401);
  };
}
