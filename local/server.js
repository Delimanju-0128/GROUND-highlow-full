import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from './d1-sqlite-adapter.js';
import playerWorker from '../workers/player/src/index.js';
import adminWorker from '../workers/admin/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function loadDevVars() {
  const varsPath = path.join(rootDir, '.dev.vars');
  if (!fs.existsSync(varsPath)) return {};
  const out = {};
  const lines = fs.readFileSync(varsPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return out;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function createStaticAssetsBinding(publicDir) {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      let reqPath = decodeURIComponent(url.pathname);
      if (reqPath === '/') reqPath = '/index.html';

      const resolved = path.resolve(publicDir, '.' + reqPath);
      if (!resolved.startsWith(path.resolve(publicDir))) {
        return new Response('Forbidden', { status: 403 });
      }

      let target = resolved;
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        // SPA fallback for HTML navigation without extension
        if (!path.extname(reqPath)) {
          target = path.join(publicDir, 'index.html');
        } else {
          return new Response('Not Found', { status: 404 });
        }
      }

      const ext = path.extname(target).toLowerCase();
      const data = fs.readFileSync(target);
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': MIME_TYPES[ext] || 'application/octet-stream',
          'cache-control': 'no-cache',
        },
      });
    },
  };
}

export function resolveRequestProtocol(headers = {}) {
  const rawXfp = headers?.['x-forwarded-proto'];
  const xfpStr = Array.isArray(rawXfp) ? rawXfp[0] : rawXfp;
  if (typeof xfpStr === 'string') {
    const firstProto = xfpStr.split(',')[0].trim().toLowerCase();
    if (firstProto === 'https') return 'https';
  }

  const rawCf = headers?.['cf-visitor'];
  const cfStr = Array.isArray(rawCf) ? rawCf[0] : rawCf;
  if (typeof cfStr === 'string' && cfStr.trim()) {
    try {
      const parsed = JSON.parse(cfStr);
      if (parsed && typeof parsed.scheme === 'string' && parsed.scheme.trim().toLowerCase() === 'https') {
        return 'https';
      }
    } catch {
      // Ignore malformed CF-Visitor JSON and fall back to http
    }
  }

  return 'http';
}

export async function nodeReqToWebRequest(req, port) {
  const host = req.headers.host || `127.0.0.1:${port}`;
  const proto = resolveRequestProtocol(req.headers);
  const url = `${proto}://${host}${req.url}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else if (v !== undefined) {
      headers.set(k, v);
    }
  }

  let body = undefined;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = Buffer.concat(chunks);
  }

  return new Request(url, {
    method: req.method,
    headers,
    body,
  });
}

async function writeWebResponseToNode(webRes, res) {
  const headerObj = {};
  const setCookies = [];
  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') {
      setCookies.push(value);
    } else {
      headerObj[key] = value;
    }
  });
  if (setCookies.length > 0) {
    headerObj['set-cookie'] = setCookies;
  }
  res.writeHead(webRes.status, headerObj);
  const buf = Buffer.from(await webRes.arrayBuffer());
  res.end(buf);
}

export function startWorkerHttpServer({ name, worker, env, port, host = '127.0.0.1' }) {
  const server = http.createServer(async (req, res) => {
    try {
      const webReq = await nodeReqToWebRequest(req, port);
      const webRes = await worker.fetch(webReq, env);
      await writeWebResponseToNode(webRes, res);
    } catch (err) {
      console.error(`[${name}] Unhandled error:`, err);
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Internal Server Error' }));
    }
  });

  server.listen(port, host, () => {
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`[${name}] listening on http://${host}:${boundPort}`);
  });
  return server;
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  const thisFile = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(thisFile);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(thisFile);
  }
}

if (isDirectCliRun()) {
  const args = process.argv.slice(2);
  const onlyArg = args.find((a) => a.startsWith('--only='))?.split('=')[1] || 'all';

  const devVars = loadDevVars();
  const dbPath = process.env.DB_PATH || path.join(rootDir, 'data', 'ground-highlow.sqlite');
  const d1 = createSqliteD1(dbPath);
  applyMigrations(d1, path.join(rootDir, 'migrations'));

  const host = process.env.HOST || '127.0.0.1';
  const playerPort = Number(process.env.PLAYER_PORT || 8787);
  const adminPort = Number(process.env.ADMIN_PORT || 8788);

  if (onlyArg === 'all' || onlyArg === 'player') {
    // Player Worker env strictly has NO ADMIN_PASSWORD!
    const playerEnv = {
      DB: d1,
      ASSETS: createStaticAssetsBinding(path.join(rootDir, 'workers', 'player', 'public')),
    };
    startWorkerHttpServer({
      name: 'ground-highlow (Player)',
      worker: playerWorker,
      env: playerEnv,
      port: playerPort,
      host,
    });
  }

  if (onlyArg === 'all' || onlyArg === 'admin') {
    const adminPassword = process.env.ADMIN_PASSWORD || devVars.ADMIN_PASSWORD || '';
    const adminCookieSecret = process.env.ADMIN_COOKIE_SECRET || devVars.ADMIN_COOKIE_SECRET || '';
    if (!adminPassword) {
      console.warn(
        '[ground-highlow-admin] WARNING: ADMIN_PASSWORD is not set in env or .dev.vars. Admin login will reject until configured.'
      );
    }
    const adminEnv = {
      DB: d1,
      ADMIN_PASSWORD: adminPassword,
      ADMIN_COOKIE_SECRET: adminCookieSecret,
      ASSETS: createStaticAssetsBinding(path.join(rootDir, 'workers', 'admin', 'public')),
    };
    startWorkerHttpServer({
      name: 'ground-highlow-admin (Admin)',
      worker: adminWorker,
      env: adminEnv,
      port: adminPort,
      host,
    });
  }
}
