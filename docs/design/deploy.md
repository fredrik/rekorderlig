# Deploy

Why the deploy is shaped the way it is: two apps, one app machine, a
scheduled machine for freshness, dump-based backups and previews. The shape
itself is summarised in CLAUDE.md; this file is the reasoning.

## Build identity

Both deploys pass `--build-arg GIT_SHA` and `--build-arg BUILD_TIME` so the
binary knows which commit it is (see `src/version.rs`); the answer is the
last line of Brain's Data panel, the first line of the boot log in
`fly logs`, and `version` on `GET /api/stats`. "Built" is the image build
time, which is within a minute of the deploy in this pipeline — nothing at
runtime knows when `fly deploy` ran, and the machine's own start time
changes on every suspend and resume. The preview passes the PR **head**
sha, not `GITHUB_SHA`, which on a pull_request event is a merge commit that
exists nowhere you can link to. The Dockerfile declares the two args
*after* the dependency layer so they don't recompile the world.

## The tests are in front of the deploy, not beside it

`Deploy` and `CI` used to trigger on the same event — `push: branches:
[main]` — and run as two independent workflows. Nothing connected them, so a
merge to `main` started `flyctl deploy` and `cargo test` at the same moment
and shipped whatever the build produced, whatever the tests went on to say.
A red `main` was a notification, not a brake.

That was survivable only because of the check on the pull request, which
does gate the merge button. Two paths get past it, and both land straight on
production:

- a **direct push to `main`** — no PR, and no branch protection requiring
  one;
- a merge whose **base moved after the PR's last run**. The merge commit is a
  combination neither run tested; under the old shape it was tested in
  parallel with its own deploy, which is to say afterwards.

The fix is the smallest of the three options the issue weighed: `deploy`
`needs:` a `test` job in the same workflow, so the tests run on the pushed
commit and the deploy is a downstream job that never starts if they fail.
`workflow_run` was the alternative — trigger `Deploy` when `CI` succeeds —
and it keeps the workflows separate at the price of the usual awkwardness:
runs attributed to a commit view that is not the one under test, re-runs
that need the upstream run, and permissions that behave differently. Branch
protection is worth having as well, but it only closes the first hole; the
stale base survives it.

`ci.yml` then loses its `push: [main]` trigger. Keeping it would run the
suite twice on every merge, and the copy nothing gates is the one that reads
as reassurance while meaning nothing.

The two gates share **one definition** of the suite:
`.github/workflows/tests.yml`, a `workflow_call` workflow holding the
Postgres service and the two commands, called by `CI` on a pull request and
by `Deploy` on `main`. Duplicating those steps into `deploy.yml` would have
been fewer files and one more thing to keep identical — and the copy that
drifted would be the copy guarding production. The nesting shows up in check
names (`CI / test / test`), which is what a required-status-check rule must
name if one is added.

The deploy workflow's `concurrency: deploy` now covers its test job too, so
two merges in quick succession queue rather than race. That was already true
of the deploys themselves and is the behaviour worth having: the second
deploy should carry the second commit's verdict.

Previews stay ungated on purpose. `preview.yml` deploys a PR's app on the
same terms as before, because a broken preview costs a PR comment and is
destroyed when the PR closes.

## Two apps (and a third for backups), and exactly one app machine

The deploy passes `--ha=false`, because a deploy that finds no machines
otherwise creates two, and `Syncer` refuses a concurrent run only within its
own process — a second machine makes "one sync at a time" unenforceable.
(The model cache revalidates against each user's `MAX(rev)` and the round
lives on `users`, so those are already safe across processes; the syncer is
the one that is not — and now the trainer's `MAX(rev) + 1` allocation, which
counts on being the only writer.) This went unnoticed for as long as the app had one machine
created before the workflow existed: deploys updated it in place and the
create-two default never fired.

`rekorderlig` (`Dockerfile`, `fly.toml`) is the app machine and holds
nothing — no volume, no data — so it can be destroyed and redeployed without
losing a vote. `rekorderlig-db` (`fly.db.toml`) is stock
`postgres:17-alpine` on a volume, publishing **no services**: the only way
in is 6PN, the organisation's private WireGuard mesh, where it answers as
`rekorderlig-db.internal:5432`. Anything outside that mesh — a laptop, a CI
runner — reaches it through `fly proxy`, which is why
`scripts/fly-pg-proxy.sh` exists. `DATABASE_URL` is a secret on the app,
since it carries a password. Not Fly Postgres and not a managed provider:
this is a single-user app whose whole database is tens of megabytes, and the
operational surface of anything larger would dwarf it. The third app,
`rekorderlig-backup`, is one scheduled machine and no services; the
Backups section says why it is an app of its own.

No TLS on that connection, deliberately. 6PN is already encrypted end to
end, and the alternative pulls rustls and a certificate story into a binary
whose whole shape is one static musl file. `connect()` in `src/db.rs` is the
one place that changes if this ever has to cross a public network.

One machine has a failure mode of its own, seen 2026-10-29: Fly migrates a
machine off a host it is draining, and the host it lands on then runs out of
shared CPU. A Machine is pinned to its host and the proxy never relocates
it, so the site stays down until someone moves it. The signature is a
machine in `stopped` with its event log alternating `start/proxy` and
`crash/flyd exit_code=0` a few seconds apart, no `app[...]` lines in
`fly logs` at all — the binary never ran — and the proxy saying
`insufficient CPUs available to fulfill request on the current host`.
`fly machine start <id>` answers "lack of capacity" and names the fix:

```
fly machine clone <id>        # lands on a host with room, same group and config
fly machine destroy <id>      # the old one, once the clone answers /healthz
```

The destroy keeps the one-machine invariant above; the clone holds nothing,
so nothing is lost. Two machines would ride this out on their own, and the
one-machine design is kept anyway for the suspend-when-idle savings. If the
sync machine shares the starved host, `scripts/fly-sync-machine.sh`
recreates it.

## Backups

Backups are a nightly `pg_dump -Fc`, encrypted, in a private Tigris bucket.
SQLite needed no counterpart — Fly snapshots the volume daily and the
database was one file on it — but a volume snapshot of a running Postgres
is a crash-consistent copy that needs recovery, not a backup you can read.
Rehearse a restore quarterly; the restore section below says how. A backup
nobody has restored is not a backup.

The dump runs **on Fly, not on GitHub**: a third app, `rekorderlig-backup`,
holding one scheduled machine (`scripts/fly-backup-machine.sh`, a
reconciler in the sync machine's image) that runs `scripts/backup/run.sh`
from `Dockerfile.backup` once a day. `scripts/setup/fly-backup.sh` creates
the app, the bucket and the secrets, once. It is its own app and not a
third machine in `rekorderlig` because Fly hands an app's secrets to every
machine it owns, and the bucket's keys must not reach the app machine: the
thing being backed up should not be able to delete its backups.

For its first two months the backup was a GitHub workflow keeping the dump
as a workflow artifact, and that shape failed twice over. The artifact
store of a public repository is readable by every GitHub account, so the
week the job first worked it published production in full to anyone who
looked (#104); encryption closed that, but the ciphertexts stayed on
display and the workflow was switched off for three weeks out of caution.
And reaching the database from a runner takes `fly proxy`, which takes an
org-scoped Fly token in GitHub — a credential that could create or destroy
any app, held to do a read-only dump. The machine on 6PN needs neither: it
holds the `preview_reader` role's URL and an Editor key for the one bucket.

The dump is still **encrypted**, bucket privacy or not. A preview can scrub
`users.email`, `sessions`, `login_links` and `invites` because a preview
only needs the corpus and the votes; a backup needs the users too, so it
cannot — and a private bucket is one setting from a public one. `pg_dump`
is piped straight into `age -r $BACKUP_AGE_RECIPIENT`, so no plaintext
ever exists; the job refuses to run with the recipient unset, and checks
the age header before uploading. The public key is the repository
*variable* of that name (it can only encrypt), which the reconciler reads
and sets on the machine; the private key is in 1Password and nowhere on
Fly or GitHub. `scripts/backup-age-key.sh` mints a pair and sets the
variable; it refuses to replace a key that is already set unless told
`--rotate`.

Retention is a lifecycle rule on the bucket, ninety days, set by the setup
script. GitHub's artifact ceiling made ninety a floor; here it is a choice,
and raising it costs cents — the reason to keep it short is key rotation,
since a kept backup must stay decryptable.

A scheduled machine that fails is silent, and so is one that was destroyed
or never created. `.github/workflows/backup-check.yml` is the dead man's
switch: every day it lists the bucket with a key that can only read it,
and opens an issue labelled `backup-failed` (or comments on the open one)
when the newest object is over 36 hours old or is not an age ciphertext.
That key is the one piece made by hand: a Tigris access key with the
ReadOnly role on this bucket alone, created in the Tigris dashboard
(`fly storage dashboard rekorderlig-backups`) and stored as the GitHub
secrets `BACKUP_READER_ACCESS_KEY_ID` and `BACKUP_READER_SECRET_ACCESS_KEY`.
The Editor key the machine holds never goes to GitHub. A rotated
`preview_reader` password reaches the machine through
`scripts/setup/fly-secrets.sh`, which sets `BACKUP_DATABASE_URL` alongside
the others.
Thirty-six and not twenty-four, because the machine's interval is anchored
at its creation and GitHub's cron runs hours late, so the two drift past
each other on an ordinary day. Close the issue once a check has passed.

To restore: download the object (`fly storage dashboard rekorderlig-backups`,
or `aws s3 cp --endpoint-url https://t3.storage.dev` with a key for the
bucket), then

```
createdb rk_restore_test
age -d -i rekorderlig-backup.key rekorderlig-*.dump.age \
  | pg_restore --no-owner -d rk_restore_test
DATABASE_URL=postgres://localhost/rk_restore_test cargo run -- stats
```

The vote counts and the model revision must match production's Brain tab.

## Keeping the corpus fresh

Machines **suspend** to RAM when idle (`fly.toml`), so the process is frozen
between visits. Nothing in-process fetches on a timer (there is no
`REFRESH_HOURS` any more — a timer that only ticks while awake was never a
freshness guarantee). Keeping the corpus fresh is external, and the outside
is now a **Fly scheduled machine** rather than a GitHub cron: a second
machine in the same app, `--schedule hourly`, running
`rekorderlig sync-remote`, which POSTs `/api/sync` for today (the request
wakes the app machine) and waits. `scripts/fly-sync-machine.sh` owns its
shape; `.github/workflows/deploy.yml` runs it after every deploy.

Three properties of that trigger decide how it is maintained, and all three
are why it is a reconciler script and not a one-off command:

- The schedule is an **interval anchored at machine creation**, not a cron
  expression. Recreating the machine moves the run, so the script rebuilds
  it only when the image, schedule, restart policy, command or environment
  actually differ.
- `fly deploy` does not manage it. A schedule cannot be expressed in
  `fly.toml`, and giving it a process group there would have deploy start a
  machine whose whole job is to exit — so it lives outside the deploy, which
  is free to leave it alone, wipe its schedule, or destroy it. The reconcile
  step after each deploy makes all three outcomes the same.
- It is in the **same app** (Fly injects `AUTH_TOKEN` into every machine the
  app owns, so there is no second copy of the secret) and it is a **separate
  machine**. It could reach the database directly now that the database is
  not a file on one volume — it deliberately does not. `sync-remote` is an
  HTTP poke, so the trigger holds no credential and no schema, and the app
  it wakes stays the only writer.

The failure signal moved with it: no red Actions run, but a non-zero exit in
`fly logs`, `lastError` on `GET /api/sync`, and a stale "last fetched" line
in the Brain tab.

## The health check

`fly.toml` has one `[[http_service.checks]]`, a GET at `/healthz` every
fifteen seconds, and the route answers with one `SELECT 1` through the `Db`
wrapper: 200 when the database answers, 503 when it does not. The route
takes no session and serves no file; it exists for the check and for
nothing else. It has its own connection (`App::health`), not the request
path's: a handler holding that one for longer than the check's five
seconds — a statement running toward `statement_timeout` — would otherwise
have the one machine reported unhealthy, and the proxy stop routing to it,
while the database was fine.

Why it exists is issue #105. `handle()` guarded the route with
`catch_unwind`, but the session lookup and the two doors ran *before* the
guard, and a reconnect that failed panicked inside the retry. So while
`rekorderlig-db` was restarting, every request that carried a cookie killed
a worker thread. Four workers, four requests, and then a process that still
accepted TCP connections and never answered one — with nothing to notice,
because there was no check. Three things changed together, and each covers
a case the other two do not:

- Everything after parsing the URL runs under the one `catch_unwind` in
  `handle()`, so a panic anywhere in a request is a 500 and the worker keeps
  serving. `Db::reconnect` is fallible, so an outage is a run of 500s rather
  than a run of panics at all — and every connect has a five-second timeout
  (`CONNECT_TIMEOUT` in `src/db.rs`, unless `DATABASE_URL` sets its own),
  because an unreachable *host* would otherwise park each reconnect on the
  TCP handshake for the kernel's two minutes, holding the request-path
  mutex, and the run of 500s would be a hang.
- A worker thread that does die takes the process with it (the watchdog in
  `serve()`), so the failure is a restart in `fly logs`, not a hang.
- The check catches what the other two cannot: a binary that panics at boot
  (a bad `DATABASE_URL`, a migration panic, the schema-version assert). The
  deploy log used to report "good state" when the machine reached `stopped`,
  so that shipped green.

The check runs from the host against the machine's private address, not
through the proxy, so it is not traffic: it neither keeps a machine awake
past `auto_stop_machines = "suspend"` nor wakes a suspended one. If the
machine ever stops suspending, this is the first thing to suspect.

## What `fly logs` says

One line per request, from the one exit of `handle()` in `src/server.rs`:

```
GET /api/feed 200 14ms u1
GET /invite/<token> 303 5ms
POST /api/sync 202 1ms op
```

Method, pathname, status, elapsed time, and the caller — a user as `u<id>`,
the operator as `op`, nobody as nothing. Until 2026-09 the server logged only
its own failures, so a client hammering it with requests that *succeeded*
left no trace at all; a Safari tab pegged at 100% CPU was the occasion for
adding this, and the log is what would have told a request loop apart from
a rendering one. Two things are kept out on purpose: the GET parameters,
because `/login?t=` carries a login token, and the path segment of
`/invite/`, because an invite's token *is* its URL. Nothing personal goes in
either — a user id, not a name or an address — so the log stays readable by
anyone who can read `fly logs`.

The front end's half of the same incident is `API_TIMEOUT_MS` in
`public/dom.js`: every request carries a deadline, so a fetch that stalls
(the machine mid-suspend, a socket that died) ends in an error the view can
show, not a spinner turning indefinitely under a blurred tab bar.

## Previews

The PR preview workflow seeds each preview with **production's data**: on
first deploy it creates `preview_pr_<n>` on the same database machine and
restores a fresh `pg_dump` of production into it, then `ANALYZE`s (without
statistics the training queue seq-scans the whole corpus per card — correct,
and slow enough to look like a bug). Every deploy still kicks one plain-curl
sync to top up today's stories; a preview is thrown away and does not want
an hourly machine of its own. The close job drops that database *and sweeps
any left behind by earlier PRs* — the job can be skipped entirely (a fork
PR, a failed run, Fly down), and an orphaned preview database is invisible
until the volume fills.

The apps need the same sweep, and for a worse reason: for some closes GitHub
creates **no run at all**. It cannot build the PR's merge ref when the head
branch is deleted within seconds of closing (`gh pr close --delete-branch`),
when the PR conflicts with its base, or when a stacked PR is auto-closed by
its base branch going away — and then it silently skips the workflow rather
than running it. Five suspended `rekorderlig-pr-*` apps had collected that
way by October 2026, each still holding a volume. So
`scripts/ci/sweep-preview-apps.sh` lists every `rekorderlig-pr-<n>`, asks
GitHub for PR *n*'s state, and destroys the closed and merged ones. It runs
at the end of **both** jobs: the close job for the usual case, the deploy
job so that a push to any PR clears what an unrun close left behind. A
failed destroy there is a warning, not a red deploy for an unrelated PR.

Seeding happens **on first deploy only**, so a redeploy keeps whatever the
preview holds — including votes cast while trying the change out, which is
the point. There is deliberately no script for refreshing one in place: that
would be a second copy of the seed, pointed at a live database, run from a
laptop holding a production dump. To start a preview over, drop its
`preview_pr_<n>` (`scripts/fly-pg-proxy.sh`, then `DROP DATABASE ... WITH
(FORCE)` as `preview_admin`) and re-run the deploy — the seed step finds no
database and takes a fresh snapshot.

When the seed step fails with a foreign key to `stories` — `pg_restore`
loads rows first and adds constraints last, and one row in `scores` or
`votes` whose story is missing fails the constraint and rolls the whole
restore back — **production has lost stories**, not gained bad rows.
Nothing in the app can write such a row: every score comes from a `SELECT`
on `stories`, and nothing deletes from it. The one time it happened
(2026-10-21) the Fly volume had dropped disk blocks holding about 185 of
2026-10-16's stories, `pg_resetwal` discarded the WAL that would have
rebuilt them, and 218 `scores` rows were left pointing at nothing. The
orphan ids say which days: query the rows `scores` holds that `stories`
does not, read the day off a neighbouring id, and run `rekorderlig
backfill` for those days against production. The upsert restores the
stories, scores them for every user, and the orphans become ordinary rows
again — no `DELETE`, because the orphan is the only evidence, and a vote
for a story that is merely missing is a judgement to keep. Then
`pg_amcheck --heapallindexed` as the superuser, to know the rest of the
heap is sound. Deleting orphans is for stories HN itself no longer has.

That check leaves the `amcheck` extension installed in production, and the
seed once died on it: `preview_admin` is no superuser, so its `CREATE
EXTENSION` was refused and the restore rolled back to an empty preview. The
dump therefore leaves every extension out (`--exclude-extension='*'`). The app
uses none; the day it needs one, the seed has to let that one through.

A preview is a copy of production, so two things are taken out of the copy
before it serves anyone: `users.email` (the one personal column) and the
credential tables (`sessions`, `login_links` — hashes of production's
logins, but a preview has no business honouring them). The deploy then mints
its own way in: a login link for user 1 with a hundred uses, through
`POST /api/users/1/link` with the preview's operator token, and that is the
link in the PR comment. Opening it signs the reader in as the owner's copy
and shows the real votes and model, exactly as before; spending or rotating
it touches nothing in production, since they are different databases.

Two credentials do the preview work and neither is production's:
`preview_reader` can only read `rekorderlig`, `preview_admin` can only
CREATEDB and owns nothing else. `scripts/setup/fly-db.sh` creates them.
"Read" means tables **and sequences**: `pg_dump` reads `last_value` off every
sequence to restore it, and the identity column on `users` owns one
(`users_id_seq`; `models_rev_seq` went with multi-user, since `rev` is
allocated per user now), so a reader granted tables alone connects fine and
the seed dies on the sequence. It has bitten twice for that reason — the
grant was fixed for `models_rev_seq`, then multi-user added `users_id_seq`
and the seed broke again — so the rule is every sequence, never a named one.
`scripts/setup/fly-secrets.sh` checks, as the owner, that the reader can SELECT
every table and sequence before it sets any secret.
