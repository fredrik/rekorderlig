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
const fold = (i) => rows()[i].firstChild.firstChild.fire('click');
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

/** Sit still for a while, with the reading clock ticking. */
async function sit(seconds) {
  const { sweep } = await app.load('item.js');
  sweep();
  for (let t = 0; t < seconds * 2; t++) { now += 500; sweep(); }
}

test('a comment dims in view once there has been time to read it, end and all', async () => {
  rows()[3].getBoundingClientRect = () => ({ bottom: 900 });
  await sit(5);
  assert.deepEqual(isRead(), [1, 2, 3], 'read before you got to the end of it');
  rows()[3].getBoundingClientRect = () => ({ bottom: 700 });
  await sit(0.5);
  assert.deepEqual(isRead(), [1, 2, 3, 4]);
});

test('a tap toggles read, and a comment marked unread is read again in its own time', async () => {
  const text = rows()[3].lastChild;
  const tap = (on = text) => text.fire('click', { target: on });
  now += 5000; // the rail has faded since the last test
  tap({ closest: (sel) => sel === 'a' });
  assert.deepEqual(isRead(), [1, 2, 3, 4], 'following a link is not a tap');
  await sit(0);
  tap();
  await sit(0.5);
  assert.deepEqual(isRead(), [1, 2, 3], 'its clock did not start over');
  tap();
  assert.deepEqual(isRead(), [1, 2, 3, 4]);
  tap();
  await sit(1);
  assert.deepEqual(isRead(), [1, 2, 3, 4], 'the clock passed it by');
  rows()[0].lastChild.fire('click');
  assert.deepEqual(isRead(), [2, 3, 4]);
});

test('folding puts replies away and leaves read alone', () => {
  const before = isRead();
  fold(2);
  assert.equal(rows()[3].hidden, true);
  assert.equal(rows()[4].hidden, false, 'the fold ran into the next thread');
  assert.ok(state.item.folded.has(3));
  fold(2);
  assert.equal(rows()[3].hidden, false);
  assert.deepEqual(isRead(), before);
});

test('what a fold put away is not read by time or by scrolling past', async () => {
  const before = isRead();
  for (const i of [2, 3]) { state.item.read.delete(state.item.comments[i].id); rows()[i].classList.toggle('read', false); }
  const unread = isRead();
  fold(2);
  screen(2, true);
  screen(3, true);
  await sit(20);
  screen(2, false);
  screen(3, false);
  assert.deepEqual(isRead(), unread);
  fold(2);
  for (const i of [2, 3]) { state.item.read.add(state.item.comments[i].id); rows()[i].classList.toggle('read', true); }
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
  assert.deepEqual(sent.body, { id: 100, read: [3, 4], unread: [1], folded: [], unfolded: [3], ignored: [], unignored: [], at: 4 });
  assert.equal(more.length, 0);
});

test('a screenful is read one comment at a time, and n skips none of it', async () => {
  const { itemKeys: { n: readNext, d: toggleDebug } } = await app.load('item.js');
  const { navigate } = await app.load('router.js');
  const t = { ...thread, story: { ...thread.story, id: 200 },
    comments: [comment(21, 0), comment(22, 0), comment(23, 1), comment(24, 1), comment(25, 0)],
    reads: { read: [], folded: [], at: null } };
  Object.defineProperty(routes, 'GET /api/thread', { get: () => t });
  navigate('/item?id=200');
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  screen(0, true);
  for (const row of rows()) row.getBoundingClientRect = () => ({ bottom: 300 });
  readNext();
  assert.equal(globalThis.scrolledTo, rows()[1]);
  screen(0, false);
  for (const i of [1, 2, 3, 4]) screen(i, true);
  await sit(1); // two words take three quarters of a second
  assert.deepEqual(isRead(), [22], 'replies you had no time for are read');
  readNext();
  assert.equal(globalThis.scrolledTo, rows()[2], 'the first reply was skipped');
  screen(1, false);
  const tell = (type) => { for (const fn of globalThis.windowListeners[type]) fn(); };
  tell('blur');
  await sit(20);
  assert.deepEqual(isRead(), [22], 'the clock ran behind another window');
  tell('focus');
  toggleDebug();
  await sit(1);
  assert.deepEqual(isRead(), [22, 23]);
  assert.match(app.text('#item-debug'), /Now: u23\n2 words at 420 a minute\nSpent .*\nLeft /);
  await sit(2);
  assert.deepEqual(isRead(), [22, 23, 24, 25], 'sitting still did not read the screenful');
});

test('a tap on a rail still fading confirms it, since it still looks unread', () => {
  // The clock has only just read the last one.
  const tap = () => rows()[4].lastChild.fire('click', { target: { closest: () => null } });
  tap();
  assert.ok(isRead().includes(25), 'the tap took back what the clock had just read');
  tap();
  assert.ok(!isRead().includes(25), 'a second tap is a toggle');
});

/** Open a small tree: 31 > 32 > 33, 34 beside 32, and another branch at 35. */
async function openTree(id, reads = {}) {
  const { navigate } = await app.load('router.js');
  const t = { ...thread, story: { ...thread.story, id },
    comments: [comment(31, 0), comment(32, 1), comment(33, 2), comment(34, 1), comment(35, 0)],
    reads: { read: [], folded: [], ignored: [], at: null, ...reads } };
  Object.defineProperty(routes, 'GET /api/thread', { get: () => t });
  navigate(`/item?id=${id}`);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  return (await app.load('item.js')).itemKeys;
}
const hidden = () => rows().filter((r) => r.hidden).map((r) => state.item.comments[r.dataset.index].id);
const line = (i) => rows()[i].firstChild.children[4].textContent;

test('not interested closes a comment for good, and said again it widens', async () => {
  const keys = await openTree(300);
  screen(2, true); // 33 is at the top of the screen
  keys.x();
  assert.deepEqual([...state.item.ignored], [33]);
  assert.equal(app.text('#item-next'), 'Next unread · 4');
  keys.x();
  assert.deepEqual([...state.item.ignored], [32], 'it did not widen, or left the first one behind');
  assert.deepEqual(hidden(), [33]);
  assert.equal(line(1), '1 reply, not interested');
  assert.equal(app.text('#item-next'), 'Next unread · 3');
  fold(1);
  assert.deepEqual([...state.item.ignored], []);
  assert.deepEqual(hidden(), [], 'opening it again did not show everything');
});

test('a fold keeps its unread, and Next goes there last', async () => {
  const keys = await openTree(301, { read: [31, 35], folded: [31] });
  assert.equal(line(0), '3 replies, 3 unread');
  assert.ok(rows()[0].classList.contains('unread-under'));
  assert.equal(app.text('#item-next'), 'Next unread · 3');
  state.item.read.delete(35);
  screen(0, true);
  keys.n();
  assert.equal(globalThis.scrolledTo, rows()[4], 'went into a fold with something open left to read');
  state.item.read.add(35);
  keys.n();
  assert.equal(globalThis.scrolledTo, rows()[1]);
  assert.deepEqual(hidden(), []);
});

test('replies that come later under an ignored comment are never unread', async () => {
  await openTree(302, { read: [31, 34, 35], ignored: [32] });
  assert.equal(app.node('#item-next').hidden, true);
  assert.deepEqual(hidden(), [33]);
});

test('peeking shows the parent in place, then climbs', async () => {
  const keys = await openTree(303);
  screen(2, true);
  const card = () => rows()[2].children.find((c) => c.className === 'peek')?.children[0].children[0].textContent;
  const before = globalThis.scrolledTo;
  keys.p();
  assert.equal(card(), 'u32');
  keys.p();
  assert.equal(card(), 'u31');
  keys.p();
  assert.equal(card(), undefined, 'there is nothing above a top-level comment');
  assert.equal(globalThis.scrolledTo, before, 'the page moved');
});

test('j and k go from branch to branch', async () => {
  const keys = await openTree(304);
  screen(2, true);
  keys.k();
  assert.equal(globalThis.scrolledTo, rows()[0], 'k goes to the top of the branch first');
  keys.j();
  assert.equal(globalThis.scrolledTo, rows()[4]);
});
