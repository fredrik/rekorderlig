/* Turning numbers into words, and Hacker News addresses into our own. No DOM and no state, so tests import it and
   call it directly rather than asserting about its source text. */

// Never print 0% or 100%: the model is a guess, not an oracle.
export const pct = (x) => `${Math.min(99, Math.max(1, Math.round(x * 100)))}%`;
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const ago = (ts) => {
  const h = (Date.now() / 1000 - ts) / 3600;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m ago`;
  if (h < 48) return `${Math.round(h)}h ago`;
  return `${Math.round(h / 24)}d ago`;
};
export const scoreColor = (s) =>
  s == null ? 'var(--faint)' : s >= 0.5
    ? `color-mix(in srgb, var(--up) ${Math.round((s - 0.5) * 200)}%, var(--faint))`
    : `color-mix(in srgb, var(--down) ${Math.round((0.5 - s) * 200)}%, var(--faint))`;

/**
 * Where a link leads: a Hacker News thread or comment opens in our reader,
 * anything else is left as it is. HN writes a comment within a thread either
 * as its own id or as the thread's id with the comment's after the `#`.
 */
export function readerHref(href) {
  const m = /^https?:\/\/news\.ycombinator\.com\/item\?(?:[^#]*&)?id=(\d+)[^#]*(?:#(\d+))?/i.exec(href);
  return m ? `/item?id=${m[2] ?? m[1]}` : href;
}

/** The link on a story's title: its article, or for a text post its thread. */
export function storyLink(story) {
  const href = story.url ? readerHref(story.url) : `/item?id=${story.id}`;
  return href.startsWith('/item?') ? { href } : { href, target: '_blank', rel: 'noreferrer' };
}
