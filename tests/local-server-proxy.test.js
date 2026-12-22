import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from '../local/d1-sqlite-adapter.js';
import { resolveRequestProtocol, startWorkerHttpServer } from '../local/server.js';
import adminWorker from '../workers/admin/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

test('resolveRequestProtocol detects HTTPS via X-Forwarded-Proto and CF-Visitor safely', () => {
  assert.equal(resolveRequestProtocol({}), 'http');
  assert.equal(resolveRequestProtocol({ 'x-forwarded-proto': 'http' }), 'http');
  assert.equal(resolveRequestProtocol({ 'x-forwarded-proto': 'https' }), 'https');
  assert.equal(resolveRequestProtocol({ 'x-forwarded-proto': '  HTTPS  ' }), 'https');
  assert.equal(resolveRequestProtocol({ 'x-forwarded-proto': 'https, http' }), 'https');
  assert.equal(resolveRequestProtocol({ 'x-forwarded-proto': 'http, https' }), 'http');
  assert.equal(resolveRequestProtocol({ 'cf-visitor': '{"scheme":"https"}' }), 'https');
  assert.equal(resolveRequestProtocol({ 'cf-visitor': '{"scheme":"http"}' }), 'http');
  assert.equal(resolveRequestProtocol({ 'cf-visitor': '{broken-json' }), 'http');
  assert.equal(
    resolveRequestProtocol({ 'x-forwarded-proto': 'http', 'cf-visitor': '{"scheme":"https"}' }),
    'https'
  );
});

test('local/server.js sets Secure on admin login/logout cookies only behind HTTPS proxy headers', async (t) => {
  const db = createSqliteD1(':memory:');
  applyMigrations(db, migrationsDir);
  const password = 'test-proxy-admin-pass';
  const server = startWorkerHttpServer({
    name: 'test-admin-proxy',
    worker: adminWorker,
    env: {
      DB: db,
      ADMIN_PASSWORD: password,
      ADMIN_COOKIE_SECRET: 'test-cookie-secret',
      ASSETS: { fetch: async () => new Response('ok') },
    },
    port: 0,
    host: '127.0.0.1',
  });

  await new Promise((resolve) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
  });

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const postLogin = (extraHeaders = {}) =>
    fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...extraHeaders },
      body: JSON.stringify({ password }),
    });

  // 1) Direct local HTTP -> NO Secure attribute
  const plainRes = await postLogin();
  assert.equal(plainRes.status, 200);
  const plainCookie = plainRes.headers.get('set-cookie') || '';
  assert.match(plainCookie, /HttpOnly/i);
  assert.doesNotMatch(plainCookie, /;\s*Secure\b/i);

  // 2) X-Forwarded-Proto: https -> Secure attribute present
  const xfpRes = await postLogin({ 'X-Forwarded-Proto': 'https' });
  assert.equal(xfpRes.status, 200);
  const xfpCookie = xfpRes.headers.get('set-cookie') || '';
  assert.match(xfpCookie, /;\s*Secure\b/i);

  // 3) X-Forwarded-Proto: https, http (comma-separated chain) -> Secure attribute present
  const xfpChainRes = await postLogin({ 'X-Forwarded-Proto': 'https, http' });
  assert.equal(xfpChainRes.status, 200);
  const xfpChainCookie = xfpChainRes.headers.get('set-cookie') || '';
  assert.match(xfpChainCookie, /;\s*Secure\b/i);

  // 4) CF-Visitor: {"scheme":"https"} -> Secure attribute present
  const cfRes = await postLogin({ 'CF-Visitor': '{"scheme":"https"}' });
  assert.equal(cfRes.status, 200);
  const cfCookie = cfRes.headers.get('set-cookie') || '';
  assert.match(cfCookie, /;\s*Secure\b/i);

  // 5) Malformed CF-Visitor JSON -> safely falls back to http (NO Secure attribute)
  const badCfRes = await postLogin({ 'CF-Visitor': '{not-valid-json' });
  assert.equal(badCfRes.status, 200);
  const badCfCookie = badCfRes.headers.get('set-cookie') || '';
  assert.doesNotMatch(badCfCookie, /;\s*Secure\b/i);

  // 6) Logout behind HTTPS proxy -> Secure attribute present on clearing cookie too
  const logoutRes = await fetch(`${baseUrl}/api/admin/auth/logout`, {
    method: 'POST',
    headers: { 'X-Forwarded-Proto': 'https' },
  });
  assert.equal(logoutRes.status, 200);
  const logoutCookie = logoutRes.headers.get('set-cookie') || '';
  assert.match(logoutCookie, /;\s*Secure\b/i);
});
