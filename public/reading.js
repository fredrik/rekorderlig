/* The reader's arithmetic: where a subtree ends, what to read next, where to
   resume. A comment list is flat and in reading order, each with a `depth`.
   No DOM and no state, so tests call it directly. */

/** The index just past the last reply under `i`. */
export function subtreeEnd(comments, i) {
  let end = i + 1;
  while (end < comments.length && comments[end].depth > comments[i].depth) end++;
  return end;
}

/** The comment that `i` answers; -1 for a top-level one, which answers the story. */
export function parentOf(comments, i) {
  let p = i - 1;
  while (p >= 0 && comments[p].depth >= comments[i].depth) p--;
  return p;
}

/** The top-level comment of the branch `i` is in. */
export function branchOf(comments, i) {
  while (i > 0 && comments[i].depth > 0) i--;
  return i;
}

/** What is done with: read, or somewhere under a comment in `closed`. */
export function settled(comments, read, closed) {
  const done = new Set(read);
  comments.forEach((c, i) => {
    if (closed.has(c.id)) for (const under of comments.slice(i, subtreeEnd(comments, i))) done.add(under.id);
  });
  return done;
}

/**
 * The next comment you have not read after index `from`, or the first one
 * anywhere when the rest is done: new replies land above your place too.
 * -1 when everything is read.
 */
export function nextUnread(comments, read, from) {
  const unread = (c, i) => i !== from && !read.has(c.id);
  const after = comments.findIndex((c, i) => i > from && unread(c, i));
  return after >= 0 ? after : comments.findIndex(unread);
}

/**
 * Where to open a thread: the comment you left at. If that is gone, the
 * first unread. 0 is the top, which also shows the story.
 */
export function resumeAt(comments, read, at) {
  const place = at == null ? 0 : comments.findIndex((c) => c.id === at);
  return place >= 0 ? place : Math.max(0, nextUnread(comments, read, -1));
}

// The pace of somebody going through a thread rather than studying it. 250, an
// ordinary pace for prose, stood on a long comment for half a minute; 420 was
// settled on in use, after 500. The half second on top is for finding the comment.
export const WORDS_PER_MINUTE = 420;
const SETTLE_MS = 500;

/** The words in a comment's HTML; none in a deleted one. */
export const wordCount = (html) => (html ?? '').replace(/<[^>]*>/g, ' ').split(/\s+/).filter(Boolean).length;

/** How long a comment takes to read. */
export const readingMs = (html) => SETTLE_MS + (wordCount(html) / WORDS_PER_MINUTE) * 60_000;
