#!/usr/bin/env node
/**
 * Standalone lightweight production HTTP/WebSocket server entrypoint for PromptCut Lite.
 *
 * Replaces Vite Dev Server in packaged desktop apps and production deployments:
 *   node server/prod-server.mjs --port 5210 --strictPort --host 127.0.0.1
 *   node server/prod-server.mjs --role prerender --port <port> --strictPort --host 127.0.0.1
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startProdServer, parseProdServerArgs } from "./routes/prod-server.mjs";

export { startProdServer, parseProdServerArgs };

const isDirect = (() => {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
})();

export async function runProdServerCli(argv = process.argv.slice(2)) {
  const cli = parseProdServerArgs(argv);
  const handle = await startProdServer({
    ...cli,
    includeLanOpen: false,
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return handle;
}

if (isDirect) {
  await runProdServerCli();
}
