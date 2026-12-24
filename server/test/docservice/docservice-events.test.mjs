/**
 * Tool invocation event module (C6.5 design draft `docs/plan/c65-design.md` section 7) and content
 * store write identity (section 10). Test cases DS-E1-DS-E6.
 * Run: node --test server/test/docservice-events.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { byType, wsClient } from '../_helpers/fake-ws-kit.mjs';
import { startStandalone, ask } from '../_helpers/fake-docservice-env.mjs';
import { projectModule } from '../../docservice/modules/project.mjs';
import { contentModule } from '../../docservice/modules/content.mjs';
import { eventsModule, eventDetailKey } from '../../docservice/modules/events.mjs';
import { createMemoryStore } from '../../docservice/store/index.mjs';

const T0 = 1_700_000_000_000;

function authByQuery(req) {
  const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
  const user = q.get('user') ?? 'u';
  const role = q.get('role');
  if (!role) return { userId: user, tenantId: 't-test' };
  const dev = q.get('dev') ?? 'dev-1';
  return { userId: `${user}@${dev}`, tenantId: 't-test', scope: 'member', deviceId: dev, role, conversation: q.get('conv') ? Number(q.get('conv')) : null };
}

async function start(t, { contentLimit } = {}) {
  const store = createMemoryStore();
  const clock = { t: T0 };
  const now = () => clock.t;
  const project = projectModule({ store, now });
  const content = contentModule({ store, now, ...(contentLimit ? { maxBodyBytes: contentLimit } : {}) });
  const events = eventsModule({ project, content, now });
  const env = await startStandalone({ modules: [project, content, events], now, authenticate: authByQuery });
  const clients = [];
  t.after(async () => {
    for (const c of clients) c.close();
    await env.cleanup();
  });
  const connect = async (query) => {
    const c = wsClient(`${env.url()}?${query}`);
    clients.push(c);
    await c.opened;
    return c;
  };
  return { ...env, store, clock, connect };
}

const open = (c, projectId = 'P') => ask(c, { type: 'project.open', projectId });

test('DS-E1 create event: the ack carries detailKey; subscribers of the project channel receive events.event (without the full parameters), while the sender and other projects receive nothing; the full parameters are in the content store event-detail', async (t) => {
  const env = await start(t);
  const agent = await env.connect('user=zoe&role=agent&conv=3');
  const page = await env.connect('user=zoe&role=page');
  const other = await env.connect('user=amy&role=page');
  await open(agent);
  await open(page);
  await open(other, 'Q');
  const detail = { clipId: 'c1', patch: { start: 1.5, text: 'Title' } };
  const ack = await ask(agent, {
    type: 'events.create', projectId: 'P', eventId: 'e-1', tool: 'set_clip', icon: 'edit', target: '/tracks/@t1/clips/@c1',
    args: 'start=1.5', detail, session: 'conv-3',
  });
  assert.deepEqual(ack, { type: 'events.ack', projectId: 'P', eventId: 'e-1', phase: 'create', detailKey: eventDetailKey('P', 'e-1'), reqId: ack.reqId });
  const ev = await page.next(byType('events.event'));
  assert.deepEqual(ev, {
    type: 'events.event', projectId: 'P', eventId: 'e-1', phase: 'create', tool: 'set_clip', icon: 'edit',
    target: '/tracks/@t1/clips/@c1', args: 'start=1.5', detailKey: 'P/e-1',
    actor: { userId: 'zoe@dev-1', deviceId: 'dev-1', role: 'agent', conversation: 3, session: 'conv-3' }, at: T0,
  });
  assert.deepEqual(await agent.quiet(byType('events.event'), 100), [], 'the sender does not receive its own broadcast');
  assert.deepEqual(await other.quiet(byType('events.event'), 100), [], 'other projects receive nothing');
  const item = await ask(page, { type: 'content.get', kind: 'event-detail', key: 'P/e-1' });
  assert.deepEqual(item.body, detail);
});

test('DS-E2 completion event and text reply: broadcasts complete / text; events.list merges by eventId', async (t) => {
  const env = await start(t);
  const agent = await env.connect('user=zoe&role=agent&conv=3');
  const page = await env.connect('user=zoe&role=page');
  await open(page);
  await ask(agent, { type: 'events.create', projectId: 'P', eventId: 'e-1', tool: 'add_clip' });
  await page.next(byType('events.event'));
  env.clock.t = T0 + 420;
  const ack = await ask(agent, { type: 'events.complete', projectId: 'P', eventId: 'e-1', status: 'ok', summary: 'Added 1 card', durationMs: 420 });
  assert.equal(ack.phase, 'complete');
  const done = await page.next(byType('events.event'));
  assert.deepEqual(
    { phase: done.phase, status: done.status, summary: done.summary, durationMs: done.durationMs, at: done.at },
    { phase: 'complete', status: 'ok', summary: 'Added 1 card', durationMs: 420, at: T0 + 420 },
  );
  await ask(agent, { type: 'events.text', projectId: 'P', eventId: 'm-1', text: 'Done.' });
  const txt = await page.next(byType('events.event'));
  assert.deepEqual({ phase: txt.phase, text: txt.text }, { phase: 'text', text: 'Done.' });
  const listing = await ask(page, { type: 'events.list', projectId: 'P' });
  assert.deepEqual(listing.items.map((i) => [i.eventId, i.tool, i.status, i.durationMs ?? null, i.text ?? null]), [
    ['e-1', 'add_clip', 'ok', 420, null],
    ['m-1', null, 'ok', null, 'Done.'],
  ]);
});

test('DS-E3 validation and rejection: a bad status / missing tool / bad eventId replies bad-message; details over the content store limit reply too-large and are not broadcast; a render node replies forbidden', async (t) => {
  const env = await start(t, { contentLimit: 1024 });
  const agent = await env.connect('user=zoe&role=agent&conv=3');
  const page = await env.connect('user=zoe&role=page');
  const node = await env.connect('user=n&role=render');
  await open(page);
  for (const m of [
    { type: 'events.complete', projectId: 'P', eventId: 'e', status: 'done' },
    { type: 'events.create', projectId: 'P', eventId: 'e' },
    { type: 'events.create', projectId: 'P', eventId: 'bad id', tool: 'x' },
    { type: 'events.text', projectId: 'P', eventId: 'e', text: 5 },
  ]) {
    const r = await ask(agent, m);
    assert.deepEqual({ type: r.type, reason: r.reason }, { type: 'error', reason: 'bad-message' }, JSON.stringify(m));
  }
  const big = await ask(agent, { type: 'events.create', projectId: 'P', eventId: 'e-big', tool: 'x', detail: 'y'.repeat(2048) });
  assert.deepEqual({ type: big.type, reason: big.reason }, { type: 'error', reason: 'too-large' });
  const f = await ask(node, { type: 'events.create', projectId: 'P', eventId: 'e-n', tool: 'x' });
  assert.deepEqual({ type: f.type, reason: f.reason }, { type: 'error', reason: 'forbidden' });
  assert.deepEqual(await page.quiet(byType('events.event'), 100), [], 'none of the rejected ones are broadcast');
  const item = await ask(page, { type: 'content.get', kind: 'event-detail', key: 'P/e-big' });
  assert.equal(item.missing, true);
});

test('DS-E4 (section 10) the actor in the content store and the project log is unified as { userId, deviceId, role, conversation, session }, and previousActor carries all of them too; the write identity of event details is the connection that sent the event', async (t) => {
  const env = await start(t);
  const agent = await env.connect('user=zoe&dev=d1&role=agent&conv=9');
  const page = await env.connect('user=zoe&dev=d1&role=page');
  await ask(page, { type: 'content.watch', kinds: ['card-source', 'event-detail'] });
  await ask(agent, { type: 'content.put', kind: 'card-source', key: 'k', body: 1, session: 'conv-9' });
  const c1 = await page.next(byType('content.changed'));
  await ask(page, { type: 'content.put', kind: 'card-source', key: 'k', body: 2, session: 'tab-1' });
  const agentActor = { userId: 'zoe@d1', deviceId: 'd1', role: 'agent', conversation: 9, session: 'conv-9' };
  const pageActor = { userId: 'zoe@d1', deviceId: 'd1', role: 'page', conversation: null, session: 'tab-1' };
  assert.deepEqual(c1.actor, agentActor);
  const c2 = await agent.quiet(byType('content.changed'), 100);
  assert.deepEqual(c2, [], 'agent is not watching');
  const rec = env.store.read('content/card-source');
  assert.deepEqual(rec.map((r) => r.actor), [agentActor, pageActor]);

  await ask(agent, { type: 'events.create', projectId: 'P', eventId: 'e-9', tool: 't', detail: { a: 1 }, session: 'conv-9' });
  const ch = await page.next((m) => m.type === 'content.changed' && m.kind === 'event-detail');
  assert.deepEqual({ key: ch.key, actor: ch.actor, previousActor: ch.previousActor }, { key: 'P/e-9', actor: agentActor, previousActor: null });
  await ask(page, { type: 'content.put', kind: 'event-detail', key: 'P/e-9', body: { a: 2 }, session: 'tab-1' });
  const ch2 = await page.next((m) => m.type === 'content.changed' && m.kind === 'event-detail');
  assert.deepEqual(ch2.previousActor, agentActor, 'previousActor carries all fields');
});

test('DS-E5 event broadcast only reuses the project channel: a connection that has not opened the project receives nothing, and neither does one after close', async (t) => {
  const env = await start(t);
  const agent = await env.connect('user=zoe&role=agent&conv=1');
  const page = await env.connect('user=zoe&role=page');
  await ask(agent, { type: 'events.create', projectId: 'P', eventId: 'e-0', tool: 'x' });
  assert.deepEqual(await page.quiet(byType('events.event'), 100), []);
  await open(page);
  await ask(agent, { type: 'events.create', projectId: 'P', eventId: 'e-1', tool: 'x' });
  assert.equal((await page.next(byType('events.event'))).eventId, 'e-1');
  await ask(page, { type: 'project.close', projectId: 'P' });
  await ask(agent, { type: 'events.create', projectId: 'P', eventId: 'e-2', tool: 'x' });
  assert.deepEqual(await page.quiet(byType('events.event'), 100), []);
});
