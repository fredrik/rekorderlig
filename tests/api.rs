//! Port of the Node API test suite: the HTTP surface, end to end against a
//! real server on an ephemeral port. The Node file ran its cases in order over
//! one server; the same sequence lives in one test here for the same reason —
//! later steps read state the earlier ones wrote.

mod common;

use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use common::{story, TempDb};
use rekorderlig::dates::now_seconds;
use rekorderlig::db::upsert_story;
use rekorderlig::http_client::FetchError;
use rekorderlig::serde_json::{json, Value};
use rekorderlig::server::{serve, App, ServerHandle};

fn public_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("public")
}

struct TestServer {
    app: Arc<App>,
    handle: ServerHandle,
    base: String,
    _db: TempDb,
}

fn start(name: &str, auth_token: Option<&str>) -> TestServer {
    let db = TempDb::new(name);
    let app = App::new(db.url.clone(), public_dir(), auth_token.map(str::to_string));
    let handle = serve(Arc::clone(&app), "127.0.0.1:0");
    let base = format!("http://127.0.0.1:{}", handle.port);
    TestServer {
        app,
        handle,
        base,
        _db: db,
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.handle.stop();
    }
}

fn body_of(result: Result<ureq::Response, ureq::Error>) -> (u16, Value) {
    match result {
        Ok(res) => {
            let status = res.status();
            (status, res.into_json().unwrap_or(Value::Null))
        }
        Err(ureq::Error::Status(status, res)) => (status, res.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("transport error: {e}"),
    }
}

fn get(base: &str, path: &str) -> (u16, Value) {
    body_of(ureq::get(&format!("{base}{path}")).call())
}

fn post(base: &str, path: &str, body: Value) -> (u16, Value) {
    body_of(
        ureq::post(&format!("{base}{path}"))
            .set("content-type", "application/json")
            .send_string(&body.to_string()),
    )
}

fn seed_api_stories(app: &App) {
    let now = now_seconds();
    let rows: [(i64, &str, &str); 7] = [
        (1, "Rust borrow checker internals", "https://rustblog.dev/a"),
        (2, "Writing a compiler in Rust", "https://rustblog.dev/b"),
        (3, "Rust async runtime design", "https://tokio.rs/c"),
        (4, "Apple announces the new iPhone", "https://apple.com/a"),
        (5, "iPhone camera review", "https://theverge.com/b"),
        (6, "Apple Vision Pro sales slump", "https://theverge.com/c"),
        (
            7,
            "Rust compiler plugins explained",
            "https://rustblog.dev/d",
        ),
    ];
    let conn = app.db.lock().unwrap();
    for (id, title, url) in rows {
        let host = url::Url::parse(url)
            .unwrap()
            .host_str()
            .unwrap()
            .to_string();
        upsert_story(
            &conn,
            &story(
                id,
                title,
                Some(url),
                Some(&host),
                &format!("u{id}"),
                100 - id,
                100 - id,
                now - id * 60,
            ),
        );
    }
}

#[test]
fn static_serving_and_the_app_shell() {
    let server = start("api-static", None);
    let base = &server.base;

    // serves the web app
    let res = ureq::get(&format!("{base}/")).call().unwrap();
    assert_eq!(res.status(), 200);
    assert!(res.header("content-type").unwrap().contains("text/html"));
    assert!(res.into_string().unwrap().contains("rekorder"));

    // serves the app shell for section paths
    for path in ["/train", "/explore", "/feed", "/votes", "/brain", "/item"] {
        let res = ureq::get(&format!("{base}{path}")).call().unwrap();
        assert_eq!(res.status(), 200);
        assert!(res.header("content-type").unwrap().contains("text/html"));
        assert!(res.into_string().unwrap().contains("rekorder"), "{path}");
    }

    // unknown paths still 404
    assert_eq!(get(base, "/nonsense").0, 404);

    // refuses to escape the public directory (the client normalises /../ away;
    // the server-side segment fold has to hold for a raw request too)
    assert_eq!(get(base, "/../Cargo.toml").0, 404);
    assert_eq!(get(base, "/%2e%2e/Cargo.toml").0, 404);

    // unknown API routes 404 as JSON
    let (status, body) = get(base, "/api/nope");
    assert_eq!(status, 404);
    assert!(body["error"].as_str().unwrap().contains("no route"));
}

/// Hacker News with one thread in it (100), whose story the corpus does not
/// hold. `up` takes it off the air.
fn start_with_a_thread(name: &str, up: Arc<AtomicBool>) -> TestServer {
    let comment = |id: i64, text: Value, children: Value| {
        json!({"id": id, "type": "comment", "story_id": 100, "author": "a", "text": text,
               "created_at_i": 1000 + id, "children": children})
    };
    let tree = json!({
        "id": 100, "type": "story", "title": "Ask HN: Anything?", "url": null,
        "author": "op", "points": 7, "text": "Well?", "created_at_i": 1000,
        "children": [
            comment(101, json!("first"), json!([
                comment(103, json!("reply"), json!([])),
                comment(104, Value::Null, json!([comment(105, Value::Null, json!([]))])),
            ])),
            comment(102, json!("ranked first"), json!([])),
            comment(106, Value::Null, json!([comment(107, json!("under a deleted one"), json!([]))])),
        ]
    });
    let one = comment(103, json!("reply"), json!([]));
    let db = TempDb::new(name);
    let mut app = App::new(db.url.clone(), public_dir(), None);
    Arc::get_mut(&mut app).unwrap().reader_fetch = Box::new(move |url: &str| {
        let err = |m: &str| {
            Err(FetchError {
                message: m.to_string(),
            })
        };
        if !up.load(Ordering::SeqCst) {
            return err("HTTP 503");
        }
        match url.rsplit('/').next().unwrap() {
            "100" => Ok(tree.clone()),
            "103" => Ok(one.clone()),
            "100.json" => Ok(json!({"kids": [102, 101]})),
            _ => err("HTTP 404"),
        }
    });
    let handle = serve(Arc::clone(&app), "127.0.0.1:0");
    let base = format!("http://127.0.0.1:{}", handle.port);
    TestServer {
        app,
        handle,
        base,
        _db: db,
    }
}

fn lines(thread: &Value) -> Vec<(i64, i64)> {
    let all = thread["comments"].as_array().unwrap();
    all.iter()
        .map(|c| (c["id"].as_i64().unwrap(), c["depth"].as_i64().unwrap()))
        .collect()
}

#[test]
fn opening_a_thread_keeps_it() {
    let up = Arc::new(AtomicBool::new(true));
    let server = start_with_a_thread("api-thread", Arc::clone(&up));
    let base = &server.base;

    // By a comment's id: the whole thread, in HN's order, deleted leaves gone.
    let (status, thread) = get(base, "/api/thread?id=103");
    assert_eq!(status, 200, "{thread}");
    assert_eq!(thread["story"]["id"], 100);
    assert_eq!(thread["story"]["text"], "Well?");
    assert_eq!(thread["stale"], false);
    assert_eq!(
        thread["reads"],
        json!({"read": [], "folded": [], "ignored": [], "at": null})
    );
    let expected = vec![(102, 0), (101, 0), (103, 1), (106, 0), (107, 1)];
    assert_eq!(lines(&thread), expected);

    // Every comment is a row, and the story did not leak into the corpus.
    let count = |sql: &str| -> i64 { server.app.lock_db().query_one(sql, &[]).unwrap().get(0) };
    assert_eq!(count("SELECT COUNT(*) FROM comments"), 7);
    assert_eq!(count("SELECT COUNT(*) FROM stories"), 0);

    // Fresh, it is served without asking; old, it is served and says so.
    up.store(false, Ordering::SeqCst);
    assert_eq!(get(base, "/api/thread?id=100").1["stale"], false);
    let age = "UPDATE threads SET fetched_at = 5; UPDATE comments SET fetched_at = 5";
    server.app.lock_db().execute_batch(age).unwrap();
    let (status, old) = get(base, "/api/thread?id=100");
    assert_eq!((status, &old["stale"]), (200, &json!(true)));
    assert_eq!(lines(&old), expected);
    let refused = get(base, "/api/thread?id=100&fresh=1");
    assert_eq!((refused.0, &refused.1["stale"]), (200, &json!(true)));
    assert_eq!(get(base, "/api/thread?id=999").0, 502);

    // With HN back, an old copy is still answered as it is; `fresh` is what
    // goes and asks.
    up.store(true, Ordering::SeqCst);
    assert_eq!(get(base, "/api/thread?id=100").1["stale"], true);

    // A comment gone from HN keeps its row and leaves the page.
    server
        .app
        .lock_db()
        .execute_batch(
            "INSERT INTO comments (id, story_id, parent_id, text, created_at, fetched_at)
             VALUES (108, 100, 100, 'removed since', 1, 5)",
        )
        .unwrap();
    let (_, renewed) = get(base, "/api/thread?id=100&fresh=1");
    assert_eq!(renewed["stale"], false);
    assert_eq!(lines(&renewed), expected);
    assert_eq!(count("SELECT COUNT(*) FROM comments"), 8);

    assert_eq!(get(base, "/api/thread?id=999").0, 404);
    assert_eq!(get(base, "/api/thread").0, 400);
}

#[test]
fn what_you_read_is_remembered() {
    let server = start_with_a_thread("api-reads", Arc::new(AtomicBool::new(true)));
    let base = &server.base;

    let mark = |body: Value| post(base, "/api/reads", body).0;
    assert_eq!(mark(json!({"id": 100, "read": [102, 101], "at": 101})), 200);
    // The other device: overlapping, and further along.
    assert_eq!(mark(json!({"id": 100, "read": [101, 103], "at": 103})), 200);
    // No place given leaves the place alone.
    assert_eq!(mark(json!({"id": 100, "read": [107, 105]})), 200);
    // Marked unread by hand.
    assert_eq!(mark(json!({"id": 100, "read": [], "unread": [105]})), 200);

    let reads = get(base, "/api/thread?id=100").1["reads"].clone();
    let mut read: Vec<i64> = rekorderlig::serde_json::from_value(reads["read"].clone()).unwrap();
    read.sort_unstable();
    assert_eq!(read, vec![101, 102, 103, 107]);
    assert_eq!(reads["at"], 103);

    // Folds are kept the same way, and separately from read.
    assert_eq!(mark(json!({"id": 100, "folded": [101, 106]})), 200);
    assert_eq!(mark(json!({"id": 100, "unfolded": [106]})), 200);
    let reads = get(base, "/api/thread?id=100").1["reads"].clone();
    assert_eq!(reads["folded"], json!([101]));
    assert_eq!(reads["read"].as_array().unwrap().len(), 4);
    assert_eq!(mark(json!({"id": 100, "ignored": [103, 105]})), 200);
    assert_eq!(mark(json!({"id": 100, "unignored": [105]})), 200);
    let reads = get(base, "/api/thread?id=100").1["reads"].clone();
    assert_eq!(reads["ignored"], json!([103]));
    assert_eq!(reads["folded"], json!([101]), "ignoring is not folding");

    assert_eq!(mark(json!({"read": [1]})), 400);
    assert_eq!(mark(json!({"id": 1, "read": ["x"]})), 400);
    assert_eq!(mark(json!({"id": 1, "read": vec![1; 10_001]})), 400);
}

#[test]
fn malformed_requests_are_4xx_not_500() {
    let server = start("api-malformed", None);
    seed_api_stories(&server.app);
    let base = &server.base;

    // rejects malformed votes
    assert_eq!(post(base, "/api/vote", json!({"id": 1, "value": 5})).0, 400);
    assert_eq!(post(base, "/api/vote", json!({"value": 1})).0, 400);
    assert_eq!(
        post(base, "/api/vote", json!({"id": 9999, "value": 1})).0,
        404
    );
    assert_eq!(post(base, "/api/unvote", json!({})).0, 400);

    // client errors are 4xx, not 500
    let bad = body_of(
        ureq::post(&format!("{base}/api/vote"))
            .set("content-type", "application/json")
            .send_string("{not json"),
    );
    assert_eq!(bad.0, 400);
    assert!(bad.1["error"].as_str().unwrap().contains("invalid JSON"));
    let not_object = post(base, "/api/vote", json!(42));
    assert_eq!(not_object.0, 400);

    // per-vote import rejects an incomplete payload
    let no_id = post(
        base,
        "/api/import/vote",
        json!({"value": 1, "created_at": 1787574980}),
    );
    assert_eq!(no_id.0, 400);
    assert!(no_id.1["error"].as_str().unwrap().contains("story_id"));
    assert_eq!(
        post(
            base,
            "/api/import/vote",
            json!({"story_id": 1, "value": 7, "created_at": 1787574980})
        )
        .0,
        400
    );
    // The whole point of the endpoint is the historical timestamp, so it is required.
    let no_stamp = post(base, "/api/import/vote", json!({"story_id": 1, "value": 1}));
    assert_eq!(no_stamp.0, 400);
    assert!(no_stamp.1["error"].as_str().unwrap().contains("created_at"));

    // Issue #115: GET parameters that Postgres or i64 arithmetic would choke
    // on are clamped or escaped, never a 500. A negative LIMIT/OFFSET is a
    // Postgres error; `days` in the trillions overflows the cutoff; a `q`
    // ending in a backslash is "LIKE pattern must not end with escape
    // character". None of them is a reason to answer with a stack trace.
    for path in [
        "/api/feed?limit=-1",
        "/api/feed?offset=-5",
        "/api/feed?days=99999999999999999",
        "/api/feed?q=foo%5C",
        "/api/feed?q=100%25",
        "/api/votes?limit=-1&offset=-1",
        "/api/explore?limit=-1&days=99999999999999999",
    ] {
        assert_eq!(get(base, path).0, 200, "{path}");
    }
    // The wildcard characters are looked for literally: "100%" is not a
    // search for every title starting with 100.
    let hits = get(base, "/api/feed?q=100%25&includeVoted=1").1["items"]
        .as_array()
        .map(Vec::len)
        .unwrap_or(0);
    assert_eq!(hits, 0, "no title holds a literal percent sign");
}

#[test]
fn the_api_flow_votes_train_rerank_export_import() {
    let server = start("api-flow", None);
    seed_api_stories(&server.app);
    let base = &server.base;

    // --- votes train a model that reranks the feed ---
    for id in [1, 2, 3] {
        assert_eq!(
            post(base, "/api/vote", json!({"id": id, "value": 1})).0,
            200
        );
    }
    for id in [4, 5] {
        assert_eq!(
            post(base, "/api/vote", json!({"id": id, "value": -1})).0,
            200
        );
    }

    let last = post(base, "/api/vote", json!({"id": 6, "value": -1}));
    assert!(
        last.1.get("training").is_none(),
        "voting only records; training is a separate trigger"
    );
    assert_eq!(
        last.1["votes"],
        json!({"up": 3, "down": 3, "skip": 0, "total": 6})
    );
    assert_eq!(get(base, "/api/feed?days=0").1["hasModel"], false);

    // The trigger answers at once and the work happens on another thread.
    let trigger = post(base, "/api/train", json!({}));
    assert_eq!(trigger.0, 202);
    assert_eq!(trigger.1["status"], "started");
    assert_eq!(trigger.1["running"], true);
    // A second trigger mid-run is coalesced into one follow-up run, not dropped.
    assert_eq!(post(base, "/api/train", json!({})).1["status"], "queued");

    server.app.trainer.wait_idle();
    let status = get(base, "/api/train").1;
    assert_eq!(status["running"], false);
    assert_eq!(status["pending"], false);
    assert_eq!(status["runs"], 2);
    assert_eq!(status["last"]["trained"], true);
    assert!(status["lastError"].is_null());

    let feed = get(base, "/api/feed?days=0&mode=foryou").1;
    assert_eq!(feed["hasModel"], true);
    assert_eq!(
        feed["items"][0]["id"], 7,
        "the unseen Rust story should rank first"
    );
    assert!(feed["items"][0]["score"].as_f64().unwrap() > 0.55);

    let explained = get(base, "/api/explain?id=7").1;
    assert!(!explained["contributions"].as_array().unwrap().is_empty());

    // --- explore serves a tiered deck of stories the crowd stopped on ---
    let (status_code, explore) = get(base, "/api/explore?days=0");
    assert_eq!(status_code, 200);
    assert_eq!(explore["hasModel"], true);
    // The client quotes these numbers in its empty state, so they travel with it.
    assert!(explore["bar"]["minPoints"].as_i64().unwrap() > 0);
    assert!(explore["bar"]["minComments"].as_i64().unwrap() > 0);

    // 1-6 are judged; 7 is the loud unjudged one the model warmed to.
    let ids: Vec<i64> = explore["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, vec![7]);
    let card = &explore["items"][0];
    let expected_tier = if card["score"].as_f64().unwrap() >= 0.6 {
        "probably"
    } else {
        "possibly"
    };
    assert_eq!(card["tier"], expected_tier);
    assert!(
        card["points"].as_i64().unwrap() >= explore["bar"]["minPoints"].as_i64().unwrap()
            || card["num_comments"].as_i64().unwrap()
                >= explore["bar"]["minComments"].as_i64().unwrap()
    );

    // The traction bar is the whole point: a story nobody engaged with stays out.
    {
        let conn = server.app.db.lock().unwrap();
        let now = now_seconds();
        upsert_story(
            &conn,
            &story(
                42,
                "Rust ownership, one more time",
                Some("https://rustblog.dev/quiet"),
                Some("rustblog.dev"),
                "u42",
                2,
                1,
                now - 120,
            ),
        );
    }
    assert!(!get(base, "/api/explore?days=0").1["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["id"] == 42));
    // Later steps count the corpus, so put it back the way it was.
    {
        let conn = server.app.db.lock().unwrap();
        conn.execute("DELETE FROM stories WHERE id = 42", &[])
            .unwrap();
    }

    // --- the min-match filter drops weak stories ---
    let all = get(base, "/api/feed?days=0&includeVoted=1").1;
    let strict = get(base, "/api/feed?days=0&includeVoted=1&minScore=0.55").1;
    assert!(strict["total"].as_i64().unwrap() < all["total"].as_i64().unwrap());
    assert!(strict["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|s| s["score"].as_f64().unwrap() >= 0.55));

    // --- sync reports its own status without blocking a request ---
    // POST /api/sync would hit the real HN API, so this only pins the contract
    // the UI polls: a status document, idle until something starts a run.
    let (sync_status, sync_body) = get(base, "/api/sync");
    assert_eq!(sync_status, 200);
    assert_eq!(sync_body["running"], false);
    assert_eq!(sync_body["runs"], 0);
    assert!(sync_body["last"].is_null());

    // --- undo removes a vote without retraining ---
    let before = get(base, "/api/stats").1["model"]["rev"].clone();
    let undo = post(base, "/api/unvote", json!({"id": 6}));
    assert_eq!(undo.1["votes"]["down"], 2);
    let stats = get(base, "/api/stats").1;
    assert_eq!(stats["votes"]["total"], 5);
    assert_eq!(
        stats["model"]["rev"], before,
        "the client decides when to retrain"
    );

    // --- training reports need_more_votes instead of failing ---
    // 3 up / 2 down after the undo above: below the minimum.
    assert_eq!(post(base, "/api/train", json!({})).0, 202);
    server.app.trainer.wait_idle();
    let body = get(base, "/api/train").1;
    assert_eq!(body["last"]["trained"], false);
    assert_eq!(body["last"]["reason"], "need_more_votes");
    assert_eq!(body["last"]["need"], json!({"up": 0, "down": 1}));

    // --- an exported vote imports back one at a time, timestamp and all ---
    let exported = get(base, "/api/export").1;
    let votes = exported["votes"].as_array().unwrap();
    assert_eq!(votes.len(), 5);
    assert!(votes[0]["title"].is_string());

    let one = votes.iter().find(|v| v["story_id"] == 1).unwrap().clone();
    post(base, "/api/unvote", json!({"id": 1}));
    assert_eq!(get(base, "/api/stats").1["votes"]["total"], 4);

    let back = post(base, "/api/import/vote", one.clone());
    assert_eq!(back.0, 200);
    assert_eq!(
        back.1["fetched"], false,
        "story 1 is already in the corpus, so no HN lookup"
    );
    assert_eq!(
        back.1["story"]["title"], one["title"],
        "the stored story comes back for eyeballing"
    );
    assert_eq!(get(base, "/api/stats").1["votes"]["total"], 5);
    {
        let conn = server.app.db.lock().unwrap();
        let created: i64 = conn
            .query_one("SELECT created_at FROM votes WHERE story_id = 1", &[])
            .unwrap()
            .get(0);
        assert_eq!(
            created,
            one["created_at"].as_i64().unwrap(),
            "the historical vote time is kept, not stamped with now"
        );
    }

    // Re-running the import is idempotent, and the payload stays the authority
    // on when the vote was cast.
    let then = one["created_at"].as_i64().unwrap() - 86400;
    let mut again_payload = one.clone();
    again_payload["created_at"] = json!(then);
    let again = post(base, "/api/import/vote", again_payload);
    assert_eq!(again.0, 200);
    assert_eq!(get(base, "/api/stats").1["votes"]["total"], 5);
    {
        let conn = server.app.db.lock().unwrap();
        let (created, updated): (i64, i64) = {
            let r = conn
                .query_one(
                    "SELECT created_at, updated_at FROM votes WHERE story_id = 1",
                    &[],
                )
                .unwrap();
            (r.get(0), r.get(1))
        };
        assert_eq!(created, then);
        assert_eq!(
            updated, then,
            "a restored vote is the row as it was, not touched-just-now"
        );
    }

    // The Votes view reads updated_at, so a restored history must read as the day
    // it was cast, not as "a minute ago".
    let listed = get(base, "/api/votes").1;
    let restored = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == 1)
        .unwrap();
    assert_eq!(restored["voted_at"], then);

    // --- the votes list shows every verdict, filterable and paged ---
    // 1,2,3 up and 4,5 down survive the import round-trip above.
    let all_votes = get(base, "/api/votes").1;
    assert_eq!(all_votes["total"], 5);
    assert_eq!(
        all_votes["counts"],
        json!({"up": 3, "down": 2, "skip": 0, "total": 5})
    );
    let listed_ids: Vec<i64> = all_votes["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_i64().unwrap())
        .collect();
    assert_eq!(listed_ids, vec![5, 4, 3, 2, 1], "newest verdict first");
    assert!(all_votes["items"][0]["title"].is_string());
    assert!(all_votes["items"][0]["voted_at"].is_i64());

    let up = get(base, "/api/votes?value=1").1;
    assert_eq!(up["total"], 3);
    assert!(up["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["vote"] == 1));

    let page = get(base, "/api/votes?limit=2&offset=2").1;
    assert_eq!(
        page["total"], 5,
        "total counts every match, not just the page"
    );
    let page_ids: Vec<i64> = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_i64().unwrap())
        .collect();
    assert_eq!(page_ids, vec![3, 2]);

    assert_eq!(get(base, "/api/votes?value=7").0, 400);

    // --- per-day counts cover the whole corpus with no gaps ---
    let (days_status, days_body) = get(base, "/api/days");
    assert_eq!(days_status, 200);
    assert!(
        days_body["older"].is_null(),
        "nothing in this corpus predates the window"
    );
    let days = days_body["days"].as_array().unwrap();
    assert!(days.len() <= 60, "the chart window is capped");
    let day_re = regex::Regex::new(r"^\d{4}-\d{2}-\d{2}$").unwrap();
    assert!(days
        .iter()
        .all(|d| day_re.is_match(d["day"].as_str().unwrap())));
    let total: i64 = days.iter().map(|d| d["count"].as_i64().unwrap()).sum();
    assert_eq!(total, 7);
    // days are contiguous and sorted: each entry is exactly one day after the previous
    for pair in days.windows(2) {
        let prev = rekorderlig::dates::parse_day(pair[0]["day"].as_str().unwrap()).unwrap();
        let next = rekorderlig::dates::parse_day(pair[1]["day"].as_str().unwrap()).unwrap();
        assert_eq!(next - prev, 86400);
    }
}

#[test]
fn a_handler_panic_does_not_wedge_later_requests() {
    // The P1 from review: a malformed newest model payload made the first
    // GET /api/stats 500 (contained), but the panic unwound while the database
    // guard — and, mid-parse, the model-cache guard — was held. Both mutexes
    // were poisoned, and every later database-backed route died on PoisonError
    // until the process restarted. Locks now recover with their invariants
    // restored, so a bad row costs 500s on the routes that read it, never the
    // process.
    let server = start("api-poison", None);
    seed_api_stories(&server.app);
    let base = &server.base;

    {
        let conn = server.app.db.lock().unwrap();
        conn.execute(
            "INSERT INTO models (user_id, rev, trained_at, n_votes, payload)
             VALUES (1, 1, 1, 6, 'not json')",
            &[],
        )
        .unwrap();
    }

    assert_eq!(get(base, "/api/stats").0, 500, "a bad payload is a 500");
    assert_eq!(
        get(base, "/api/stats").0,
        500,
        "and stays a 500 — the second request must not die on a poisoned mutex"
    );
    assert_eq!(
        get(base, "/api/votes").0,
        200,
        "routes that never load the model keep working"
    );

    // Fixing the data fixes the app in place — no restart. A valid revision on
    // top of the bad one also proves the model cache still loads and caches.
    // (lock_db, not lock().unwrap(): the raw mutex genuinely is poisoned after
    // the contained panics above — recovering from that is the point.)
    {
        let conn = server.app.lock_db();
        let payload = json!({
            "model": {
                "version": 1, "names": ["__bias__", "w:rust"], "counts": [6, 3],
                "weights": [0.1, 0.9], "nExamples": 6, "nPos": 3, "nNeg": 3,
                "options": {"epochs": 60, "lr": 0.35, "l2": 0.0002, "minCount": 1, "seed": 1}
            },
            "metrics": null,
        });
        conn.execute(
            "INSERT INTO models (user_id, rev, trained_at, n_votes, payload) VALUES (1, 2, 2, 6, $1)",
            &[&payload.to_string()],
        )
        .unwrap();
    }
    let (status, body) = get(base, "/api/stats");
    assert_eq!(status, 200);
    assert_eq!(
        body["model"]["rev"].as_i64(),
        Some(2),
        "the good revision loads and is served"
    );
}

#[test]
fn an_unreachable_database_costs_500s_not_worker_threads() {
    // Issue #105. The session lookup ran before the panic guard, and a
    // failed reconnect panicked inside the retry — so while `rekorderlig-db`
    // was restarting, every request that carried a cookie killed a worker.
    // Four workers, then a process that accepts TCP and answers nothing.
    let server = start("api-db-down", Some("op-token"));
    let base = &server.base;
    let cookie = ("cookie", "rk_token=anything");
    // Slow enough for a real answer, fast enough to fail a hung server.
    let get_with_cookie = |path: &str| {
        let result = ureq::get(&format!("{base}{path}"))
            .set(cookie.0, cookie.1)
            .timeout(std::time::Duration::from_secs(5))
            .call();
        match result {
            Ok(res) => res.status(),
            Err(ureq::Error::Status(status, _)) => status,
            Err(e) => panic!("no answer at all: {e}"),
        }
    };

    assert_eq!(
        get(base, "/healthz").0,
        200,
        "the check passes while the database is up"
    );
    assert_eq!(
        get_with_cookie("/api/stats"),
        401,
        "an unknown session is turned away"
    );

    server._db.shut();
    // More requests than workers. Each one used to take a thread with it;
    // the fifth would then wait for an answer that never comes.
    for _ in 0..6 {
        assert_eq!(
            get_with_cookie("/api/stats"),
            500,
            "the outage is a 500, not a dead worker"
        );
    }
    assert_eq!(
        get_with_cookie("/login?t=x"),
        500,
        "the doors are guarded too"
    );
    assert_eq!(get_with_cookie("/invite/x"), 500);
    assert_eq!(get(base, "/healthz").0, 503, "and the check says so");

    server._db.reopen();
    assert_eq!(get(base, "/healthz").0, 200, "back without a restart");
    assert_eq!(
        get_with_cookie("/api/stats"),
        401,
        "sessions are looked up again"
    );
}

#[test]
fn stats_carry_the_build_identity() {
    // The Brain tab prints what code it is looking at. The commit and build
    // time are baked in by the Docker build (`GIT_SHA`, `BUILD_TIME`) and are
    // absent in a plain `cargo test`, so here the shape is the assertion: the
    // keys must exist, `app` is Cargo's version, and the two build-time fields
    // are null rather than missing, so the client can tell "dev build" from
    // "server too old to say".
    let server = start("api-version", None);
    let version = &get(&server.base, "/api/stats").1["version"];
    assert_eq!(version["app"], env!("CARGO_PKG_VERSION"));
    assert!(version.get("commit").is_some(), "commit key missing");
    assert!(version.get("builtAt").is_some(), "builtAt key missing");
    assert!(version["commit"].is_null() || version["commit"].is_string());
    assert!(version["builtAt"].is_null() || version["builtAt"].is_i64());
}

/// A raw static fetch: status, ETag, and how many bytes came back.
fn fetch_static(
    base: &str,
    path: &str,
    if_none_match: Option<&str>,
) -> (u16, Option<String>, usize) {
    let mut req = ureq::get(&format!("{base}{path}"));
    if let Some(tag) = if_none_match {
        req = req.set("if-none-match", tag);
    }
    let res = match req.call() {
        Ok(res) => res,
        Err(ureq::Error::Status(_, res)) => res,
        Err(e) => panic!("transport error: {e}"),
    };
    let status = res.status();
    let etag = res.header("etag").map(str::to_string);
    let mut body = Vec::new();
    res.into_reader().read_to_end(&mut body).expect("body");
    (status, etag, body.len())
}

#[test]
fn a_static_file_revalidates_instead_of_being_downloaded_again() {
    // `cache-control: no-cache` means "revalidate before reusing", which saves
    // nothing without a validator to revalidate against: every visit used to
    // re-download every file in full, and the front end is a dozen modules.
    let server = start("api-etag", None);
    let base = &server.base;

    let (status, etag, first) = fetch_static(base, "/app.js", None);
    assert_eq!(status, 200);
    let etag = etag.expect("a static file must carry an ETag");
    assert!(first > 0, "the first request should carry the file");

    // The same file, with the tag the server just handed out.
    let (status, back, len) = fetch_static(base, "/app.js", Some(&etag));
    assert_eq!(status, 304, "an unchanged file must not be sent again");
    assert_eq!(len, 0, "a 304 must not carry a body");
    assert_eq!(
        back.as_deref(),
        Some(etag.as_str()),
        "and must still name the tag"
    );

    // A tag from some older deploy gets the file, not a 304.
    let (status, _, len) = fetch_static(base, "/app.js", Some("\"stale-1\""));
    assert_eq!(status, 200);
    assert_eq!(len, first);
}

#[test]
fn a_conditional_request_is_read_the_way_browsers_send_it() {
    // `If-None-Match` is a list, may be `*`, and entries may carry the `W/`
    // weak prefix. Reading only the bare single-tag form would answer 200 to
    // requests that should have been 304s — correct, but the cache would never
    // hit, which is the failure this whole change exists to fix and the one
    // that would not look like a bug.
    let server = start("api-etag-forms", None);
    let base = &server.base;
    let (_, etag, _) = fetch_static(base, "/styles.css", None);
    let etag = etag.expect("ETag");

    for header in [
        etag.clone(),
        format!("W/{etag}"),
        "*".to_string(),
        format!("\"other\", {etag}"),
        format!("{etag}, \"other\""),
    ] {
        let (status, _, len) = fetch_static(base, "/styles.css", Some(&header));
        assert_eq!(status, 304, "`{header}` should have matched");
        assert_eq!(len, 0);
    }

    // And one that genuinely does not match still gets the file.
    let (status, _, len) = fetch_static(base, "/styles.css", Some("\"a\", \"b\""));
    assert_eq!(status, 200);
    assert!(len > 0);
}

/// A public directory of this test's own, cleaned up with it. The real
/// `public/` is shared by every test in a parallel run, so a test that writes
/// a file into it is writing into everyone else's server.
struct TempPublic {
    path: PathBuf,
}

impl TempPublic {
    fn new(name: &str) -> TempPublic {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("data")
            .join(format!("tmp-public-{name}"));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("temp public dir");
        TempPublic { path }
    }
    fn write(&self, name: &str, body: &str) {
        std::fs::write(self.path.join(name), body).expect("write");
    }
}

impl Drop for TempPublic {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn start_serving(name: &str, public: &TempPublic) -> TestServer {
    let db = TempDb::new(name);
    let app = App::new(db.url.clone(), public.path.clone(), None);
    let handle = serve(Arc::clone(&app), "127.0.0.1:0");
    let base = format!("http://127.0.0.1:{}", handle.port);
    TestServer {
        app,
        handle,
        base,
        _db: db,
    }
}

#[test]
fn changing_a_file_changes_its_etag() {
    // The validator is size and mtime, so a rewrite has to produce a new tag —
    // otherwise a deploy would serve the old file to everyone who had it, with
    // no way to bust it short of a rename.
    let public = TempPublic::new("etag-change");
    public.write("probe.txt", "one");
    let server = start_serving("api-etag-change", &public);

    let (status, first, _) = fetch_static(&server.base, "/probe.txt", None);
    assert_eq!(status, 200);
    assert!(first.is_some());

    // A different length, and a later mtime.
    std::thread::sleep(std::time::Duration::from_millis(20));
    public.write("probe.txt", "two words");
    let (_, second, _) = fetch_static(&server.base, "/probe.txt", None);
    assert_ne!(first, second, "the tag survived a rewrite");

    // The old tag must now miss, so the new bytes are actually sent.
    let (status, _, len) = fetch_static(&server.base, "/probe.txt", first.as_deref());
    assert_eq!(status, 200);
    assert_eq!(len, "two words".len());
}
