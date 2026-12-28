//! A comment thread, for the reader (`/item?id=`, `docs/design/reader.md`):
//! fetched from Hacker News when somebody opens it, kept in `threads` and
//! `comments`, and handed out in reading order.
//!
//! The corpus never enters into it. A thread's story may be one the corpus
//! has never seen, and opening it must not add an unscored story, so the
//! thread carries its own title and link.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::Value;

use crate::dates::now_seconds;
use crate::db::Db;
use crate::http_client::{Fetch, FetchError};

const ALGOLIA: &str = "https://hn.algolia.com/api/v1/items";
const FIREBASE: &str = "https://hacker-news.firebaseio.com/v0/item";

/// How old a kept thread may be before the reader asks HN for a newer one.
/// Long enough that stepping out to the article and back costs nothing, short
/// enough that a live discussion is never far behind.
pub const FRESH_SECS: i64 = 120;

/// What a thread is about.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Head {
    pub id: i64,
    pub title: String,
    pub url: Option<String>,
    pub author: Option<String>,
    pub points: i64,
    /// The submission's own text (Ask HN), as HN's HTML.
    pub text: Option<String>,
    pub created_at: i64,
}

/// One comment. `text` is HN's HTML, unsanitised: the reader rebuilds it from
/// an allowlist, and never assigns it to `innerHTML`. None once deleted.
#[derive(Debug, Clone, PartialEq)]
pub struct Comment {
    pub id: i64,
    pub parent_id: i64,
    pub author: Option<String>,
    pub text: Option<String>,
    pub created_at: i64,
    /// Place among the top-level comments as HN ranks them; None for a reply,
    /// or when HN's order was not to be had.
    pub rank: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct Fetched {
    pub head: Head,
    pub comments: Vec<Comment>,
}

fn text_of(item: &Value, key: &str) -> Option<String> {
    item.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn int_of(item: &Value, key: &str) -> Option<i64> {
    item.get(key).and_then(Value::as_i64)
}

/// Read a whole thread off HN; None when there is no such item. An id that is
/// a comment's answers with the thread the comment is in.
///
/// Two requests. Algolia returns the entire tree in one, but orders siblings
/// by id; HN's ranking is only in the item API, as the story's `kids`. That
/// second request is a nicety, so its failure costs the order and nothing
/// else. Replies stay oldest first: ranking them would be a request each.
pub fn fetch_thread(fetch: &dyn Fetch, id: i64) -> Result<Option<Fetched>, FetchError> {
    let ask = |id: i64| match fetch.get_json(&format!("{ALGOLIA}/{id}")) {
        Ok(item) => Ok(Some(item)),
        Err(e) if e.message == "HTTP 404" => Ok(None),
        Err(e) => Err(e),
    };
    let Some(mut item) = ask(id)? else {
        return Ok(None);
    };
    if let Some(story) = int_of(&item, "story_id").filter(|story| *story != id) {
        match ask(story)? {
            Some(whole) => item = whole,
            None => return Ok(None),
        }
    }
    let (Some(id), Some(title)) = (int_of(&item, "id"), text_of(&item, "title")) else {
        return Ok(None);
    };
    let ranks: HashMap<i64, i64> = fetch
        .get_json(&format!("{FIREBASE}/{id}.json"))
        .ok()
        .and_then(|v| v.get("kids")?.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(Value::as_i64)
        .zip(0..)
        .collect();

    let mut comments = Vec::new();
    let mut seen = HashSet::new();
    let mut todo = vec![(&item, id)];
    while let Some((node, node_id)) = todo.pop() {
        let children = node.get("children").and_then(Value::as_array);
        for child in children.into_iter().flatten() {
            let Some(child_id) = int_of(child, "id").filter(|c| seen.insert(*c)) else {
                continue;
            };
            comments.push(Comment {
                id: child_id,
                parent_id: node_id,
                author: text_of(child, "author"),
                text: text_of(child, "text"),
                created_at: int_of(child, "created_at_i").unwrap_or(0),
                rank: ranks.get(&child_id).copied().filter(|_| node_id == id),
            });
            todo.push((child, child_id));
        }
    }
    Ok(Some(Fetched {
        head: Head {
            id,
            title,
            url: text_of(&item, "url"),
            author: text_of(&item, "author"),
            points: int_of(&item, "points").unwrap_or(0),
            text: text_of(&item, "text"),
            created_at: int_of(&item, "created_at_i").unwrap_or(0),
        },
        comments,
    }))
}

/// Keep a thread, over whatever was kept before. A comment that has since
/// gone from HN keeps its row under its old `fetched_at`; `load_thread`
/// serves only the rows of the latest fetch.
pub fn save_thread(db: &Db, t: &Fetched, now: i64) {
    let h = &t.head;
    let c = &t.comments;
    let ids: Vec<i64> = c.iter().map(|c| c.id).collect();
    let parents: Vec<i64> = c.iter().map(|c| c.parent_id).collect();
    let authors: Vec<&Option<String>> = c.iter().map(|c| &c.author).collect();
    let texts: Vec<&Option<String>> = c.iter().map(|c| &c.text).collect();
    let created: Vec<i64> = c.iter().map(|c| c.created_at).collect();
    let ranks: Vec<Option<i64>> = c.iter().map(|c| c.rank).collect();
    db.begin();
    db.execute(
        "INSERT INTO threads (story_id, title, url, author, points, text, created_at, fetched_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT(story_id) DO UPDATE SET
           title = excluded.title, url = excluded.url, author = excluded.author,
           points = excluded.points, text = excluded.text,
           created_at = excluded.created_at, fetched_at = excluded.fetched_at",
        &[
            &h.id,
            &h.title,
            &h.url,
            &h.author,
            &h.points,
            &h.text,
            &h.created_at,
            &now,
        ],
    )
    .expect("save thread");
    db.execute(
        "INSERT INTO comments
           (id, story_id, parent_id, author, text, created_at, rank, fetched_at)
         SELECT id, $1, parent_id, author, text, created_at, rank, $2
         FROM unnest($3::bigint[], $4::bigint[], $5::text[], $6::text[], $7::bigint[], $8::bigint[])
           AS t(id, parent_id, author, text, created_at, rank)
         ON CONFLICT(id) DO UPDATE SET
           story_id = excluded.story_id, parent_id = excluded.parent_id,
           author = excluded.author, text = excluded.text,
           created_at = excluded.created_at, rank = excluded.rank,
           fetched_at = excluded.fetched_at",
        &[
            &h.id, &now, &ids, &parents, &authors, &texts, &created, &ranks,
        ],
    )
    .expect("save comments");
    db.commit();
}

/// A comment as the reader draws it: placed, and told how deep it sits.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Line {
    pub id: i64,
    pub depth: i64,
    pub author: Option<String>,
    pub text: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Thread {
    pub story: Head,
    pub comments: Vec<Line>,
    #[serde(rename = "fetchedAt")]
    pub fetched_at: i64,
}

/// The thread as last fetched, or None if nobody has opened it.
pub fn load_thread(db: &Db, story_id: i64) -> Option<Thread> {
    let r = db
        .query_opt(
            "SELECT story_id, title, url, author, points, text, created_at, fetched_at
             FROM threads WHERE story_id = $1",
            &[&story_id],
        )
        .expect("load thread")?;
    let fetched_at: i64 = r.get(7);
    let comments = db
        .query(
            "SELECT id, parent_id, author, text, created_at, rank
             FROM comments WHERE story_id = $1 AND fetched_at = $2",
            &[&story_id, &fetched_at],
        )
        .expect("load comments")
        .iter()
        .map(|r| Comment {
            id: r.get(0),
            parent_id: r.get(1),
            author: r.get(2),
            text: r.get(3),
            created_at: r.get(4),
            rank: r.get(5),
        })
        .collect();
    Some(Thread {
        story: Head {
            id: r.get(0),
            title: r.get(1),
            url: r.get(2),
            author: r.get(3),
            points: r.get(4),
            text: r.get(5),
            created_at: r.get(6),
        },
        comments: reading_order(story_id, comments),
        fetched_at,
    })
}

/// The tree, flattened to the order it is read in: HN's order at the top
/// level (anything HN did not rank goes last), oldest first below it. A
/// deleted comment is kept only while something under it is not.
pub fn reading_order(root: i64, mut comments: Vec<Comment>) -> Vec<Line> {
    // Reversed, because the walk below is a stack and pops from the end.
    comments.sort_by_key(|c| std::cmp::Reverse((c.rank.unwrap_or(i64::MAX), c.id)));
    let mut children: HashMap<i64, Vec<Comment>> = HashMap::new();
    for c in comments {
        children.entry(c.parent_id).or_default().push(c);
    }
    let mut lines: Vec<Line> = Vec::new();
    let mut todo: Vec<(Comment, i64)> = Vec::new();
    let mut push = |todo: &mut Vec<(Comment, i64)>, parent: i64, depth: i64| {
        let kids = children.remove(&parent).unwrap_or_default();
        todo.extend(kids.into_iter().map(|c| (c, depth)));
    };
    push(&mut todo, root, 0);
    while let Some((c, depth)) = todo.pop() {
        push(&mut todo, c.id, depth + 1);
        lines.push(Line {
            id: c.id,
            depth,
            author: c.author,
            text: c.text,
            created_at: c.created_at,
        });
    }
    // Backwards, a deleted comment is a leaf exactly when what follows it is
    // no deeper; dropping it may make its deleted parent one in turn.
    let mut kept: Vec<Line> = Vec::with_capacity(lines.len());
    for line in lines.into_iter().rev() {
        let has_replies = kept.last().is_some_and(|next| next.depth > line.depth);
        if line.text.is_some() || has_replies {
            kept.push(line);
        }
    }
    kept.reverse();
    kept
}

/// The thread a comment belongs to, if it has been fetched before.
pub fn thread_of(db: &Db, comment_id: i64) -> Option<i64> {
    db.query_opt(
        "SELECT story_id FROM comments WHERE id = $1",
        &[&comment_id],
    )
    .expect("thread_of")
    .map(|r| r.get(0))
}

pub fn is_fresh(t: &Thread) -> bool {
    now_seconds() - t.fetched_at < FRESH_SECS
}
