/**
 * Framework-agnostic HTTP/WebSocket route registration context shared by:
 *   - Vite Dev Server (`npm run dev` via `server/vite-plugins/vite-plugin-routes-bridge.ts`)
 *   - Standalone production HTTP/WS server (`server/prod-server.mjs` -> `server/routes/prod-server.mjs`)
 *
 * `server/routes/**` must have zero imports from `"vite"`.
 */
import type http from "node:http";

export type NextFunction = (err?: unknown) => void;

export type RouteIncomingMessage = http.IncomingMessage & {
  originalUrl?: string;
};

export type MiddlewareFn = (
  req: RouteIncomingMessage,
  res: http.ServerResponse,
  next: NextFunction,
) => void | Promise<void>;

export interface MiddlewareLayer {
  route: string;
  handle: MiddlewareFn;
}

export interface MiddlewareStack {
  stack: MiddlewareLayer[];
  use(fn: MiddlewareFn): MiddlewareStack;
  use(route: string, fn: MiddlewareFn): MiddlewareStack;
}

export interface WsChannel {
  send(payload: unknown): void;
  clients?: { readonly size: number } | ReadonlySet<unknown>;
}

export interface RouteLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface RouteServerContext {
  root: string;
  /** True in standalone prod-server; false in Vite Dev Server */
  standalone: boolean;
  serverPort?: number;
  middlewares: MiddlewareStack;
  httpServer: http.Server | null;
  ws: WsChannel;
  logger: RouteLogger;
  ssrLoadModule?: (id: string) => Promise<any>;
  /**
   * Called after writing/installing a card source file.
   * Vite dev invalidates moduleGraph + watcher; standalone invalidates SSR user cards.
   */
  onCardFileWritten?: (abs: string, written?: string) => void;
  /** Optional close hook wrapper (used by stage-ports to close +1/+2 proxies when server.close() runs) */
  onClose?: (fn: () => void | Promise<void>) => void;
  /** Optional source-map lookup for /api/cards/dom in dev mode (returns VLQ mappings string or null). */
  transformSourceMap?: (urlPath: string) => Promise<string | null>;
  /** Optional file watcher hooks (present in Vite dev server, absent in standalone prod-server). */
  watch?: {
    on?: (event: string, fn: (file: string) => void) => void;
    add?: (p: string) => void;
    unwatch?: (p: string) => void;
  };
  /** Optional build extensions override (defaults to `getBuildExtensions()`). */
  buildExtensions?: Record<string, any>;
}
