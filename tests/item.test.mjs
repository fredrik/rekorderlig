//! The comments reader, mounted on a thread half read.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mount } from './helpers/dom.mjs';

const comment = (id, depth) => ({ id, depth, author: `u${id}`, text: `says ${id}`, created_at: 0 });
const thread = {
  story: { id: 100, title: 'A thread', url: null, author: 'u1', points: 3, text: null, created_at: 0 },
  comments: [comment(1, 0), comment(2, 1), comment(3, 0), comment(4, 1), comment(5, 0)],
  reads: { read: [1, 2], folded: [], at: 3 }, stale: false, fetchedAt: 0,
};
const routes = { 'GET /api/thread': thread, 'POST /api/reads': { ok: true } };
const app = await mount({
  path: '/item',
  search: '?id=100',
  routes,
});
await new Promise((r) => setImmediate(r));
const { state } = await app.load('state.js');
const rows = () => app.node('#item-list').children;
const isRead = () => rows().filter((r) => r.classList.contains('read')).map((r) => state.item.comments[r.dataset.index].id);

/** Tell the thread's observer that a row came on screen, or went off the top. */
const screen = (i, isIntersecting, bottom = 0, height = 40) => globalThis.observers.at(-1).fn([
  { target: rows()[i], isIntersecting, boundingClientRect: { bottom, height } },
]);
let now = Date.now();
Date.now = () => now;

test('the thread opens where you left it, with what you read dimmed', () => {
  assert.equal(app.bootError, null);
  assert.equal(rows().length, 5);
  assert.deepEqual(isRead(), [1, 2]);
  assert.equal(globalThis.scrolledTo, rows()[2]);
  assert.equal(app.text('#item-next'), 'Next unread · 3');
  assert.equal(app.text('#tagline'), '2 / 5 read');
});

test('scrolling past a comment reads it, flicking past does not', () => {
  screen(2, true);
  now += 200;
  screen(2, false);
  assert.deepEqual(isRead(), [1, 2], 'a flick counted as reading');

  screen(2, true);
  now += 1500;
  screen(2, false, 900);
  assert.deepEqual(isRead(), [1, 2], 'leaving by the bottom of the screen is not reading');

  screen(2, true);
  now += 1500;
  screen(2, false, 0, 0);
  assert.deepEqual(isRead(), [1, 2], 'a hidden row was read by closing the view');

  screen(2, true);
  now += 1500;
  screen(3, true);
  screen(2, false);
  assert.deepEqual(isRead(), [1, 2, 3]);
  assert.equal(state.item.at, 4);
});

test('a comment dims in view, once its end reaches the middle of the screen', async () => {
  const { sweep } = await app.load('item.js');
  rows()[3].getBoundingClientRect = () => ({ bottom: 500 });
  now += 1500; // on screen since the last test
  sweep();
  assert.deepEqual(isRead(), [1, 2, 3], 'read before you got to the end of it');
  rows()[3].getBoundingClientRect = () => ({ bottom: 390 });
  sweep();
  assert.deepEqual(isRead(), [1, 2, 3, 4]);
});

test('a tap toggles read, and scrolling does not overrule it', async () => {
  const { sweep } = await app.load('item.js');
  const text = rows()[3].lastChild;
  const tap = (on = text) => text.fire('click', { target: on });
  tap({ closest: (sel) => sel === 'a' });
  assert.deepEqual(isRead(), [1, 2, 3, 4], 'following a link is not a tap');
  tap();
  sweep();
  assert.deepEqual(isRead(), [1, 2, 3]);
  tap();
  assert.deepEqual(isRead(), [1, 2, 3, 4]);
  rows()[0].lastChild.fire('click');
  assert.deepEqual(isRead(), [2, 3, 4]);
});

test('folding puts replies away and leaves read alone', () => {
  const before = isRead();
  rows()[2].firstChild.fire('click');
  assert.equal(rows()[3].hidden, true);
  assert.equal(rows()[4].hidden, false, 'the fold ran into the next thread');
  assert.ok(state.item.folded.has(3));
  rows()[2].firstChild.fire('click');
  assert.equal(rows()[3].hidden, false);
  assert.deepEqual(isRead(), before);
});

test('a newer copy is offered, and drawn only when asked for', async () => {
  thread.reads.folded = [1];
  const more = { ...thread, comments: [comment(9, 0), ...thread.comments], stale: false };
  state.item.loadedAt = 0;
  const { navigate } = await app.load('router.js');
  const asked = app.urls('/api/thread').length;
  const turn = () => new Promise((r) => setImmediate(r));
  // The kept copy answers the first request, HN the one behind it.
  Object.defineProperty(routes, 'GET /api/thread', {
    get: () => (app.urls('/api/thread').length === asked + 1 ? { ...thread, stale: true } : more),
  });
  navigate('/item?id=100');
  for (let i = 0; i < 5; i++) await turn();
  assert.ok(app.urls('/api/thread').at(-1).endsWith('&fresh=1'));
  assert.equal(rows()[1].hidden, true, 'a fold from last time is forgotten');
  assert.equal(rows().length, 5, 'the page moved under the reader');
  assert.equal(app.text('#item-fresh'), '1 new comment');
  state.item.at = 4;
  state.item.read.add(4); // read while HN was answering
  app.fire('#item-fresh', 'click');
  assert.equal(rows().length, 6);
  assert.equal(rows()[2].hidden, true, 'the redraw dropped the fold');
  assert.equal(globalThis.scrolledTo, rows()[4], 'the place was lost');
  assert.equal(app.node('#item-fresh').hidden, true);
  assert.ok(isRead().includes(4), 'what was read before the redraw is forgotten');
});

test('what was read is sent, in one batch, with the place', async () => {
  await new Promise((r) => { const t = setInterval(() => { if (app.urls('/api/reads').length) { clearInterval(t); r(); } }, 50); });
  const [sent, ...more] = app.requests.filter((r) => r.url === '/api/reads');
  assert.deepEqual(sent.body, { id: 100, read: [3, 4], unread: [1], folded: [], unfolded: [3], at: 4 });
  assert.equal(more.length, 0);
});
