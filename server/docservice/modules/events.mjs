/**
 * Tool call event module (C6.5 design draft `docs/plan/c65-design.md` section 7, D2 "Page receives
 * deltas per operation").
 *
 * The Agent server sends two events per tool call: creation (tool name, icon, target, parameter
 * summary) and completion (status, summary, duration); it sends one when an entire text reply
 * completes. This module broadcasts them on the **project channel** (`project:<projectId>`, held
 * by the project module) as `events.event`, and the page AI panel updates the corresponding record
 * by `eventId`. Full parameters (`detail`) are written to the content store `event-detail` under the
 * key `<projectId>/<eventId>`, which the page pulls again via `content.get` when expanding.
 *
 * This module does not declare its own channel: broadcasting borrows `publishToProject` from the
 * project module in the same space, and subscription is simply `project.open`; writing to the
 * content store borrows `putFromModule` from the content module. Both are passed in paired by space
 * by the assembly layer (`shared-service.mjs`). Write identity follows the project module by taking
 * the principal plus `session` from the message (`actor.mjs`); render node connections cannot send
 * events. A copy of recent events per project is kept in memory (retrieved via `events.list`) without
 * persisting to disk: fresh events start after a restart.
 *
 * `events.list` answers with one or more `events.listing` messages, oldest items first, each carrying
 * `part` / `parts` (0-based index and total). The kept events can add up to far more than the core's
 * backlog limit (`ctx.maxPendingBytes`, 1 MiB by default, H.2): one message with all of them was
 * written straight into the send buffer, and on a slow link the next small reply on the same
 * connection pushed the backlog over the limit, so the core closed it with 1013 and the page
 * reconnected into the same listing forever. Parts are at most a quarter of the limit (a single item
 * larger than that goes alone), and each waits until this connection's backlog (`ctx.pendingBytes`)
 * is below half the limit, like project snapshot parts (J.11). Listings on the same connection are
 * sent one after another and stop when it disconnects. While a connection already has listing parts
 * queued behind backpressure, further `events.list` requests that would exceed the per-connection
 * queue cap (`EVENTS_LISTING_PACE.MAX_QUEUED_PARTS` / `MAX_QUEUED_BYTES`) are refused with
 * `error { reason: 'busy' }` so a stalled client cannot grow the queue without bound. A page merges
 * items by `eventId`, so it needs nothing new to read the parts.
 *
 * Both events can carry `callId` (the model-side id of this tool call, used by the page AI panel to
 * match against chat records; c65-integ2). Completion events can carry `opId`, `rev`, and `inverse`
 * (inverse operation) written to the project by this call, broadcast as-is and recorded in
 * `events.list`; they can also carry `detail` to rewrite `event-detail` once under the same key
 * (c65-agent, lead session ruling: result summary is stored together with write info).
 */
import { actorOf } from './actor.mjs';

export const EVENTS_MODULE = 'events';

export const EVENTS_LIMITS = Object.freeze({
  /** How many events to keep in memory per project */
  KEEP: 500,
  TOOL: 128,
  /** Model-side id of this tool call (AI panel matches chat records with it, c65-integ2) */
  CALL_ID: 128,
  ICON: 64,
  TARGET: 512,
  ARGS: 2048,
  SUMMARY: 2048,
  TEXT: 64 * 1024,
  /** Upper limit for serialized inverse operation in completion events (UTF-8 bytes); matches commit limit */
  INVERSE: 256 * 1024,
});

export const EVENT_STATUSES = Object.freeze(['ok', 'error', 'cancelled']);

/**
 * Pacing and per-connection queue bounds for `events.listing` parts:
 * - re-check the backlog every `pollMs`;
 * - parts at most `PART_BYTES` (and a quarter of the backlog limit);
 * - while a connection already has queued parts waiting on backpressure, additional `events.list`
 *   requests cannot push its queue past `MAX_QUEUED_PARTS` or `MAX_QUEUED_BYTES`.
 */
export const EVENTS_LISTING_PACE = Object.freeze({
  pollMs: 20,
  PART_BYTES: 256 * 1024,
  MAX_QUEUED_PARTS: 64,
  MAX_QUEUED_BYTES: 4 * 1024 * 1024,
});

/** Used when the core omits `ctx.maxPendingBytes` (same as the core default, H.2) */
const DEFAULT_MAX_PENDING_BYTES = 1024 * 1024;

const PROJECT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const isReqId = (v) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
const positive = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);

class BadMessage extends Error {}
function bad(detail) { throw new BadMessage(detail); }
class Refused extends Error {
  constructor(reason, detail) {
    super(detail);
    this.reason = reason;
  }
}

function checkProjectId(v) {
  if (typeof v !== 'string' || !PROJECT_ID_RE.test(v)) bad('projectId is invalid');
  return v;
}

function checkEventId(v) {
  if (typeof v !== 'string' || !EVENT_ID_RE.test(v)) bad('eventId must be 1-128 characters from [A-Za-z0-9._:-]');
  return v;
}

/** Optional short text: null if omitted (or null); if provided, must be string of at most max characters */
function optText(v, name, max) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > max) bad(`${name} must be a string of at most ${max} characters`);
  return v;
}

function checkSession(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length < 1 || v.length > 128) bad('session must be a string of 1-128 characters');
  return v;
}

/** Key for event details in the content store */
export const eventDetailKey = (projectId, eventId) => `${projectId}/${eventId}`;

/**
 * @param {object} options
 * @param {{ publishToProject(projectId: string, message: object, opts?: object): number }} options.project
 *   Project module in the same space (for broadcasting)
 * @param {{ putFromModule(args: object): object }} [options.content] Content module in the same space
 *   (for writing `event-detail`); events carrying `detail` return `unsupported` when omitted
 * @param {() => number} [options.now] Defaults to `ctx.now()`
 * @param {number} [options.pollMs] How often a waiting `events.listing` part re-checks the backlog,
 *   defaults to `EVENTS_LISTING_PACE.pollMs` (20 ms)
 * @param {number} [options.maxQueuedParts] Per-connection cap on queued `events.listing` parts when
 *   a listing is already waiting on backpressure, defaults to `EVENTS_LISTING_PACE.MAX_QUEUED_PARTS`
 * @param {number} [options.maxQueuedBytes] Per-connection cap on queued `events.listing` bytes when
 *   a listing is already waiting on backpressure, defaults to `EVENTS_LISTING_PACE.MAX_QUEUED_BYTES`
 */
export function eventsModule({
  project,
  content = null,
  now,
  pollMs = EVENTS_LISTING_PACE.pollMs,
  maxQueuedParts = EVENTS_LISTING_PACE.MAX_QUEUED_PARTS,
  maxQueuedBytes = EVENTS_LISTING_PACE.MAX_QUEUED_BYTES,
} = {}) {
  if (!project || typeof project.publishToProject !== 'function') throw new TypeError('eventsModule: project must be a project module with publishToProject');
  const queuedPartsLimit = positive(maxQueuedParts, EVENTS_LISTING_PACE.MAX_QUEUED_PARTS);
  const queuedBytesLimit = positive(maxQueuedBytes, EVENTS_LISTING_PACE.MAX_QUEUED_BYTES);
  /** connId → principal */
  const principals = new Map();
  /** projectId → Map<eventId, record> (insertion order, drops earliest when exceeding limit) */
  const recent = new Map();
  /** connId → { queue: { message, bytes }[], queuedBytes: number, waiting: boolean, alive: boolean }: listing parts queued on this connection */
  const senders = new Map();
  const stats = { created: 0, completed: 0, texts: 0, details: 0, listings: 0, listingParts: 0, listingsRejected: 0 };

  const clock = (ctx) => (typeof now === 'function' ? now() : ctx.now());

  function reply(ctx, connId, message, reqId) {
    if (reqId !== undefined) message.reqId = reqId;
    if (ctx.send(connId, message) === false) {
      const sender = senders.get(connId);
      if (sender) {
        sender.alive = false;
        sender.queue.length = 0;
        sender.queuedBytes = 0;
      }
    }
  }

  function remember(projectId, eventId, patch) {
    let list = recent.get(projectId);
    if (!list) recent.set(projectId, (list = new Map()));
    const rec = { ...(list.get(eventId) ?? { eventId }), ...patch };
    list.delete(eventId);
    list.set(eventId, rec);
    while (list.size > EVENTS_LIMITS.KEEP) list.delete(list.keys().next().value);
    return rec;
  }

  function common(connId, msg) {
    const projectId = checkProjectId(msg.projectId);
    const eventId = checkEventId(msg.eventId);
    const session = checkSession(msg.session);
    const principal = principals.get(connId);
    if (principal?.role === 'render') throw new Refused('forbidden', 'Render node connections cannot send tool call events');
    return { projectId, eventId, actor: actorOf(principal, session) };
  }

  function broadcast(connId, projectId, event) {
    project.publishToProject(projectId, { type: 'events.event', ...event }, { except: connId });
  }

  function create(ctx, connId, msg, reqId) {
    const { projectId, eventId, actor } = common(connId, msg);
    if (typeof msg.tool !== 'string' || msg.tool.length < 1 || msg.tool.length > EVENTS_LIMITS.TOOL) bad(`tool must be a string of 1-${EVENTS_LIMITS.TOOL} characters`);
    const icon = optText(msg.icon, 'icon', EVENTS_LIMITS.ICON);
    const target = optText(msg.target, 'target', EVENTS_LIMITS.TARGET);
    const args = optText(msg.args, 'args', EVENTS_LIMITS.ARGS);
    const callId = optText(msg.callId, 'callId', EVENTS_LIMITS.CALL_ID);
    const at = clock(ctx);
    let detailKey = null;
    if (msg.detail !== undefined) {
      if (!content || typeof content.putFromModule !== 'function') throw new Refused('unsupported', 'No content store, cannot save event details');
      detailKey = eventDetailKey(projectId, eventId);
      try {
        content.putFromModule({ kind: 'event-detail', key: detailKey, body: msg.detail, actor });
      } catch (err) {
        if (err?.reason === 'too-large') throw new Refused('too-large', 'Event details exceed the content store limit');
        throw err;
      }
      stats.details += 1;
    }
    const call = callId ? { callId } : {};
    const event = { projectId, eventId, phase: 'create', tool: msg.tool, icon, target, args, detailKey, actor, at, ...call };
    remember(projectId, eventId, { tool: msg.tool, icon, target, args, detailKey, actor, createdAt: at, status: null, ...call });
    stats.created += 1;
    reply(ctx, connId, { type: 'events.ack', projectId, eventId, phase: 'create', detailKey }, reqId);
    broadcast(connId, projectId, event);
  }

  function complete(ctx, connId, msg, reqId) {
    const { projectId, eventId, actor } = common(connId, msg);
    if (!EVENT_STATUSES.includes(msg.status)) bad(`status must be one of ${EVENT_STATUSES.join(' / ')}`);
    const summary = optText(msg.summary, 'summary', EVENTS_LIMITS.SUMMARY);
    const callId = optText(msg.callId, 'callId', EVENTS_LIMITS.CALL_ID);
    const call = callId ? { callId } : {};
    let durationMs = null;
    if (msg.durationMs !== undefined && msg.durationMs !== null) {
      if (typeof msg.durationMs !== 'number' || !Number.isFinite(msg.durationMs) || msg.durationMs < 0) bad('durationMs must be a non-negative number');
      durationMs = msg.durationMs;
    }
    // When this call wrote to the project (c65-agent, lead session ruling): pass through this write's
    // `opId`, the landed `rev`, and the inverse operation `inverse`. The page AI panel "Undo this step"
    // uses this to submit the inverse operation under the page's own identity with `undoOf`. Omitted
    // for read tools and rejected writes
    const write = {};
    if (msg.opId !== undefined && msg.opId !== null) {
      if (typeof msg.opId !== 'string' || msg.opId.length < 1 || msg.opId.length > 128) bad('opId must be a string of 1-128 characters');
      write.opId = msg.opId;
    }
    if (msg.rev !== undefined && msg.rev !== null) {
      if (!Number.isSafeInteger(msg.rev) || msg.rev < 1) bad('rev must be a positive integer');
      write.rev = msg.rev;
    }
    if (msg.inverse !== undefined && msg.inverse !== null) {
      if (write.opId === undefined) bad('opId is required when inverse is present');
      if (!Array.isArray(msg.inverse)) bad('inverse must be an array of operations');
      if (Buffer.byteLength(JSON.stringify(msg.inverse), 'utf8') > EVENTS_LIMITS.INVERSE) bad(`inverse cannot exceed ${EVENTS_LIMITS.INVERSE} bytes when serialized`);
      write.inverse = msg.inverse;
    }
    // On completion, rewrite event-detail once (including result summary and above write info),
    // so the page gets everything at once when expanding this item
    let detailKey;
    if (msg.detail !== undefined) {
      if (!content || typeof content.putFromModule !== 'function') throw new Refused('unsupported', 'No content store, cannot save event details');
      detailKey = eventDetailKey(projectId, eventId);
      try {
        content.putFromModule({ kind: 'event-detail', key: detailKey, body: msg.detail, actor });
      } catch (err) {
        if (err?.reason === 'too-large') throw new Refused('too-large', 'Event details exceed the content store limit');
        throw err;
      }
      stats.details += 1;
    }
    const at = clock(ctx);
    remember(projectId, eventId, { status: msg.status, summary, durationMs, completedAt: at, completedBy: actor, ...call, ...write, ...(detailKey ? { detailKey } : {}) });
    stats.completed += 1;
    reply(ctx, connId, { type: 'events.ack', projectId, eventId, phase: 'complete', ...(detailKey ? { detailKey } : {}) }, reqId);
    broadcast(connId, projectId, { projectId, eventId, phase: 'complete', status: msg.status, summary, durationMs, actor, at, ...call, ...write, ...(detailKey ? { detailKey } : {}) });
  }

  function text(ctx, connId, msg, reqId) {
    const { projectId, eventId, actor } = common(connId, msg);
    if (typeof msg.text !== 'string' || msg.text.length > EVENTS_LIMITS.TEXT) bad(`text must be a string of at most ${EVENTS_LIMITS.TEXT} characters`);
    const at = clock(ctx);
    remember(projectId, eventId, { text: msg.text, actor, createdAt: at, completedAt: at, status: 'ok', tool: null });
    stats.texts += 1;
    reply(ctx, connId, { type: 'events.ack', projectId, eventId, phase: 'text' }, reqId);
    broadcast(connId, projectId, { projectId, eventId, phase: 'text', text: msg.text, actor, at });
  }

  const maxPendingOf = (ctx) => (Number.isFinite(ctx.maxPendingBytes) && ctx.maxPendingBytes > 0 ? ctx.maxPendingBytes : DEFAULT_MAX_PENDING_BYTES);
  const partBytesOf = (ctx) => Math.max(1024, Math.min(EVENTS_LISTING_PACE.PART_BYTES, Math.floor(maxPendingOf(ctx) / 4)));
  const wait = (ms) => new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

  /** Groups items in order into parts of at most `limit` serialized bytes; an item larger than that is a part of its own */
  function splitItems(items, limit) {
    const parts = [];
    let cur = [];
    let bytes = 0;
    for (const it of items) {
      const n = Buffer.byteLength(JSON.stringify(it), 'utf8') + 1;
      if (cur.length && bytes + n > limit) {
        parts.push({ items: cur, bytes });
        cur = [];
        bytes = 0;
      }
      cur.push(it);
      bytes += n;
    }
    if (cur.length || !parts.length) parts.push({ items: cur, bytes });
    return parts;
  }

  /**
   * Sends this connection's queued parts in order, each once its backlog is below half the limit;
   * while the backlog is low they go out at once (so a small listing is still answered in the same
   * turn, before replies to later messages), otherwise it re-checks after `pollMs`. Stops when the
   * connection disconnects or the core refuses a send.
   */
  function pump(ctx, connId, sender) {
    const limit = maxPendingOf(ctx);
    const pendingOf = typeof ctx.pendingBytes === 'function' ? (id) => ctx.pendingBytes(id) : () => 0;
    try {
      while (sender.alive && sender.queue.length) {
        if (pendingOf(connId) >= limit / 2) {
          sender.waiting = true;
          wait(pollMs).then(() => {
            sender.waiting = false;
            pump(ctx, connId, sender);
          });
          return;
        }
        const entry = sender.queue.shift();
        sender.queuedBytes = Math.max(0, sender.queuedBytes - entry.bytes);
        if (ctx.send(connId, entry.message) === false) {
          sender.alive = false;
          sender.queue.length = 0;
          sender.queuedBytes = 0;
          return;
        }
        stats.listingParts += 1;
      }
    } catch (err) {
      sender.queue.length = 0;
      sender.queuedBytes = 0;
      ctx.log?.('module.error', { module: EVENTS_MODULE, type: 'events.list', message: String(err?.message ?? err) });
    }
  }

  function list(ctx, connId, msg, reqId) {
    const projectId = checkProjectId(msg.projectId);
    let sender = senders.get(connId);
    if (sender && !sender.alive) return;
    if (sender && sender.queue.length > 0 && (sender.queue.length >= queuedPartsLimit || sender.queuedBytes >= queuedBytesLimit)) {
      stats.listingsRejected += 1;
      throw new Refused('busy', 'Too many queued event listings on this connection');
    }
    const items = [...(recent.get(projectId)?.values() ?? [])].map((r) => ({ ...r }));
    const parts = splitItems(items, partBytesOf(ctx));
    const envelopeBytes = Buffer.byteLength(
      JSON.stringify({
        type: 'events.listing',
        projectId,
        items: [],
        part: parts.length,
        parts: parts.length,
        ...(reqId !== undefined ? { reqId } : {}),
      }),
      'utf8',
    );
    let addedBytes = 0;
    const entries = parts.map(({ items: part, bytes }, i) => {
      const message = { type: 'events.listing', projectId, items: part, part: i, parts: parts.length };
      if (reqId !== undefined) message.reqId = reqId;
      const entryBytes = envelopeBytes + bytes;
      addedBytes += entryBytes;
      return { message, bytes: entryBytes };
    });
    if (
      sender &&
      sender.queue.length > 0 &&
      (sender.queue.length + entries.length > queuedPartsLimit || sender.queuedBytes + addedBytes > queuedBytesLimit)
    ) {
      stats.listingsRejected += 1;
      throw new Refused('busy', 'Too many queued event listings on this connection');
    }
    stats.listings += 1;
    if (!sender) senders.set(connId, (sender = { queue: [], queuedBytes: 0, waiting: false, alive: true }));
    sender.queue.push(...entries);
    sender.queuedBytes += addedBytes;
    if (!sender.waiting) pump(ctx, connId, sender);
  }

  const HANDLERS = { 'events.create': create, 'events.complete': complete, 'events.text': text, 'events.list': list };

  return {
    name: EVENTS_MODULE,
    types: ['events.'],

    connect(ctx, connId, principal) {
      principals.set(connId, { ...principal });
    },

    disconnect(ctx, connId) {
      principals.delete(connId);
      const sender = senders.get(connId);
      if (sender) {
        sender.alive = false;
        sender.queue.length = 0;
        sender.queuedBytes = 0;
        senders.delete(connId);
      }
    },

    handle(ctx, connId, msg) {
      const reqId = isReqId(msg.reqId) ? msg.reqId : undefined;
      const fn = HANDLERS[msg.type];
      if (!fn) return reply(ctx, connId, { type: 'error', reason: 'unsupported', detail: 'The events module does not support this message' }, reqId);
      try {
        fn(ctx, connId, msg, reqId);
      } catch (err) {
        if (err instanceof Refused) return reply(ctx, connId, { type: 'error', reason: err.reason, detail: err.message }, reqId);
        if (!(err instanceof BadMessage)) throw err;
        reply(ctx, connId, { type: 'error', reason: 'bad-message', detail: err.message }, reqId);
      }
    },

    describe() {
      let queuedParts = 0;
      let queuedBytes = 0;
      for (const s of senders.values()) {
        queuedParts += s.queue.length;
        queuedBytes += s.queuedBytes;
      }
      return { ...stats, projects: recent.size, queuedParts, queuedBytes };
    },
  };
}

export const createEventsModule = eventsModule;
export default eventsModule;
