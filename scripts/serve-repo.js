import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME_TYPES = {
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const ALLOWED_STATIC_PREFIXES = ['.js/src/plugins/', 'public/static/'];

function rewriteAssetUrl(rawUrl, origin) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  const marker = rawUrl.match(/(\/\.js\/src\/plugins\/|\/public\/static\/)/);
  if (!marker || marker.index === undefined) return rawUrl;
  return origin + rawUrl.slice(marker.index);
}

function resolveSafeStaticPath(rootDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const relative = decoded.replace(/^\/+/, '');
  const allowed = ALLOWED_STATIC_PREFIXES.some(prefix =>
    relative.startsWith(prefix),
  );
  if (!allowed) return null;

  const resolvedRoot = path.resolve(rootDir);
  const fullPath = path.resolve(resolvedRoot, relative);
  if (
    fullPath !== resolvedRoot &&
    !fullPath.startsWith(resolvedRoot + path.sep)
  ) {
    return null;
  }
  return fullPath;
}

export function createRepoServer({ rootDir = process.cwd() } = {}) {
  const resolvedRoot = path.resolve(rootDir);

  return http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const host = req.headers.host || 'localhost:3000';
    const origin = `http://${host}`;
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', origin).pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (
      pathname === '/.dist/plugins.json' ||
      pathname === '/.dist/plugins.min.json' ||
      pathname === '/plugins.json' ||
      pathname === '/plugins.min.json'
    ) {
      const isMin = pathname.endsWith('.min.json');
      const manifestPath = path.join(
        resolvedRoot,
        '.dist',
        isMin ? 'plugins.min.json' : 'plugins.json',
      );
      if (!fs.existsSync(manifestPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Manifest not found. Run npm run build:full first.');
        return;
      }
      const entries = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const rewritten = entries.map(entry => ({
        ...entry,
        url: rewriteAssetUrl(entry.url, origin),
        iconUrl: rewriteAssetUrl(entry.iconUrl, origin),
        customJS: entry.customJS
          ? rewriteAssetUrl(entry.customJS, origin)
          : undefined,
        customCSS: entry.customCSS
          ? rewriteAssetUrl(entry.customCSS, origin)
          : undefined,
      }));
      const body = isMin
        ? JSON.stringify(rewritten)
        : JSON.stringify(rewritten, null, '\t');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    const filePath = resolveSafeStaticPath(resolvedRoot, pathname);
    if (
      !filePath ||
      !fs.existsSync(filePath) ||
      !fs.statSync(filePath).isFile()
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const server = createRepoServer();
  server.listen(port, host, () => {
    console.log(`LNReader plugin repository serving on http://${host}:${port}`);
    console.log(
      `  Manifest URL: http://localhost:${port}/.dist/plugins.min.json`,
    );
    console.log(
      `  Android emulator: http://10.0.2.2:${port}/.dist/plugins.min.json`,
    );
  });
}
