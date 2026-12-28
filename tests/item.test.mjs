//! The comments reader, mounted on a thread half read.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mount } from './helpers/dom.mjs';

const comment = (id, depth) => ({ id, depth, author: `u${id}`, text: `says ${id}`, created_at: 0 });
const app = await mount({
  path: '/item',
  search: '?id=100',
  routes: {
    'GET /api/thread': {
      story: { id: 100, title: 'A thread', url: null, author: 'u1', points: 3, text: null, created_at: 0 },
      comments: [comment(1, 0), comment(2, 1), comment(3, 0), comment(4, 1), comment(5, 0)],
      reads: { read: [1, 2], at: 3 }, stale: false, fetchedAt: 0,
    },
    'POST /api/reads': { ok: true },
  },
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

test('folding a comment is being done with everything under it', () => {
  rows()[2].firstChild.fire('click');
  assert.equal(rows()[3].hidden, true);
  assert.equal(rows()[4].hidden, false, 'the fold ran into the next thread');
  assert.deepEqual(isRead(), [1, 2, 3, 4]);
  rows()[2].firstChild.fire('click');
  assert.equal(rows()[3].hidden, false);
});

test('what was read is sent, in one batch, with the place', async () => {
  await new Promise((r) => { const t = setInterval(() => { if (app.urls('/api/reads').length) { clearInterval(t); r(); } }, 50); });
  const [sent, ...more] = app.requests.filter((r) => r.url === '/api/reads');
  assert.deepEqual(sent.body, { id: 100, read: [3, 4], at: 4 });
  assert.equal(more.length, 0);
});
