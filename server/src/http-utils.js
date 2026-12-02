import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers; // napr. Retry-After pri 503
  }
}

export function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...extraHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body), // dĺžka v BAJTOCH, nie v znakoch (diakritika!)
  });
  res.end(body);
}

/**
 * Minimalistický router – to isté, čo za teba robí Express, len v ~25 riadkoch.
 * '/api/jobs/:id' → regex s pomenovanou skupinou (?<id>[^/]+)
 */
export function createRouter() {
  const routes = [];
  const add = (method) => (pattern, handler) => {
    const regex = new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`);
    routes.push({ method, regex, handler });
  };

  return {
    get: add('GET'),
    post: add('POST'),
    /** Vráti true, ak niektorá routa požiadavku vybavila. */
    async handle(req, res) {
      const url = new URL(req.url, 'http://localhost');
      for (const route of routes) {
        if (route.method !== req.method) continue;
        const match = url.pathname.match(route.regex);
        if (match) {
          await route.handler(req, res, { params: match.groups ?? {}, query: url.searchParams });
          return true;
        }
      }
      return false;
    },
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

/** Servíruje súbory zo zbuildovaného Reactu (client/dist). */
export async function serveStatic(req, res, root) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    throw new HttpError(400, 'Neplatná adresa');
  }
  if (pathname.endsWith('/')) pathname += 'index.html';

  const filePath = path.join(root, pathname);
  // 🔒 Ochrana pred "path traversal": /../../etc/passwd nesmie vyjsť mimo priečinka root.
  if (!filePath.startsWith(root + path.sep)) return false;

  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] ?? 'application/octet-stream',
      'Content-Length': info.size,
    });
    // Súbor sa neprečíta celý do pamäte – posiela sa po kúskoch (stream).
    await pipeline(createReadStream(filePath), res);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}
