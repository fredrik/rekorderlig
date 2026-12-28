# The comments reader

`/item?id=` shows one Hacker News thread, remembers which comments you have
read, and reopens where you left. The code is `src/thread.rs`,
`public/item.js` and `public/reading.js`. It is a prototype: the rules below
are first guesses, worth changing once they have been lived with.

## What counts as read

A clock reads down the page with you. It stands on the first unread comment on
screen for as long as its words take (`readingMs()`: 420 words a minute and half
a second to settle), marks it read once its end has been on screen, and moves to
the next. One comment at a time, so a screenful you sit and read fades one by
one, and `n` never skips replies that only happened to land on screen with the
comment it went to.

Faster than the clock, you overtake it: scrolling a comment off the top reads
it if it was on screen for a second. A flick to the bottom reads nothing. The
clock stops while the tab is hidden or its window is not in front (scrolling
past still reads); walking away from one in front costs at
most a screenful. The pace is one guess for everybody; `d` shows the clock's
workings in the right margin of a wide window. It could be learned from
how fast you overtake it, once that proves worth doing.

This replaced a line at the middle of the screen, which marked everything above
it at once and nothing below it ever. Only the rail changes: dimming the words
as well made a read thread hard to go back to. The fade starts after a second
and takes two, so it is not a flicker beside the comment you have moved on to.

Tapping a comment's text toggles read and unread. Marked unread, its clock
starts over and it is read again like any other: orange on screen always means
the clock will get to it. (Marks made by hand were once left alone, which looked
like the clock skipping a comment.) A tap while the rail is still fading means
read, because the comment still looks unread. The click that brings the
window back to the front is not a tap.

Neither time nor scrolling past reads what is put away.

## Putting things away

A **branch** is one top-level comment and everything under it. HN threads are
mostly lone comments and a few enormous branches (one thread of 1,339 had 409,
three of them holding 46% of it), so leaving one has to be easy. While you are
inside a branch a bar under the header says whose it is and how much is done.

Two ways to close a comment with its replies, because having finished with
something and being bored by it are different:

- **Fold**, `[−]`, says nothing about what is inside. Unread stays unread, later
  replies included, and **Next unread** goes there once nothing in the open is
  left. Only the sign folds; the whole name line used to, and was easy to hit.
- **Not interested**, `×` or `x`, is done with all of it, and with replies that
  come later. Said again of the closed line it widens to the comment that one
  answers, since a topic drifts a few levels before you have had enough. It is
  one decision that moved, so opening the wider one shows everything.

The closed line stays on screen with the next comment right under it. Its rail
is orange if the comment itself is unread, dashed if only replies are, grey if
nothing is. Both are remembered between visits, in `folded_ids` and
`ignored_ids`.

A reply names whom it answers. Tapping the name, or `p`, shows that comment in a
card under the name line, and climbs from there: deep down the question is
usually what a reply refers to, not how to get back there. `j` and `k` go to
the next branch and back; every key acts on the comment at the top of the
screen (`itemKeys`).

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
- `comment_reads` is one row per user and thread. Writes are changes, not
  replacements, so two devices never undo each other; the place is the last writer's.
- A comment that disappears from HN keeps its row under the `fetched_at` of
  the last fetch that had it, and is no longer shown.

## Fetching

A thread already kept is shown at once, however old. If the copy is over two
minutes old the page asks again behind itself (`fresh=1`), and new comments
are offered as a button rather than inserted, so the page never moves under a
reader. Algolia takes about three seconds over a 1,300-comment thread, and
waiting for that on every return is what made reopening one slow.

Only a first opening waits for HN. It uses `HttpFetcher::impatient()` (one
attempt, fifteen seconds) with the database lock released.

Algolia gives the whole tree in one request but orders siblings by id. HN's
ranking of the top level comes from a second request to the item API; replies
stay oldest first, since ranking them would cost a request each. A thread
Algolia's index lost cannot be opened.

The text is a stranger's HTML. It is stored as HN wrote it and rebuilt in the
browser from an allowlist of five tags (`prose()`), never assigned to
`innerHTML`.

## Not built: comments from the hourly sync

The intention is for ingestion to fetch comments too, for analysis and so
that a first opening is as quick as a return. `fetch_thread()` and
`save_thread()` need nothing from a request and are the pieces to call.
To decide then: which stories (a floor on comments, or the top of the feed),
how often a thread is fetched again, how to pace a few seconds per large
thread, and what it does to the size of the database and the preview dump
(427 comments took 312 kB).
