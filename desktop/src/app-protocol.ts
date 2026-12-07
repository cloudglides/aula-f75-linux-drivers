// app:// request handler serving the static export. No Electron imports, so
// it is unit-testable; main.ts registers it with protocol.handle(). fs reads
// work transparently inside app.asar in Electron's main process.

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { inlineScriptHashes, productionCsp } from './csp';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  // RSC payloads; Next's client accepts text/plain for `output: 'export'`.
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
};

export const contentTypeFor = (file: string) =>
  MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

/**
 * Map a URL pathname to a file under `root`, or null if it would escape it.
 * Does not touch the filesystem.
 */
export function resolveUnderRoot(root: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rel = path.posix.normalize(`/${decoded}`).replace(/^\/+/, '');
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, rel);
  if (abs !== absRoot && !abs.startsWith(absRoot + path.sep)) return null;
  return abs;
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

/** Static-host lookup order: exact file, `<path>.html`, `<path>/index.html`. */
async function findFile(abs: string, pathname: string): Promise<string | null> {
  const candidates = pathname.endsWith('/')
    ? [path.join(abs, 'index.html')]
    : [abs, `${abs}.html`, path.join(abs, 'index.html')];
  for (const c of candidates) if (await isFile(c)) return c;
  return null;
}

export interface AppHandlerOptions {
  /** Directory holding the prepared static export (desktop/renderer). */
  root: string;
  /** Only requests for this host are served (app://<host>/...). */
  host: string;
}

const BASE_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cache-Control': 'no-cache',
};

export function createAppRequestHandler(opts: AppHandlerOptions): (req: Request) => Promise<Response> {
  const cspCache = new Map<string, string>();
  const fallbackCsp = productionCsp();

  const respond = async (file: string, status: number, head: boolean): Promise<Response> => {
    const body = await readFile(file);
    const type = contentTypeFor(file);
    let csp = fallbackCsp;
    if (type.startsWith('text/html')) {
      csp = cspCache.get(file) ?? productionCsp(inlineScriptHashes(body.toString('utf8')));
      cspCache.set(file, csp);
    }
    return new Response(head ? null : new Uint8Array(body), {
      status,
      headers: { ...BASE_HEADERS, 'Content-Type': type, 'Content-Security-Policy': csp },
    });
  };

  const plain = (status: number, text: string) =>
    new Response(text, {
      status,
      headers: { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Security-Policy': fallbackCsp },
    });

  return async (req) => {
    const head = req.method === 'HEAD';
    if (req.method !== 'GET' && !head) return plain(405, 'Method Not Allowed');

    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return plain(400, 'Bad Request');
    }
    if (url.host !== opts.host) return plain(404, 'Not Found');

    const abs = resolveUnderRoot(opts.root, url.pathname);
    if (!abs) return plain(400, 'Bad Request');

    const file = await findFile(abs, url.pathname);
    if (file) return respond(file, 200, head);

    const notFound = path.join(opts.root, '404.html');
    if (await isFile(notFound)) return respond(notFound, 404, head);
    return plain(404, 'Not Found');
  };
}
