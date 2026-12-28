# The comments reader

`/item?id=` shows one Hacker News thread, remembers which comments you have
read, and reopens where you left. The code is `src/thread.rs`,
`public/item.js` and `public/reading.js`. It is a prototype: the rules below
are first guesses, worth changing once they have been lived with.

## What counts as read

A comment is read once it has been on screen for a second and then gone over
the top. A flick to the bottom therefore reads nothing. The last screenful
can never be scrolled past, so resting at the end of the thread reads it.
Folding a comment reads its whole subtree: putting it away is being done with
it. Nothing marks a comment unread again.

Your place is the comment at the top of the screen, not a scroll offset,
because replies arrive above it and HN reorders the thread between visits.

## Links to Hacker News

Every link to an HN thread or comment opens here instead: a text post's
title in any list, and links people write in comments (`readerHref()`). The
one way out to news.ycombinator.com is "Original on Hacker News" at the top of
the thread, for voting and replying.

## What is kept

- `threads` and `comments` are shared and hold every thread somebody has
  opened, for reading now and analysis later. Only opened threads: nothing
  fetches comments for the corpus. A thread's story is not put in `stories`,
  where a row is something to be scored and dealt.
- `comment_reads` is one row per user and thread. Writes are a union, so two
  devices never undo each other; the place is the last writer's.
- A comment that disappears from HN keeps its row under the `fetched_at` of
  the last fetch that had it, and is no longer shown.

## Fetching

Opening a thread fetches it, inside the request, unless the kept copy is
under two minutes old. This is the one place the app fetches for a reader. It
uses `HttpFetcher::impatient()` (one attempt, eight seconds) with the
database lock released, and falls back to the kept copy, saying how old it is.

Algolia gives the whole tree in one request but orders siblings by id. HN's
ranking of the top level comes from a second request to the item API; replies
stay oldest first, since ranking them would cost a request each. A thread
Algolia's index lost cannot be opened.

The text is a stranger's HTML. It is stored as HN wrote it and rebuilt in the
browser from an allowlist of five tags (`prose()`), never assigned to
`innerHTML`.
