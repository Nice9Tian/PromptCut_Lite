/**
 * Unit tests for `src/skill/skillMode.ts` polling guards (Issue #66).
 * Run: node --test src/skill/skillMode.test.mjs
 *
 * Verifies:
 *   - Embed mode (`?embed=1`, `?hideAi=1`): `subscribeSkill` does not fetch `/api/skill-mode`
 *     and does not schedule a `setInterval`.
 *   - Normal desktop/browser mode (and `?embed=0`): `subscribeSkill` fetches `/api/skill-mode`,
 *     notifies subscribers, polls on the 1s interval, and clears the interval when the last
 *     subscriber unsubscribes.
 */
import { srcUrl } from "../testing/registerTs.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { subscribeSkill, getSkillSnapshot } = await import(srcUrl("skill/skillMode.ts"));

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

function withMockEnv({ search = "", responses = [] } = {}, fn) {
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    location: Object.getOwnPropertyDescriptor(globalThis, "location"),
    fetch: Object.getOwnPropertyDescriptor(globalThis, "fetch"),
  };

  let nextTimerId = 100;
  const activeTimers = new Map();
  const scheduled = [];
  const cleared = [];
  const fetches = [];
  const queue = [...responses];

  const fakeWindow = {
    setInterval(cb, ms) {
      const id = ++nextTimerId;
      activeTimers.set(id, { cb, ms });
      scheduled.push({ id, ms, cb });
      return id;
    },
    clearInterval(id) {
      cleared.push(id);
      activeTimers.delete(id);
    },
  };

  const fakeFetch = async (url, init) => {
    fetches.push({ url: String(url), init });
    const next = queue.length > 0 ? queue.shift() : { ok: true, state: { active: false, since: null, closedAt: null, closedBy: null } };
    return {
      ok: true,
      status: 200,
      async json() {
        return next;
      },
    };
  };

  Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: { search }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "fetch", { value: fakeFetch, configurable: true, writable: true });

  const restore = () => {
    for (const [key, prop] of [
      ["window", "window"],
      ["location", "location"],
      ["fetch", "fetch"],
    ]) {
      if (saved[key]) Object.defineProperty(globalThis, prop, saved[key]);
      else delete globalThis[prop];
    }
  };

  return Promise.resolve()
    .then(() => fn({ fetches, scheduled, cleared, activeTimers }))
    .finally(restore);
}

test("embed mode (?embed=1) does not fetch /api/skill-mode or schedule a polling interval", async () => {
  await withMockEnv({ search: "?embed=1" }, async ({ fetches, scheduled, cleared }) => {
    const received = [];
    const unsub = subscribeSkill((s) => received.push(s));
    try {
      await flushMicrotasks();
      assert.equal(received.length, 1, "delivers initial snapshot synchronously");
      assert.equal(received[0].state.active, false);
      assert.equal(fetches.length, 0, "must not fetch /api/skill-mode in embed mode");
      assert.equal(scheduled.length, 0, "must not schedule setInterval in embed mode");
    } finally {
      unsub();
    }
    assert.equal(cleared.length, 0);
  });
});

test("embed mode (?hideAi=1) does not fetch /api/skill-mode or schedule a polling interval", async () => {
  await withMockEnv({ search: "?hideAi=1" }, async ({ fetches, scheduled, cleared }) => {
    const received = [];
    const unsub = subscribeSkill((s) => received.push(s));
    try {
      await flushMicrotasks();
      assert.equal(received.length, 1);
      assert.equal(received[0].state.active, false);
      assert.equal(fetches.length, 0, "must not fetch /api/skill-mode when hideAi=1");
      assert.equal(scheduled.length, 0, "must not schedule setInterval when hideAi=1");
    } finally {
      unsub();
    }
    assert.equal(cleared.length, 0);
  });
});

test("normal mode fetches /api/skill-mode, notifies subscribers, and clears the interval when the last subscriber unsubscribes", async () => {
  await withMockEnv(
    {
      search: "",
      responses: [
        { ok: true, state: { active: true, since: "2026-12-14T15:00:00Z", closedAt: null, closedBy: null } },
        { ok: true, state: { active: false, since: null, closedAt: "2026-12-14T15:01:00Z", closedBy: "user" } },
      ],
    },
    async ({ fetches, scheduled, cleared, activeTimers }) => {
      const seenA = [];
      const seenB = [];
      const unsubA = subscribeSkill((s) => seenA.push(s.state));
      let unsubB = null;
      try {
        assert.equal(scheduled.length, 1, "schedules one 1s polling interval");
        assert.equal(scheduled[0].ms, 1000);
        await flushMicrotasks();

        assert.deepEqual(fetches.map((f) => f.url), ["/api/skill-mode"]);
        assert.equal(seenA.at(-1).active, true);
        assert.equal(seenA.at(-1).since, "2026-12-14T15:00:00Z");
        assert.equal(getSkillSnapshot().state.active, true);

        // Adding a second subscriber reuses the existing interval and gets the current snapshot immediately
        unsubB = subscribeSkill((s) => seenB.push(s.state));
        assert.equal(scheduled.length, 1, "does not create a duplicate interval");
        assert.equal(seenB.at(-1).active, true);

        // Trigger the scheduled 1s tick and verify both subscribers receive the updated state
        scheduled[0].cb();
        await flushMicrotasks();
        assert.equal(fetches.length, 2);
        assert.equal(seenA.at(-1).active, false);
        assert.equal(seenB.at(-1).active, false);
        assert.equal(seenB.at(-1).closedBy, "user");

        // Unsubscribing one subscriber keeps the interval running
        unsubA();
        assert.equal(cleared.length, 0);
        assert.equal(activeTimers.size, 1);

        // Unsubscribing the last subscriber clears the interval
        unsubB();
        unsubB = null;
        assert.deepEqual(cleared, [scheduled[0].id]);
        assert.equal(activeTimers.size, 0);
      } finally {
        unsubA();
        if (unsubB) unsubB();
      }
    },
  );
});

test("explicit ?embed=0 stays in normal mode and polls /api/skill-mode", async () => {
  await withMockEnv(
    {
      search: "?embed=0",
      responses: [{ ok: true, state: { active: false, since: null, closedAt: null, closedBy: null } }],
    },
    async ({ fetches, scheduled, cleared }) => {
      const unsub = subscribeSkill(() => {});
      try {
        await flushMicrotasks();
        assert.deepEqual(fetches.map((f) => f.url), ["/api/skill-mode"]);
        assert.equal(scheduled.length, 1);
      } finally {
        unsub();
      }
      assert.deepEqual(cleared, [scheduled[0].id]);
    },
  );
});

test("TopBar and SkillDialog guard SkillDialog mounting in embed mode and subscription while closed", () => {
  const topBar = fs.readFileSync(path.join(ROOT, "src/editor/TopBar.tsx"), "utf8");
  const skillDialog = fs.readFileSync(path.join(ROOT, "src/editor/SkillDialog.tsx"), "utf8");
  assert.match(
    topBar,
    /isEmbedMode\(\)[\s\S]*?\?\s*null\s*:\s*<SkillDialog/,
    "TopBar must not mount SkillDialog in embed mode",
  );
  assert.match(
    skillDialog,
    /useEffect\(\(\)\s*=>\s*\{\s*if\s*\(!open\)\s*return;\s*return\s+subscribeSkill\(/,
    "SkillDialog must only subscribe to subscribeSkill while open is true",
  );
});
