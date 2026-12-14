import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { Context, MiddlewareHandler } from 'hono';

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    c.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
  };
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function serveIndex(c: Context, root: string): Promise<Response> {
  const indexPath = resolve(root, 'index.html');
  if (!(await isFile(indexPath))) {
    return c.text('The app is not built. Run npm run build first.', 503);
  }
  const html = await readFile(indexPath);
  return c.body(html, 200, { 'Content-Type': MIME_TYPES['.html'] ?? 'text/html', 'Cache-Control': 'no-cache' });
}

/**
 * Serves files from the built dist/ folder. Any other non-API path gets index.html (SPA fallback).
 * Paths that resolve outside dist/ are never read.
 */
export function staticHandler(distDir: string): (c: Context) => Promise<Response> {
  const root = resolve(distDir);

  return async (c) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return c.text('Bad request.', 400);
    }

    if (pathname !== '/' && !pathname.includes('\0')) {
      const candidate = resolve(root, `.${pathname}`);
      if (candidate.startsWith(root + sep) && (await isFile(candidate))) {
        const data = await readFile(candidate);
        const type = MIME_TYPES[extname(candidate).toLowerCase()] ?? 'application/octet-stream';
        return c.body(data, 200, { 'Content-Type': type });
      }
    }

    return serveIndex(c, root);
  };
}
