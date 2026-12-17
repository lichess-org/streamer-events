// The one HTTP server both platforms' callbacks arrive on. Each platform owns a path.

import type { Server } from 'bun';
import { errFields, rootLog, type Fields } from './log.ts';
import { ms } from './util.ts';

const log = rootLog.child({ component: 'http' });

/** Handles one request; the returned fields are added to the request's log line. */
export type Route = (req: Request, url: URL) => Promise<[Response, Fields]>;

export function startServer(port: number, routes: Map<string, Route>, what = 'callback'): Server<undefined> {
  const server = Bun.serve({
    port,
    fetch: async (req, server) => {
      const started = performance.now();
      const url = new URL(req.url);
      let res: Response;
      let extra: Fields = {};
      try {
        const route = routes.get(url.pathname);
        if (route) [res, extra] = await route(req, url);
        else res = new Response('not found', { status: 404 });
      } catch (e) {
        log.error('request handler error', { method: req.method, path: url.pathname, ...errFields(e, { stack: true }) });
        res = new Response('error', { status: 500 });
      }
      // 5xx means a request we should have handled failed; everything else is routine
      (res.status >= 500 ? log.warn : log.debug)('http request', {
        method: req.method,
        path: url.pathname,
        status: res.status,
        remote_addr: server.requestIP(req)?.address,
        user_agent: req.headers.get('user-agent') ?? undefined,
        duration_ms: ms(started),
        ...extra,
      });
      return res;
    },
  });
  log.info(`${what} server listening`, { port: server.port, paths: [...routes.keys()] });
  return server;
}
