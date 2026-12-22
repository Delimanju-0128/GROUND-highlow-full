// Player Worker (`ground-highlow`)
// Strictly ZERO admin routes, ZERO admin code, ZERO admin password.

import { jsonResponse, parseJsonBody } from '../../../shared/db-helpers.js';
import { createGameService } from './game-service.js';

export function createPlayerWorker(deps = {}) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const { pathname } = url;
      const method = request.method.toUpperCase();

      // Explicitly block any admin-like routes on Player Worker
      if (pathname === '/admin' || pathname.startsWith('/admin/') || pathname.startsWith('/api/admin')) {
        return jsonResponse({ ok: false, error: 'Not Found' }, 404);
      }

      if (pathname.startsWith('/api/')) {
        const service = createGameService(env.DB, deps);
        // Server-issued device token (R3-01): sent by the phone on every request that can re-use an entry,
        // start a game or resume one.
        const deviceToken = request.headers.get('x-device-token') || undefined;

        if (method === 'GET' && pathname === '/api/health') {
          return jsonResponse({ ok: true, worker: 'ground-highlow' });
        }

        if (method === 'GET' && pathname === '/api/config') {
          const res = await service.getPublicConfig();
          return jsonResponse(res, 200);
        }

        if (method === 'POST' && pathname === '/api/entry') {
          const body = await parseJsonBody(request);
          const res = await service.createEntry({ ...(body || {}), deviceToken: deviceToken || body?.deviceToken });
          return jsonResponse(res.body, res.status);
        }

        if (method === 'GET' && pathname === '/api/resume') {
          const entryId = url.searchParams.get('entryId') || undefined;
          const sessionId = url.searchParams.get('sessionId') || undefined;
          const res = await service.resume({ entryId, sessionId, deviceToken });
          return jsonResponse(res.body, res.status);
        }

        const startPracticeMatch = pathname.match(/^\/api\/entries\/([^/]+)\/start-practice$/);
        if (method === 'POST' && startPracticeMatch) {
          const res = await service.startSession(decodeURIComponent(startPracticeMatch[1]), 'PRACTICE', { deviceToken });
          return jsonResponse(res.body, res.status);
        }

        const startMainMatch = pathname.match(/^\/api\/entries\/([^/]+)\/start-main$/);
        if (method === 'POST' && startMainMatch) {
          const res = await service.startSession(decodeURIComponent(startMainMatch[1]), 'MAIN', { deviceToken });
          return jsonResponse(res.body, res.status);
        }

        const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/(.+)$/);
        if (sessionMatch) {
          const sessionId = decodeURIComponent(sessionMatch[1]);
          const actionPath = sessionMatch[2];

          if (method === 'POST' && actionPath === 'begin') {
            const res = await service.beginSession(sessionId);
            return jsonResponse(res.body, res.status);
          }

          if (method === 'GET' && actionPath === 'sync') {
            const res = await service.syncSession(sessionId);
            return jsonResponse(res.body, res.status);
          }

          if (method === 'POST' && actionPath === 'finish') {
            const res = await service.finishSession(sessionId);
            return jsonResponse(res.body, res.status);
          }

          if (method === 'POST') {
            const body = (await parseJsonBody(request)) || {};
            const actionMap = {
              predict: 'PREDICT',
              cashout: 'CASHOUT',
              'store/enter': 'STORE_ENTER',
              'store/exit': 'STORE_EXIT',
              'store/buy': 'STORE_BUY',
              'item/use': 'ITEM_USE',
              'cutscene/end': 'CUTSCENE_END',
            };
            const actionType = actionMap[actionPath];
            if (actionType) {
              const res = await service.handleAction(sessionId, actionType, body);
              return jsonResponse(res.body, res.status);
            }
          }
        }

        return jsonResponse({ ok: false, error: 'Not Found' }, 404);
      }

      // Static asset serving (Cloudflare Workers Assets binding or local harness)
      if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
        return env.ASSETS.fetch(request);
      }

      return new Response('Not Found', { status: 404 });
    },
  };
}

export default createPlayerWorker();
