/**
 * Zero-dependency adapter converting a ViteDevServer (or unit-test double) into the
 * framework-agnostic `RouteServerContext` used by `server/routes/*`.
 */
import type { ViteDevServer } from "vite";
import type { RouteServerContext } from "../routes/context.ts";

export function viteServerToRouteContext(
  server: ViteDevServer | any,
  overrides: Partial<RouteServerContext> = {},
): RouteServerContext {
  const root = server?.config?.root || process.cwd();
  return {
    root,
    standalone: false,
    serverPort: server?.config?.server?.port,
    middlewares: server.middlewares,
    httpServer: server.httpServer ?? null,
    ws: server.ws ?? { send() {} },
    logger: server?.config?.logger ?? {
      info: (m: string) => console.info(m),
      warn: (m: string) => console.warn(m),
      error: (m: string) => console.error(m),
    },
    ssrLoadModule: typeof server?.ssrLoadModule === "function" ? (id: string) => server.ssrLoadModule(id) : undefined,
    onClose(fn: () => void | Promise<void>) {
      if (typeof server?.close !== "function") return;
      const origClose = server.close.bind(server);
      server.close = async () => {
        await fn();
        return origClose();
      };
    },
    async transformSourceMap(urlPath: string): Promise<string | null> {
      const env = server?.environments?.client;
      const r = env?.transformRequest
        ? await env.transformRequest(urlPath)
        : typeof server?.transformRequest === "function"
          ? await server.transformRequest(urlPath)
          : null;
      const m = r?.map;
      return m && typeof m.mappings === "string" ? m.mappings : null;
    },
    watch: server?.watcher
      ? {
          on: (event, fn) => server.watcher.on(event, fn),
          add: (p) => server.watcher.add(p),
          unwatch: (p) => server.watcher.unwatch(p),
        }
      : undefined,
    ...overrides,
  };
}
