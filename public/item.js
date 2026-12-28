/* The comments reader, at `/item?id=` — Hacker News' own path, so a thread
   there opens here with only the host swapped. One flat, indented list; what
   you have read is dimmed and remembered, and a thread opens where you left
   it. The rules for "read" are in docs/design/reader.md. */

import { register } from './registry.js';
import { renderTagline } from './chrome.js';
import { $, api, el } from './dom.js';
import { ago, plural, readerHref } from './format.js';
import { nextUnread, resumeAt, subtreeEnd } from './reading.js';
import { state } from './state.js';

// How long a comment must have been on screen for scrolling past it to count
// as reading it. A flick through the page shows each one for a few tenths.
const DWELL_MS = 1000;

// The sticky header covers this much; a comment above the line is gone. The
// scroll margin in styles.css is a little smaller, so that a comment scrolled
// to is over the line together with everything before it.
const TOP_LINE = 64;

// Reading is saved in small batches: often enough that a killed tab loses a
// few seconds at most, seldom enough not to be a request per comment.
const SAVE_MS = 2000;
const RETRY_MS = 10_000;

// Leaving a thread and coming back within this keeps the page as it was,
// folds and all, without a request.
const KEEP_MS = 5 * 60_000;

/** The nodes on screen, by index; `rows[i]` belongs to `comments[i]`. */
let rows = [];
let observer = null;
/** Index → when it came on screen. */
const visible = new Map();

/**
 * What the server has not been told yet, per thread, so opening another
 * thread (or a failed save) drops nothing.
 */
const unsaved = new Map();
let saveTimer = null;

function queueSave(ids, at) {
  const t = state.item;
  const batch = unsaved.get(t.id) ?? { read: new Set(), at: null };
  for (const id of ids) batch.read.add(id);
  if (at != null) batch.at = at;
  unsaved.set(t.id, batch);
  saveTimer ??= setTimeout(save, SAVE_MS);
}

async function save() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const batches = [...unsaved];
  unsaved.clear();
  let failed = false;
  await Promise.all(batches.map(async ([id, batch]) => {
    try {
      // keepalive: this also runs as the page is being closed.
      await api('/api/reads', {
        method: 'POST', keepalive: true, body: { id, read: [...batch.read], at: batch.at },
      });
    } catch {
      failed = true;
      const since = unsaved.get(id);
      unsaved.set(id, {
        read: new Set([...batch.read, ...(since?.read ?? [])]),
        at: since?.at ?? batch.at,
      });
    }
  }));
  if (failed) saveTimer ??= setTimeout(save, RETRY_MS);
  if (state.item.unsaved !== failed) {
    state.item.unsaved = failed;
    paintProgress();
  }
}

const flush = () => { if (unsaved.size) save(); };
document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
window.addEventListener('pagehide', flush);

function paintProgress() {
  const t = state.item;
  const left = t.comments.filter((c) => !t.read.has(c.id)).length;
  const btn = $('#item-next');
  btn.hidden = left === 0;
  btn.textContent = `Next unread · ${left}`;
  if (state.view === 'item') renderTagline();
}

function markRead(indexes) {
  const t = state.item;
  const fresh = indexes.filter((i) => !t.read.has(t.comments[i].id));
  if (!fresh.length) return;
  for (const i of fresh) {
    t.read.add(t.comments[i].id);
    rows[i].classList.add('read');
  }
  queueSave(fresh.map((i) => t.comments[i].id));
  paintProgress();
}

const topIndex = () => (visible.size ? Math.min(...visible.keys()) : -1);

function onScroll(entries) {
  const now = Date.now();
  const passed = [];
  for (const e of entries) {
    const i = Number(e.target.dataset.index);
    if (e.isIntersecting) {
      if (!visible.has(i)) visible.set(i, now);
      continue;
    }
    const since = visible.get(i);
    visible.delete(i);
    // A folded or hidden row leaves the screen too, with no box at all; only
    // one that went over the top has been read past.
    const box = e.boundingClientRect;
    if (since != null && box.height > 0 && box.bottom <= TOP_LINE && now - since >= DWELL_MS) passed.push(i);
  }
  markRead(passed);
  const at = state.item.comments[topIndex()]?.id;
  if (at != null && at !== state.item.at) {
    state.item.at = at;
    queueSave([], at);
  }
}

// The last screenful can never be scrolled past. Resting at the end of the
// thread reads what is on screen.
let endTimer = null;
new IntersectionObserver((entries) => {
  clearTimeout(endTimer);
  if (!entries.at(-1).isIntersecting) return;
  endTimer = setTimeout(() => {
    if (state.view === 'item' && !document.hidden) markRead([...visible.keys()]);
  }, DWELL_MS);
}).observe($('#item-end'));

function goTo(i) {
  // A comment inside a fold is unfolded first, or there is nothing to go to.
  for (let j = i; rows[i].hidden && j >= 0; j--) {
    if (rows[j].classList.contains('folded') && subtreeEnd(state.item.comments, j) > i) toggleFold(j);
  }
  rows[i].scrollIntoView();
}

/** The Next button, and `n`. */
export function readNext() {
  const i = nextUnread(state.item.comments, state.item.read, topIndex());
  if (i >= 0) goTo(i);
}

/** Folding a comment puts its whole subtree away: done with, so read. */
function toggleFold(i) {
  const { comments } = state.item;
  const end = subtreeEnd(comments, i);
  const folding = !rows[i].classList.contains('folded');
  rows[i].classList.toggle('folded', folding);
  const head = rows[i].firstChild;
  head.setAttribute('aria-expanded', String(!folding));
  head.lastChild.textContent = folding && end > i + 1 ? `+${end - i - 1}` : '';
  for (let j = i + 1; j < end; j++) {
    rows[j].hidden = folding;
    // Unfolding leaves the folds inside it as they were.
    if (!folding && rows[j].classList.contains('folded')) j = subtreeEnd(comments, j) - 1;
  }
  if (folding) markRead([...Array(end - i).keys()].map((k) => i + k));
}

const KEPT_TAGS = new Set(['P', 'I', 'PRE', 'CODE', 'A']);

/**
 * HN's HTML, rebuilt from the five tags HN writes. The text is a stranger's,
 * so nothing is passed through: an unknown tag leaves only its contents, and
 * of the attributes only an http(s) link survives.
 */
function prose(html) {
  const copy = (from) => [...from.childNodes].map((n) => {
    if (n.nodeType === 3) return n.textContent;
    if (n.nodeType !== 1) return '';
    const node = KEPT_TAGS.has(n.tagName)
      ? document.createElement(n.tagName) : document.createDocumentFragment();
    if (n.tagName === 'A' && /^https?:/i.test(n.getAttribute('href') ?? '')) {
      const href = readerHref(n.getAttribute('href'));
      Object.assign(node, href.startsWith('/') ? { href } : { href, target: '_blank', rel: 'noreferrer' });
    }
    node.append(...copy(n));
    return node;
  });
  return copy(new DOMParser().parseFromString(html, 'text/html').body);
}

function renderComment(c, i) {
  const head = el('button', { type: 'button', className: 'comment-head' }, [
    el('b', { className: c.author && c.author === state.item.story.author ? 'op' : '' }, c.author ?? 'deleted'),
    el('span', {}, ago(c.created_at)),
    el('span', { className: 'fold-count' }, ''),
  ]);
  head.setAttribute('aria-expanded', 'true');
  head.addEventListener('click', () => toggleFold(i));
  const row = el('li', { className: 'comment', dataset: { index: i } }, [
    head,
    el('div', { className: 'prose' }, c.text == null ? 'This comment was deleted.' : prose(c.text)),
  ]);
  row.classList.toggle('read', state.item.read.has(c.id));
  row.classList.toggle('top', c.depth === 0);
  row.style.setProperty('--depth', c.depth);
  return row;
}

function renderHead(story) {
  const hn = `https://news.ycombinator.com/item?id=${story.id}`;
  $('#item-head').replaceChildren(
    // A text post is this page, so its title leads nowhere else.
    story.url
      ? el('a', { className: 'item-title', href: story.url, target: '_blank', rel: 'noreferrer' }, story.title)
      : el('span', { className: 'item-title' }, story.title),
    el('div', { className: 'story-sub' }, [
      el('span', {}, plural(story.points, 'point')),
      el('span', {}, `by ${story.author ?? 'nobody'}`),
      el('span', {}, ago(story.created_at)),
      el('a', { href: hn, target: '_blank', rel: 'noreferrer' }, 'Original on Hacker News'),
    ]),
    ...(story.text ? [el('div', { className: 'prose' }, prose(story.text))] : []),
  );
}

function clear(message) {
  observer?.disconnect();
  visible.clear();
  rows = [];
  Object.assign(state.item, { story: null, comments: [], read: new Set(), at: null, loadedAt: 0 });
  $('#item-head').replaceChildren();
  $('#item-list').replaceChildren();
  $('#item-note').textContent = message;
  paintProgress();
}

async function open() {
  const t = state.item;
  const ticket = ++t.ticket;
  history.scrollRestoration = 'manual'; // the place is ours to restore
  if (!t.id) { clear('Open a thread from the feed, or put a Hacker News id in the address: /item?id=…'); return; }
  if (t.story?.id === t.id && Date.now() - t.loadedAt < KEEP_MS) {
    const i = t.comments.findIndex((c) => c.id === t.at);
    if (i > 0) goTo(i); else scrollTo(0, 0);
    return;
  }
  clear('Loading…');
  scrollTo(0, 0);
  const asked = t.id;
  try {
    // Whatever is still unsaved goes first, or the answer would lack it.
    if (unsaved.size) await save();
    const data = await api(`/api/thread?id=${asked}`);
    if (ticket !== t.ticket || state.view !== 'item') return;
    // A comment's id opens its thread, at that comment.
    const id = data.story.id;
    if (id !== asked) history.replaceState(null, '', `/item?id=${id}`);
    Object.assign(t, {
      id, story: data.story, comments: data.comments, read: new Set(data.reads.read), loadedAt: Date.now(),
    });
    for (const c of unsaved.get(id)?.read ?? []) t.read.add(c);
    $('#item-note').textContent = data.stale
      ? `Hacker News did not answer. This is the thread as it was ${ago(data.fetchedAt)}.`
      : data.comments.length ? '' : 'Nobody has commented yet.';
    renderHead(data.story);
    rows = data.comments.map(renderComment);
    $('#item-list').replaceChildren(...rows);
    paintProgress();
    const i = resumeAt(t.comments, t.read, id === asked ? data.reads.at : asked);
    t.at = t.comments[i]?.id ?? null;
    if (i > 0) goTo(i);
    observer = new IntersectionObserver(onScroll, { rootMargin: `-${TOP_LINE}px 0px 0px 0px` });
    for (const row of rows) observer.observe(row);
  } catch (err) {
    if (ticket === t.ticket) clear(err.message);
  }
}

$('#item-next').addEventListener('click', readNext);

register('item', {
  show: open,
  url: () => (state.item.id ? `/item?id=${state.item.id}` : '/item'),
  adopt: (search) => {
    const id = Number(new URLSearchParams(search).get('id'));
    state.item.id = Number.isSafeInteger(id) && id > 0 ? id : null;
  },
});
