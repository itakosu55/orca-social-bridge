import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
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
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function resolveDefaultWebConsoleDistDir(): string {
  const envDir = process.env.WEB_CONSOLE_DIST_DIR?.trim();
  if (envDir) {
    return resolve(envDir);
  }
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(thisDir, '../../../../apps/web-console/dist'),
    resolve(thisDir, '../../../apps/web-console/dist'),
    resolve(process.cwd(), 'apps/web-console/dist'),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return candidates[0]!;
}

function isApiOrMcpPath(pathname: string): boolean {
  return (
    pathname === '/mcp' ||
    pathname.startsWith('/mcp/') ||
    pathname === '/v1' ||
    pathname.startsWith('/v1/') ||
    pathname === '/v2' ||
    pathname.startsWith('/v2/')
  );
}

function isWithinDirectory(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\');
}

export interface StaticSpaHandlerOptions {
  distDir?: string;
}

/**
 * Serves the built `apps/web-console/dist` SPA on the loopback daemon port
 * with path-traversal guards, strict CSP/nosniff headers, and HTML5 SPA fallback.
 */
export class StaticSpaHandler {
  private readonly distDir: string;

  constructor(options: StaticSpaHandlerOptions = {}) {
    this.distDir = resolve(options.distDir ?? resolveDefaultWebConsoleDistDir());
  }

  getDistDir(): string {
    return this.distDir;
  }

  hasBuiltIndex(): boolean {
    return existsSync(join(this.distDir, 'index.html'));
  }

  handleRequest(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return false;
    }

    const pathname = url.pathname;
    if (isApiOrMcpPath(pathname)) {
      return false;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({ ok: false, error: 'invalid_path_encoding' }));
      return true;
    }

    const relPath = decodedPath.replace(/^\/+/, '');
    const candidatePath = resolve(this.distDir, relPath || 'index.html');

    if (!isWithinDirectory(this.distDir, candidatePath)) {
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({ ok: false, error: 'forbidden_path' }));
      return true;
    }

    if (existsSync(candidatePath)) {
      const st = statSync(candidatePath);
      if (st.isFile()) {
        const isAsset = relPath.startsWith('assets/');
        this.sendFile(res, candidatePath, method === 'HEAD', isAsset);
        return true;
      }
    }

    // Never fall back to index.html for missing hashed assets or explicit file extensions
    if (relPath.startsWith('assets/') || extname(relPath).length > 0) {
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({ ok: false, error: 'asset_not_found' }));
      return true;
    }

    const indexPath = join(this.distDir, 'index.html');
    if (existsSync(indexPath)) {
      this.sendFile(res, indexPath, method === 'HEAD', false);
      return true;
    }

    // Fallback informational page when web-console has not been built yet
    res.writeHead(404, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(
      JSON.stringify({
        ok: false,
        error: 'web_console_not_built',
        message: 'Run `pnpm build` to build apps/web-console/dist before accessing the Management Console.',
      }),
    );
    return true;
  }

  private sendFile(
    res: ServerResponse,
    filePath: string,
    headOnly: boolean,
    isImmutableAsset: boolean,
  ): void {
    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const body = readFileSync(filePath);
    const headers: Record<string, string | number> = {
      'content-type': contentType,
      'content-length': body.byteLength,
      'cache-control': isImmutableAsset ? 'public, max-age=31536000, immutable' : 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
    };
    if (ext === '.html') {
      headers['content-security-policy'] = CSP_POLICY;
    }
    res.writeHead(200, headers);
    if (headOnly) {
      res.end();
    } else {
      res.end(body);
    }
  }
}
