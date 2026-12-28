//! Where a subtree ends, what is unread next, and where a thread reopens.

import test from 'node:test';
import assert from 'node:assert/strict';
import { branchOf, nextUnread, parentOf, readingMs, resumeAt, settled, subtreeEnd } from '../public/reading.js';

const thread = [[1, 0], [2, 1], [3, 2], [4, 1], [5, 0]].map(([id, depth]) => ({ id, depth }));

test('a subtree is everything deeper that follows', () => {
  assert.deepEqual(thread.map((_, i) => subtreeEnd(thread, i)), [4, 3, 3, 4, 5]);
});

test('next is the first unread below, then the first one above', () => {
  assert.equal(nextUnread(thread, new Set([2]), 0), 2);
  // A reply that arrived above your place is not lost once you hit the end.
  assert.equal(nextUnread(thread, new Set([1, 3, 4, 5]), 4), 1);
  assert.equal(nextUnread(thread, new Set([1, 2, 3, 4, 5]), 0), -1);
  // The one you are standing on is not "next".
  assert.equal(nextUnread(thread, new Set([1, 2, 3, 4]), 4), -1);
});

test('a folded subtree is not somewhere to go', () => {
  assert.deepEqual([...settled(thread, new Set([5]), new Set([2]))].sort(), [2, 3, 5]);
});

test('a thread reopens at the comment you left', () => {
  assert.equal(resumeAt(thread, new Set([1, 2]), 3), 2);
  assert.equal(resumeAt(thread, new Set(), null), 0, 'never opened: the top');
  assert.equal(resumeAt(thread, new Set([1, 2]), 99), 2, 'gone: the first unread');
  assert.equal(resumeAt([], new Set(), 99), 0);
});

test('a comment takes as long as its words, not its markup', () => {
  assert.equal(readingMs(null), 500);
  assert.equal(readingMs('word '.repeat(420)), 60_500);
  assert.equal(readingMs('<p>two <a href="a b c">words</a>'), readingMs('two words'));
});

test('what a comment answers, and whose branch it is in', () => {
  const c = [0, 1, 2, 1, 0].map((depth, id) => ({ id, depth }));
  assert.deepEqual(c.map((_, i) => parentOf(c, i)), [-1, 0, 1, 0, -1]);
  assert.deepEqual(c.map((_, i) => branchOf(c, i)), [0, 0, 0, 0, 4]);
});
