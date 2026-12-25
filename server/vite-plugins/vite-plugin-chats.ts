import type { Plugin } from "vite";
import { registerChatsRoutes } from "../routes/chats.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export function chatsPlugin(): Plugin {
  return {
    name: "vite-plugin-chats",
    configureServer(server) {
      registerChatsRoutes(viteServerToRouteContext(server));
    },
  };
}
