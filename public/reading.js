/* The reader's arithmetic: where a subtree ends, what to read next, where to
   resume. A comment list is flat and in reading order, each with a `depth`.
   No DOM and no state, so tests call it directly. */

/** The index just past the last reply under `i`. */
export function subtreeEnd(comments, i) {
  let end = i + 1;
  while (end < comments.length && comments[end].depth > comments[i].depth) end++;
  return end;
}

/** What there is no need to go to: read, or put away under a fold. */
export function settled(comments, read, folded) {
  const done = new Set(read);
  comments.forEach((c, i) => {
    if (folded.has(c.id)) for (const under of comments.slice(i, subtreeEnd(comments, i))) done.add(under.id);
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

// A guess at an ordinary pace, on the slow side: marking late only means that
// scrolling past does it, marking early loses you a comment. The second on top
// is for finding the comment and seeing who wrote it.
const WORDS_PER_MINUTE = 250;
const SETTLE_MS = 1000;

/** How long a comment takes to read, from its HTML; null for a deleted one. */
export function readingMs(html) {
  const words = (html ?? '').replace(/<[^>]*>/g, ' ').split(/\s+/).filter(Boolean).length;
  return SETTLE_MS + (words / WORDS_PER_MINUTE) * 60_000;
}
