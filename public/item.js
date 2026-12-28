/* The comments reader, at `/item?id=` — Hacker News' own path, so a thread
   there opens here with only the host swapped. One flat, indented list; what
   you have read is marked and remembered, and a thread opens where you left
   it. The rules for "read" are in docs/design/reader.md. */

import { register } from './registry.js';
import { renderTagline } from './chrome.js';
import { $, api, el } from './dom.js';
import { ago, plural, readerHref } from './format.js';
import {
  branchOf, nextUnread, parentOf, readingMs, resumeAt, settled, subtreeEnd, WORDS_PER_MINUTE, wordCount,
} from './reading.js';
import { state } from './state.js';

// How long a comment must have been on screen for scrolling past it to count as
// reading. A flick through the page shows each one for a few tenths.
const DWELL_MS = 1000;

// The sticky header and the branch bar cover this much; a comment above the line is gone. The
// scroll margin in styles.css is a little smaller, so that a comment scrolled
// to is over the line together with everything before it.
const TOP_LINE = 96;

// The tab bar covers about this much; a comment ending under it is not all shown.
const TAB_BAR = 64;

// How often the reading clock ticks. A late tick (a sleeping laptop, a busy
// page) counts for no more than TICK_MAX_MS of reading.
const SWEEP_MS = 400;
const TICK_MAX_MS = 1000;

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

/** Comment id → when time or scrolling read it, for as long as its rail takes to fade. */
const fadingSince = new Map();
// The wait and the fade of `.comment.read` in styles.css, together.
const FADE_MS = 2800;

/** Comment id → how long the reading clock has stood on it. */
const spent = new Map();

/**
 * What the server has not been told yet, per thread, so opening another
 * thread (or a failed save) drops nothing.
 */
const unsaved = new Map();
let saveTimer = null;

/** `marks` is [id, read?] pairs, `folds` [id, folded?], `ignores` [id, ignored?]; the last word wins. */
function queueSave({ marks = [], folds = [], ignores = [], at = null }) {
  const t = state.item;
  const batch = unsaved.get(t.id) ?? { marks: new Map(), folds: new Map(), ignores: new Map(), at: null };
  for (const [id, read] of marks) batch.marks.set(id, read);
  for (const [id, folded] of folds) batch.folds.set(id, folded);
  for (const [id, ignored] of ignores) batch.ignores.set(id, ignored);
  if (at != null) batch.at = at;
  unsaved.set(t.id, batch);
  saveTimer ??= setTimeout(save, SAVE_MS);
}

const only = (changes, value) => [...changes].filter(([, v]) => v === value).map(([id]) => id);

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
        method: 'POST', keepalive: true, body: {
          id,
          read: only(batch.marks, true), unread: only(batch.marks, false),
          folded: only(batch.folds, true), unfolded: only(batch.folds, false),
          ignored: only(batch.ignores, true), unignored: only(batch.ignores, false),
          at: batch.at,
        },
      });
    } catch {
      failed = true;
      const since = unsaved.get(id);
      unsaved.set(id, {
        marks: new Map([...batch.marks, ...(since?.marks ?? [])]),
        folds: new Map([...batch.folds, ...(since?.folds ?? [])]),
        ignores: new Map([...batch.ignores, ...(since?.ignores ?? [])]),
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
  const done = settled(t.comments, t.read, t.ignored);
  const left = t.comments.filter((c) => !done.has(c.id)).length;
  const btn = $('#item-next');
  btn.hidden = left === 0;
  btn.textContent = `Next unread · ${left}`;
  if (state.view === 'item') renderTagline();
  paintBranch();
}

function mark(indexes, read) {
  const t = state.item;
  const changed = indexes.filter((i) => t.read.has(t.comments[i].id) !== read);
  if (!changed.length) return;
  for (const i of changed) {
    const { id } = t.comments[i];
    if (read) t.read.add(id); else t.read.delete(id);
    rows[i].classList.toggle('read', read);
  }
  queueSave({ marks: changed.map((i) => [t.comments[i].id, read]) });
  paintProgress();
}

/** Whether time and scrolling may read a comment: not what a fold put away. */
const readable = (i) => !rows[i].hidden && !rows[i].classList.contains('folded');
function markRead(indexes, by) {
  const { comments, read } = state.item;
  const now = indexes.filter((i) => readable(i) && !read.has(comments[i].id));
  for (const i of now) {
    fadingSince.set(comments[i].id, Date.now());
    rows[i].classList.remove('by-hand');
  }
  if (now.length) lastMarked = [comments[now.at(-1)].author, by];
  mark(now, true);
}

/**
 * A tap answers what you see. While the rail is still fading a comment looks
 * unread, so a tap then means "read", not "take that back". Marked unread, it
 * starts over: the clock reads it again like any other.
 */
function toggleRead(i) {
  const { id } = state.item.comments[i];
  const fading = Date.now() - (fadingSince.get(id) ?? 0) < FADE_MS;
  fadingSince.delete(id);
  spent.delete(id);
  if (visible.has(i)) visible.set(i, Date.now());
  rows[i].classList.add('by-hand');
  mark([i], fading || !state.item.read.has(id));
}

// The click that brings the window back is not a tap on what lies under it.
const REFOCUS_MS = 300;
let focusedAt = 0;
// A window behind another still counts as visible, so being away is told by
// focus. From the events, not `document.hasFocus()`, which is also false on a
// page just opened from the address bar.
let away = false;
window.addEventListener('focus', () => { focusedAt = Date.now(); away = false; });
window.addEventListener('blur', () => { away = true; });

/**
 * The reading clock. It stands on one comment at a time, the first unread one
 * on screen, for as long as its words take, and then moves to the next. One
 * at a time, because you read that way: several clocks at once would mark the
 * replies under a comment while you are still on it.
 */
let sweepTimer = null;
let lastSweep = 0;
export function sweep() {
  clearTimeout(sweepTimer);
  sweepTimer = setTimeout(sweep, SWEEP_MS);
  const now = Date.now();
  const tick = Math.min(now - lastSweep, TICK_MAX_MS);
  lastSweep = now;
  if (state.view !== 'item' || document.hidden) return;
  paintBranch();
  const { comments, read } = state.item;
  const waiting = [...visible.keys()].sort((a, b) => a - b).filter((j) => !read.has(comments[j].id) && readable(j));
  const [i] = waiting;
  if (i == null || away) { paintClock(waiting, true); return; }
  const { id, text } = comments[i];
  spent.set(id, (spent.get(id) ?? 0) + tick);
  // Not before its end has been on screen, however long you stay.
  const endShown = rows[i].getBoundingClientRect().bottom <= innerHeight - TAB_BAR;
  paintClock(waiting, endShown);
  if (spent.get(id) >= readingMs(text) && endShown) markRead([i], 'the clock');
}

/* What the reading clock is doing, in the right margin. `d` shows and hides
   it, on this device. For finding the right pace, not for reading. */
const DEBUG_KEY = 'rk_reader_debug';
$('#item-debug').hidden = localStorage.getItem(DEBUG_KEY) !== '1';
/** Who wrote the last comment read without you tapping it, and what read it. */
let lastMarked = null;

function toggleDebug() {
  const panel = $('#item-debug');
  panel.hidden = !panel.hidden;
  localStorage.setItem(DEBUG_KEY, panel.hidden ? '0' : '1');
}

function paintClock(waiting, endShown) {
  const panel = $('#item-debug');
  if (panel.hidden) return;
  const { comments } = state.item;
  const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
  const name = (i) => comments[i]?.author ?? 'deleted';
  const left = (i) => Math.max(0, readingMs(comments[i].text) - (spent.get(comments[i].id) ?? 0));
  const [i, ...after] = waiting;
  const lines = away ? ['Paused: this window is not in front', ''] : [];
  lines.push(...(i == null ? ['Nothing on screen for the clock'] : [
    `Now: ${name(i)}`,
    `${wordCount(comments[i].text)} words at ${WORDS_PER_MINUTE} a minute`,
    `Spent ${secs(spent.get(comments[i].id) ?? 0)} of ${secs(readingMs(comments[i].text))}`,
    `Left ${secs(left(i))}`,
    ...(endShown ? [] : ['Waits for its end to be on screen']),
    '',
    ...after.map((j) => `${name(j)}: ${wordCount(comments[j].text)} words, ${secs(left(j))}`),
    `Whole screen: ${secs(waiting.reduce((sum, j) => sum + left(j), 0))}`,
  ]));
  if (lastMarked) lines.push('', `Last read: ${lastMarked[0] ?? 'deleted'}, by ${lastMarked[1]}`);
  panel.textContent = lines.join('\n');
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
  markRead(passed, 'scrolling past');
  const at = state.item.comments[topIndex()]?.id;
  if (at != null && at !== state.item.at) {
    state.item.at = at;
    queueSave({ at });
  }
  paintBranch();
}

function goTo(i) {
  // A comment put away is opened up to first, or there is nothing to go to.
  for (let j = i; rows[i].hidden && j >= 0; j--) {
    if (closed(j) && subtreeEnd(state.item.comments, j) > i) reopen(j);
  }
  rows[i].scrollIntoView();
}

/** The Next button, and `n`: what is in the open first, then what is folded away. */
function readNext() {
  const { comments, read, folded, ignored } = state.item;
  const done = settled(comments, read, ignored);
  const from = topIndex();
  let i = nextUnread(comments, settled(comments, done, folded), from);
  if (i < 0) i = nextUnread(comments, done, from);
  if (i >= 0) goTo(i);
}

/* Two ways to put a comment and its replies away. Folding says nothing about
   them: what is unread stays unread, and so do replies that come later. Not
   interested is done with it, later replies included. */

const closed = (i) => state.item.folded.has(state.item.comments[i].id) || state.item.ignored.has(state.item.comments[i].id);

/** Set one of the two, `folded` or `ignored`, on a comment. */
function put(kind, i, on) {
  const { id } = state.item.comments[i];
  if (state.item[kind].has(id) === on) return;
  if (on) state.item[kind].add(id); else state.item[kind].delete(id);
  queueSave({ [kind === 'folded' ? 'folds' : 'ignores']: [[id, on]] });
}

function reopen(i) {
  put('folded', i, false);
  put('ignored', i, false);
  paintClosed(i);
  paintProgress();
}

/** Close a comment. Its one line left stays on screen, what comes next right under it. */
function close(kind, i) {
  closePeek();
  put(kind, i, true);
  paintClosed(i);
  paintProgress();
  if (rows[i].getBoundingClientRect().top < TOP_LINE) goTo(i);
}

const toggleFold = (i) => (closed(i) ? reopen(i) : close('folded', i));

/**
 * Not interested in a comment, nor in anything under it. Said again of one
 * already closed that way, it widens to the comment that one answers: a topic
 * has usually drifted a few levels before you have had enough of it.
 */
function ignore(i) {
  const { comments, ignored } = state.item;
  if (!ignored.has(comments[i].id)) { close('ignored', i); return; }
  const wider = parentOf(comments, i);
  if (wider < 0) return;
  // One decision, moved: opening the wider one again shows all of it.
  reopen(i);
  close('ignored', wider);
}

function paintClosed(i) {
  const { comments, read, ignored } = state.item;
  const end = subtreeEnd(comments, i);
  const shut = closed(i);
  const off = ignored.has(comments[i].id);
  const done = settled(comments, read, ignored);
  const unread = comments.slice(i + 1, end).filter((c) => !done.has(c.id)).length;
  const row = rows[i];
  row.classList.toggle('folded', shut);
  row.classList.toggle('ignored', off);
  row.classList.toggle('unread-under', shut && unread > 0);
  const [sign, , , , count, no] = row.firstChild.children;
  sign.textContent = shut ? '[+]' : '[−]';
  sign.setAttribute('aria-expanded', String(!shut));
  count.textContent = !shut ? '' : [
    ...(end > i + 1 ? [end - i - 1 === 1 ? '1 reply' : `${end - i - 1} replies`] : []),
    ...(off ? ['not interested'] : unread ? [`${unread} unread`] : []),
  ].join(', ');
  no.textContent = off ? 'Close more' : '×';
  no.hidden = off && comments[i].depth === 0;
  for (let j = i + 1; j < end; j++) {
    rows[j].hidden = shut;
    // Opening leaves what is closed inside it as it was.
    if (!shut && closed(j)) j = subtreeEnd(comments, j) - 1;
  }
}

/* The branch bar: a branch is one top-level comment and everything under it,
   and while you are inside one the bar says whose it is and how far you are. */

let branch = -1;

function paintBranch() {
  const { comments, read, ignored } = state.item;
  const top = topIndex();
  branch = top < 0 ? -1 : branchOf(comments, top);
  const end = branch < 0 ? 0 : subtreeEnd(comments, branch);
  const inside = branch >= 0 && end > branch + 1 && !closed(branch)
    && rows[branch].getBoundingClientRect().top < TOP_LINE;
  $('#item-branch').hidden = !inside;
  if (!inside) return;
  const all = comments.slice(branch, end);
  const done = settled(comments, read, ignored);
  $('#branch-top').textContent = `↑ ${comments[branch].author ?? 'deleted'}`;
  $('#branch-count').textContent = `${all.filter((c) => done.has(c.id)).length} / ${all.length} done`;
}

$('#branch-fold').addEventListener('click', () => close('folded', branch));
$('#branch-top').addEventListener('click', () => goTo(branch));
$('#branch-ignore').addEventListener('click', () => close('ignored', branch));

/** To the next branch, or back to the top of this one and then the one before. */
function stepBranch(forward) {
  const { comments, ignored } = state.item;
  const from = Math.max(0, topIndex());
  if (!comments.length) return;
  const roots = comments.flatMap((c, i) => (c.depth === 0 && !ignored.has(c.id) ? [i] : []));
  const to = forward ? roots.find((i) => i > from) : roots.findLast((i) => i < from);
  if (to != null) goTo(to);
}

/* Peeking at what a comment answers: a card under its name line, so the line
   stays where it is and nothing is covered. One at a time. */

/** `{ i, shown }`: the card is on comment `i`, and shows comment `shown`. */
let peek = null;

function closePeek() {
  if (!peek) return false;
  const { i } = peek;
  peek = null;
  rows[i].replaceChildren(rows[i].firstChild, rows[i].lastChild);
  return true;
}

function showPeek(i, shown) {
  const { comments } = state.item;
  const up = parentOf(comments, shown);
  closePeek();
  peek = { i, shown };
  const button = (label, act) => {
    const b = el('button', { type: 'button' }, label);
    b.addEventListener('click', act);
    return b;
  };
  const c = comments[shown];
  rows[i].replaceChildren(rows[i].firstChild, el('div', { className: 'peek' }, [
    el('div', { className: 'peek-head' }, [
      el('b', {}, c.author ?? 'deleted'),
      ...(up >= 0 ? [button(`↑ ${comments[up].author ?? 'deleted'}`, () => showPeek(i, up))] : []),
      button('Go there', () => { closePeek(); goTo(shown); }),
      button('Close', closePeek),
    ]),
    el('div', { className: 'peek-text prose' }, c.text == null ? 'This comment was deleted.' : prose(c.text)),
  ]), rows[i].lastChild);
}

/** The name in "↑ name": opens the card, or puts it away. */
function togglePeek(i) {
  if (peek?.i === i) closePeek(); else showPeek(i, parentOf(state.item.comments, i));
}

/** `p`: peek at what the comment at the top of the screen answers, then a level up at a time. */
function peekUp() {
  const { comments } = state.item;
  const i = topIndex();
  if (i < 0) return;
  const up = parentOf(comments, peek?.i === i ? peek.shown : i);
  if (up < 0) closePeek(); else showPeek(i, up);
}

/** The reader's keys, for app.js. All of them act on the comment at the top of the screen. */
export const itemKeys = {
  n: readNext,
  p: peekUp,
  x: () => { if (topIndex() >= 0) ignore(topIndex()); },
  j: () => stepBranch(true),
  k: () => stepBranch(false),
  d: toggleDebug,
  Escape: closePeek,
};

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
  const up = parentOf(state.item.comments, i);
  const button = (className, label, title, act) => {
    const b = el('button', { type: 'button', className, title }, label);
    b.setAttribute('aria-label', title);
    b.addEventListener('click', act);
    return b;
  };
  // paintClosed() knows this order.
  const head = el('div', { className: 'comment-head' }, [
    button('fold', '[−]', 'Fold', () => toggleFold(i)),
    el('b', { className: c.author && c.author === state.item.story.author ? 'op' : '' }, c.author ?? 'deleted'),
    up < 0 ? el('span', {}) : button('answers', `↑ ${state.item.comments[up].author ?? 'deleted'}`, 'What this answers', () => togglePeek(i)),
    el('span', { className: 'when' }, ago(c.created_at)),
    el('span', { className: 'fold-count' }, ''),
    button('not-interested', '×', 'Not interested', () => ignore(i)),
  ]);
  head.firstChild.setAttribute('aria-expanded', 'true');
  const row = el('li', { className: 'comment', dataset: { index: i } }, [
    head,
    el('div', { className: 'prose' }, c.text == null ? 'This comment was deleted.' : prose(c.text)),
  ]);
  row.lastChild.addEventListener('click', (e) => {
    // A link is a link, and selecting text to quote it is not a tap.
    if (e.target.closest('a') || String(getSelection())) return;
    if (Date.now() - focusedAt < REFOCUS_MS) return;
    // The tap that puts the card away does only that.
    if (closePeek()) return;
    toggleRead(i);
  });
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
  spent.clear();
  fadingSince.clear();
  lastMarked = null;
  rows = [];
  Object.assign(state.item, { story: null, comments: [], read: new Set(), folded: new Set(), ignored: new Set(), at: null, loadedAt: 0 });
  peek = null;
  $('#item-head').replaceChildren();
  $('#item-list').replaceChildren();
  $('#item-note').textContent = message;
  $('#item-fresh').hidden = true;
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
    t.id = id;
    draw(data, id === asked ? data.reads.at : asked, { reveal: id !== asked });
    if (data.stale) refresh(id);
  } catch (err) {
    if (ticket === t.ticket) clear(err.message);
  }
}

/** Put a thread on the page, at comment `at`. */
function draw(data, at, { reveal = false } = {}) {
  const t = state.item;
  observer?.disconnect();
  visible.clear();
  sweep();
  newer = null;
  $('#item-fresh').hidden = true;
  Object.assign(t, {
    story: data.story, comments: data.comments, read: new Set(data.reads.read),
    folded: new Set(data.reads.folded), ignored: new Set(data.reads.ignored), loadedAt: Date.now(),
  });
  const pending = unsaved.get(t.id);
  for (const [c, read] of pending?.marks ?? []) if (read) t.read.add(c); else t.read.delete(c);
  for (const [c, fold] of pending?.folds ?? []) if (fold) t.folded.add(c); else t.folded.delete(c);
  for (const [c, off] of pending?.ignores ?? []) if (off) t.ignored.add(c); else t.ignored.delete(c);
  peek = null;
  $('#item-note').textContent = data.comments.length ? '' : 'Nobody has commented yet.';
  renderHead(data.story);
  rows = data.comments.map(renderComment);
  $('#item-list').replaceChildren(...rows);
  t.comments.forEach((c, i) => { if (closed(i)) paintClosed(i); });
  paintProgress();
  let i = resumeAt(t.comments, t.read, at);
  // Your place may since have been folded away on another device: open at the
  // fold. A comment asked for by its id is unfolded instead, by goTo().
  if (!reveal) while (rows[i]?.hidden) i--;
  t.at = t.comments[i]?.id ?? null;
  if (i > 0) goTo(i);
  observer = new IntersectionObserver(onScroll, { rootMargin: `-${TOP_LINE}px 0px 0px 0px` });
  for (const row of rows) observer.observe(row);
}

/** A later copy of the open thread, waiting to be asked for. */
let newer = null;

/**
 * The page opened on a kept copy; ask HN for a newer one behind it. What
 * comes back never moves the page by itself: it is offered, and drawn when
 * you say so.
 */
async function refresh(id) {
  const data = await api(`/api/thread?id=${id}&fresh=1`).catch(() => null);
  const t = state.item;
  if (t.story?.id !== id) return;
  if (!data || data.stale) {
    $('#item-note').textContent = 'Hacker News did not answer, so newer comments may be missing.';
    return;
  }
  // Follow-ups to what you were not interested in are not news.
  const have = settled(data.comments, new Set(t.comments.map((c) => c.id)), t.ignored);
  const added = data.comments.filter((c) => !have.has(c.id)).length;
  if (!added) return;
  newer = data;
  $('#item-fresh').textContent = plural(added, 'new comment');
  $('#item-fresh').hidden = false;
}

$('#item-fresh').addEventListener('click', () => {
  const t = state.item;
  if (newer?.story.id !== t.id) return;
  // What this page knows is later than what the copy was sent with.
  Object.assign(newer.reads, { read: [...t.read], folded: [...t.folded], ignored: [...t.ignored] });
  draw(newer, t.at);
});

$('#item-next').addEventListener('click', readNext);

register('item', {
  show: open,
  url: () => (state.item.id ? `/item?id=${state.item.id}` : '/item'),
  adopt: (search) => {
    const id = Number(new URLSearchParams(search).get('id'));
    state.item.id = Number.isSafeInteger(id) && id > 0 ? id : null;
  },
});
