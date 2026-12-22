// Admin Worker (`ground-highlow-admin`)
// Completely separated from Player Worker. Reads ADMIN_PASSWORD strictly from env secret.

import { jsonResponse, parseJsonBody } from '../../../shared/db-helpers.js';
import { createAdminService } from './admin-service.js';

export function createAdminWorker(deps = {}) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const { pathname } = url;
      const method = request.method.toUpperCase();
      const isHttps = url.protocol === 'https:';

      if (pathname.startsWith('/api/admin/')) {
        const service = createAdminService(env.DB, env, deps);

        if (method === 'GET' && pathname === '/api/admin/health') {
          return jsonResponse({ ok: true, worker: 'ground-highlow-admin' });
        }

        if (method === 'GET' && pathname === '/api/admin/auth/status') {
          const res = await service.authStatus(request);
          return jsonResponse(res.body, res.status);
        }

        if (method === 'POST' && pathname === '/api/admin/auth/login') {
          const body = (await parseJsonBody(request)) || {};
          const res = await service.login(body.password, isHttps);
          return jsonResponse(res.body, res.status, res.headers);
        }

        if (method === 'POST' && pathname === '/api/admin/auth/logout') {
          const res = await service.logout(isHttps);
          return jsonResponse(res.body, res.status, res.headers);
        }

        // All remaining /api/admin/* endpoints require valid 12h cookie session
        const authed = await service.isAuthenticated(request);
        if (!authed) {
          return jsonResponse({ ok: false, code: 'UNAUTHORIZED', message: '관리자 로그인이 필요해요.' }, 401);
        }

        if (method === 'GET' && pathname === '/api/admin/dashboard') {
          const res = await service.getDashboard();
          return jsonResponse(res.body, res.status);
        }

        const payMatch = pathname.match(/^\/api\/admin\/payouts\/([^/]+)\/(pay|undo|cancel)$/);
        if (method === 'POST' && payMatch) {
          const payoutId = decodeURIComponent(payMatch[1]);
          const op = payMatch[2];
          if (op === 'pay') {
            const res = await service.markPayoutPaid(payoutId);
            return jsonResponse(res.body, res.status);
          }
          if (op === 'undo') {
            const res = await service.undoPayoutPaid(payoutId);
            return jsonResponse(res.body, res.status);
          }
          if (op === 'cancel') {
            const body = (await parseJsonBody(request)) || {};
            const res = await service.cancelPayout(payoutId, body.reason);
            return jsonResponse(res.body, res.status);
          }
        }

        const allowMatch = pathname.match(/^\/api\/admin\/blocked\/([^/]+)\/allow$/);
        if (method === 'POST' && allowMatch) {
          const res = await service.allowExtraPlay(decodeURIComponent(allowMatch[1]));
          return jsonResponse(res.body, res.status);
        }

        const dismissMatch = pathname.match(/^\/api\/admin\/blocked-attempts\/(\d+)\/dismiss$/);
        if (method === 'POST' && dismissMatch) {
          const res = await service.dismissBlockedAttempt(dismissMatch[1]);
          return jsonResponse(res.body, res.status);
        }

        const releaseMatch = pathname.match(/^\/api\/admin\/blocked-attempts\/(\d+)\/release$/);
        if (method === 'POST' && releaseMatch) {
          const res = await service.releaseWaitingEntry(releaseMatch[1]);
          return jsonResponse(res.body, res.status);
        }

        if (method === 'GET' && pathname === '/api/admin/records') {
          const res = await service.getRecords({
            q: url.searchParams.get('q') || '',
            mode: url.searchParams.get('mode') || 'ALL',
            payoutStatus: url.searchParams.get('payoutStatus') || 'ALL',
          });
          return jsonResponse(res.body, res.status);
        }

        const sessionMatch = pathname.match(/^\/api\/admin\/sessions\/([^/]+)$/);
        if (method === 'GET' && sessionMatch) {
          const res = await service.getSessionDetail(decodeURIComponent(sessionMatch[1]));
          return jsonResponse(res.body, res.status);
        }

        if (method === 'GET' && pathname === '/api/admin/export.csv') {
          const res = await service.exportCsv();
          return new Response(res.csv, {
            status: 200,
            headers: {
              'content-type': 'text/csv; charset=utf-8',
              'content-disposition': `attachment; filename="${res.filename}"`,
              'cache-control': 'no-store',
            },
          });
        }

        if (method === 'GET' && pathname === '/api/admin/settings') {
          const res = await service.getSettings();
          return jsonResponse(res.body, res.status);
        }

        if (method === 'PUT' && pathname === '/api/admin/settings') {
          const body = (await parseJsonBody(request)) || {};
          const res = await service.updateSettings(body);
          return jsonResponse(res.body, res.status);
        }

        if (method === 'POST' && pathname === '/api/admin/reset') {
          const body = (await parseJsonBody(request)) || {};
          const res = await service.resetAllData(body.password);
          return jsonResponse(res.body, res.status);
        }

        return jsonResponse({ ok: false, error: 'Not Found' }, 404);
      }

      if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
        return env.ASSETS.fetch(request);
      }

      return new Response('Not Found', { status: 404 });
    },
  };
}

export default createAdminWorker();
