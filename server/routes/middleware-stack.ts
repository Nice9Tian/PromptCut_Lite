/**
 * Connect-compatible prefix-stripping middleware stack for the standalone production server.
 *
 * Mirrors Connect's exact semantics so every `ctx.middlewares.use(route, fn)` and
 * `ctx.middlewares.stack.unshift({ route: "", handle })` handler runs identically in Vite Dev
 * Server (Connect) and standalone `server/prod-server.mjs`.
 */
import type http from "node:http";
import type { MiddlewareFn, MiddlewareLayer, MiddlewareStack, NextFunction, RouteIncomingMessage } from "./context.ts";

export interface RunnableMiddlewareStack extends MiddlewareStack {
  handle(req: RouteIncomingMessage, res: http.ServerResponse, done?: NextFunction): void;
}

function normalizeRoute(route: string): string {
  if (!route || route === "/") return "";
  return route.endsWith("/") ? route.slice(0, -1) : route;
}

function matchPrefix(url: string, route: string): string | null {
  if (!route) return url;
  const qIdx = url.indexOf("?");
  const pathname = qIdx >= 0 ? url.slice(0, qIdx) : url;
  const search = qIdx >= 0 ? url.slice(qIdx) : "";
  if (pathname.length < route.length) return null;
  if (pathname.slice(0, route.length).toLowerCase() !== route.toLowerCase()) return null;
  const nextChar = pathname[route.length];
  if (nextChar !== undefined && nextChar !== "/") return null;
  const rest = pathname.slice(route.length);
  return (rest.length > 0 ? rest : "/") + search;
}

export function createMiddlewareStack(): RunnableMiddlewareStack {
  const stack: MiddlewareLayer[] = [];

  const api: RunnableMiddlewareStack = {
    stack,
    use(routeOrFn: string | MiddlewareFn, maybeFn?: MiddlewareFn): MiddlewareStack {
      if (typeof routeOrFn === "function") {
        stack.push({ route: "", handle: routeOrFn });
      } else {
        if (typeof maybeFn !== "function") {
          throw new TypeError("Middleware handler must be a function");
        }
        stack.push({ route: normalizeRoute(routeOrFn), handle: maybeFn });
      }
      return api;
    },
    handle(req: RouteIncomingMessage, res: http.ServerResponse, done?: NextFunction): void {
      if (req.originalUrl === undefined) req.originalUrl = req.url || "/";
      let idx = 0;

      const step = (err?: unknown): void => {
        if (err) {
          if (done) return done(err);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            res.end(err instanceof Error ? err.message : String(err));
          } else if (!res.writableEnded) {
            res.end();
          }
          return;
        }
        if (res.writableEnded) return;
        while (idx < stack.length) {
          const layer = stack[idx++];
          const currentUrl = req.url || "/";
          const stripped = matchPrefix(currentUrl, layer.route);
          if (stripped === null) continue;

          const prevUrl = req.url;
          let restored = false;
          const restore = () => {
            if (!restored) {
              restored = true;
              req.url = prevUrl;
            }
          };
          if (layer.route) req.url = stripped;

          let calledNext = false;
          const next: NextFunction = (nextErr?: unknown) => {
            if (calledNext) return;
            calledNext = true;
            restore();
            step(nextErr);
          };

          try {
            const ret = layer.handle(req, res, next);
            if (ret && typeof (ret as Promise<void>).then === "function") {
              (ret as Promise<void>).catch((asyncErr) => {
                if (!calledNext) {
                  calledNext = true;
                  restore();
                  step(asyncErr);
                }
              });
            }
          } catch (syncErr) {
            if (!calledNext) {
              calledNext = true;
              restore();
              step(syncErr);
            }
          }
          return;
        }
        if (done) done();
      };

      step();
    },
  };

  return api;
}
