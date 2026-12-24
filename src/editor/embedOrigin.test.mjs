/**
 * Unit tests for embed mode parent-origin validation (`src/editor/embedOrigin.ts`)
 * and `initEmbedBridge()` postMessage origin enforcement (`src/editor/embedMode.ts`).
 *
 * Run: node --experimental-test-module-mocks --test src/editor/embedOrigin.test.mjs
 */
import { srcUrl } from "../testing/registerTs.mjs";
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");

const {
  normalizeHttpOrigin,
  parseEmbedOrigins,
  getAllowedParentOrigins,
  isAllowedParentOrigin,
  resolveParentTargetOrigin,
  buildFrameAncestorsCsp,
} = await import(srcUrl("editor/embedOrigin.ts"));

test("normalizeHttpOrigin accepts valid http/https origins and rejects invalid, opaque, or wildcard values", () => {
  assert.equal(normalizeHttpOrigin("http://127.0.0.1:5190"), "http://127.0.0.1:5190");
  assert.equal(normalizeHttpOrigin("https://studio.example.com/"), "https://studio.example.com");
  assert.equal(normalizeHttpOrigin("https://STUDIO.Example.com:443"), "https://studio.example.com");
  assert.equal(normalizeHttpOrigin("http://localhost:80"), "http://localhost");

  for (const bad of [
    "",
    "   ",
    "*",
    "null",
    "NULL",
    null,
    undefined,
    123,
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,hi",
    "http://user:pass@127.0.0.1:5190",
    "https://studio.example.com/subpath",
    "https://studio.example.com?foo=1",
    "https://studio.example.com#hash",
    "https://studio.example.com https://other.example",
  ]) {
    assert.equal(normalizeHttpOrigin(bad), null, `Expected rejection for ${JSON.stringify(bad)}`);
  }
});

test("parseEmbedOrigins parses comma-separated strings and arrays with deduplication", () => {
  assert.deepEqual(
    parseEmbedOrigins("https://a.example/, http://localhost:3000, invalid, *, null, https://a.example:443"),
    ["https://a.example", "http://localhost:3000"],
  );
  assert.deepEqual(
    parseEmbedOrigins(["https://b.example", "javascript:evil()", "https://b.example/"]),
    ["https://b.example"],
  );
  assert.deepEqual(parseEmbedOrigins(""), []);
  assert.deepEqual(parseEmbedOrigins(undefined), []);
});

test("isAllowedParentOrigin allows same-origin and configured origins, rejecting foreign and null origins", () => {
  const self = "http://127.0.0.1:5190";
  const configured = ["https://host.example:8443"];

  assert.equal(isAllowedParentOrigin(self, self, []), true);
  assert.equal(isAllowedParentOrigin("https://evil.example", self, []), false);
  assert.equal(isAllowedParentOrigin("http://127.0.0.1:5191", self, []), false);
  assert.equal(isAllowedParentOrigin("null", self, configured), false);
  assert.equal(isAllowedParentOrigin("*", self, configured), false);
  assert.equal(isAllowedParentOrigin("https://host.example:8443", self, configured), true);
  assert.equal(isAllowedParentOrigin("https://host.example:8443", self, []), false);
  assert.deepEqual(getAllowedParentOrigins(self, configured), [self, "https://host.example:8443"]);
});

test("resolveParentTargetOrigin prefers verified active parent, falls back to self, and never returns wildcard or null", () => {
  const self = "http://127.0.0.1:5190";
  const configured = ["https://host.example"];

  assert.equal(resolveParentTargetOrigin(null, self, configured), self);
  assert.equal(resolveParentTargetOrigin("https://host.example", self, configured), "https://host.example");
  assert.equal(resolveParentTargetOrigin("https://evil.example", self, configured), self);
  assert.equal(resolveParentTargetOrigin("*", self, configured), self);
  assert.equal(resolveParentTargetOrigin("null", "null", configured), null);
  assert.equal(resolveParentTargetOrigin("https://host.example", "null", configured), "https://host.example");
  assert.equal(resolveParentTargetOrigin(null, "", []), null);
});

test("buildFrameAncestorsCsp formats frame-ancestors directive safely", () => {
  assert.equal(buildFrameAncestorsCsp([]), "frame-ancestors 'self'");
  assert.equal(
    buildFrameAncestorsCsp(["https://host.example/", "http://127.0.0.1:8080", "javascript:bad"]),
    "frame-ancestors 'self' https://host.example http://127.0.0.1:8080",
  );
});

test("embedMode.ts never uses wildcard '*' postMessage targetOrigin", () => {
  const src = fs.readFileSync(path.join(ROOT, "src", "editor", "embedMode.ts"), "utf8");
  assert.doesNotMatch(src, /postMessage\s*\([^)]*,\s*["']\*["']\s*\)/);
});

// End-to-end bridge tests for initEmbedBridge()
let skinMode = "dark";
const dispatchedEvents = [];

mock.module(srcUrl("i18n/index.ts"), { exports: { tr: (k) => k } });
mock.module(srcUrl("skins/useSkin.ts"), {
  exports: {
    getSkinMode: () => skinMode,
    setSkinMode: (next) => { skinMode = next; },
    subscribeSkin: () => () => {},
  },
});
mock.module(srcUrl("store/project.ts"), {
  exports: {
    actions: { canUndo: () => false, canRedo: () => false },
    getState: () => ({ project: { name: "Demo" }, dirty: false }),
    subscribe: () => () => {},
  },
});
mock.module(srcUrl("editor/sideRails.ts"), {
  exports: {
    isRailCollapsed: () => true,
    setRailCollapsed: () => {},
    subscribeRails: () => () => {},
  },
});
mock.module(srcUrl("editor/dock/railLayout.ts"), {
  exports: {
    SECTION_IDS: ["library", "animations", "effects", "edit", "captions"],
    effectiveActive: () => null,
    isSectionItem: () => false,
  },
});
mock.module(srcUrl("editor/dock/railStore.ts"), {
  exports: {
    activateRailItem: () => {},
    getRailLayout: () => ({}),
    subscribeRailLayout: () => () => {},
  },
});
mock.module(srcUrl("editor/embedDraftBridge.ts"), {
  exports: {
    createEmbedDraftBridge: () => ({
      emitDrafts: async () => {},
      openDraft: async () => {},
      createDraft: async () => {},
      renameDraft: async () => {},
      autoOpenInitialDraft: async () => {},
    }),
  },
});

const { initEmbedBridge, getHostInsets, setHostInsets } = await import(srcUrl("editor/embedMode.ts"));

function withMockBrowser({ origin, search, configuredOrigins }, fn) {
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    location: Object.getOwnPropertyDescriptor(globalThis, "location"),
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    CustomEvent: Object.getOwnPropertyDescriptor(globalThis, "CustomEvent"),
    embedOrigins: Object.getOwnPropertyDescriptor(globalThis, "__PC_EMBED_ORIGINS__"),
  };

  const listeners = new Map();
  const posted = [];
  const fakeParent = {
    postMessage(payload, targetOrigin) {
      posted.push({ payload, targetOrigin });
    },
  };
  const fakeLocation = { origin, search };
  const fakeWindow = {
    parent: fakeParent,
    location: fakeLocation,
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(cb);
    },
    removeEventListener(type, cb) {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent(ev) {
      dispatchedEvents.push(ev);
      return true;
    },
  };
  const fakeDocument = { documentElement: { dataset: {} } };

  globalThis.window = fakeWindow;
  globalThis.location = fakeLocation;
  globalThis.document = fakeDocument;
  globalThis.__PC_EMBED_ORIGINS__ = configuredOrigins;
  if (typeof globalThis.CustomEvent === "undefined") {
    globalThis.CustomEvent = class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    };
  }

  const sendMessage = (event) => {
    for (const cb of listeners.get("message") ?? []) cb(event);
  };

  try {
    return fn({ posted, fakeParent, sendMessage });
  } finally {
    const restore = (key, desc) => {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    };
    restore("window", saved.window);
    restore("location", saved.location);
    restore("document", saved.document);
    restore("CustomEvent", saved.CustomEvent);
    restore("__PC_EMBED_ORIGINS__", saved.embedOrigins);
  }
}

test("initEmbedBridge enforces parent origin on incoming messages and never posts with wildcard '*'", () => {
  dispatchedEvents.length = 0;
  setHostInsets({ left: 0, right: 0 });
  skinMode = "dark";

  withMockBrowser(
    {
      origin: "http://127.0.0.1:5190",
      // Malicious query parameter must NEVER grant origin trust
      search: "?embed=1&parentOrigin=https://evil.example",
      configuredOrigins: ["https://trusted-shell.example"],
    },
    ({ posted, fakeParent, sendMessage }) => {
      const dispose = initEmbedBridge();
      try {
        assert.ok(posted.length >= 2, "Expected initial ready and state messages");
        for (const msg of posted) {
          assert.equal(msg.targetOrigin, "http://127.0.0.1:5190");
          assert.notEqual(msg.targetOrigin, "*");
        }

        const beforeCount = posted.length;

        // 1. Foreign origin must be rejected even when source === window.parent
        sendMessage({
          source: fakeParent,
          origin: "https://evil.example",
          data: { type: "promptcut:command", command: "save" },
        });
        sendMessage({
          source: fakeParent,
          origin: "https://evil.example",
          data: { type: "promptcut:setInsets", left: 222 },
        });
        sendMessage({
          source: fakeParent,
          origin: "https://evil.example",
          data: { type: "promptcut:ping" },
        });
        assert.equal(dispatchedEvents.length, 0);
        assert.equal(getHostInsets().left, 0);
        assert.equal(posted.length, beforeCount);

        // 2. Opaque "null" origin must be rejected
        sendMessage({
          source: fakeParent,
          origin: "null",
          data: { type: "promptcut:command", command: "openExport" },
        });
        assert.equal(dispatchedEvents.length, 0);

        // 3. Wrong event.source must be rejected even with same origin
        sendMessage({
          source: {},
          origin: "http://127.0.0.1:5190",
          data: { type: "promptcut:command", command: "save" },
        });
        assert.equal(dispatchedEvents.length, 0);

        // 4. Same-origin parent message is accepted
        sendMessage({
          source: fakeParent,
          origin: "http://127.0.0.1:5190",
          data: { type: "promptcut:setInsets", left: 120 },
        });
        assert.equal(getHostInsets().left, 120);

        // 5. Configured cross-origin parent is accepted and receives replies targeted to its exact origin
        const beforeConfiguredPing = posted.length;
        sendMessage({
          source: fakeParent,
          origin: "https://trusted-shell.example",
          data: { type: "promptcut:ping" },
        });
        assert.ok(posted.length > beforeConfiguredPing);
        for (const msg of posted.slice(beforeConfiguredPing)) {
          assert.equal(msg.targetOrigin, "https://trusted-shell.example");
        }
      } finally {
        dispose();
      }
    },
  );
});

test("initEmbedBridge skips postMessage when window.location.origin is 'null' and no trusted parent has connected", () => {
  withMockBrowser(
    {
      origin: "null",
      search: "?embed=1",
      configuredOrigins: [],
    },
    ({ posted }) => {
      const dispose = initEmbedBridge();
      try {
        assert.equal(posted.length, 0, "Must not call postMessage with 'null' or '*'");
      } finally {
        dispose();
      }
    },
  );
});
