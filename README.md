# atproto-firehose-benchmark

Capture the AT Protocol (Bluesky) firehose, replay it against a Postgres database at the original pace, and render a video visualization of insert outcomes.

## What it does

1. **Capture** — Subscribe to the Bluesky firehose WebSocket (`bsky.network/xrpc/com.atproto.sync.subscribeRepos`), decode CBOR frames, anonymize each event (SHA-256 hash of DID, content stripped to a CID preview), and write a timestamped JSON file to `captures/`.
2. **Playback** — Read a capture, set up a `firehose_events` table, and stream `INSERT`s into Postgres at the same wall-clock cadence the events arrived. A bounded connection pool (`POOL_MAX`) and per-statement timeout (`INSERT_TIMEOUT_MS`) determine how the database holds up under load.
3. **Render** — Produce an MP4 in `output/` showing accepted vs. rejected inserts and per-type event rates over the run.

## Usage

```bash
npm install

# Capture (default 5 minutes; override with CAPTURE_MINUTES)
npm run capture

# Replay the most recent capture
npm run play

# Replay a specific capture
npm run play -- captures/firehose-2026-05-05T17-48-40-402Z.json
```

## Configuration

| Env var              | Default     | Purpose                                                 |
| -------------------- | ----------- | ------------------------------------------------------- |
| `DATABASE_URL`       | _(unset)_   | Hosted Postgres connection string. If unset, uses local `postgres@localhost:5432/atproto_demo` and creates the DB on first run. |
| `CAPTURE_MINUTES`    | `5`         | How long `npm run capture` runs.                        |
| `POOL_MAX`           | `500`       | Max concurrent in-flight inserts during playback.       |
| `INSERT_TIMEOUT_MS`  | `500`       | Postgres `statement_timeout` for each insert.           |

The `statement_timeout` is set per pooled client on first checkout (not via libpq's `-c` startup option) so the playback works against PgBouncer / Supabase transaction-mode poolers without triggering `08P01 protocol_violation`. Note: in transaction-mode pooling, session state can reset between checkouts — use session mode or a direct URL for accurate timeout enforcement.

## Layout

```
src/
  capture.ts     # firehose → captures/*.json
  playback.ts   # captures/*.json → Postgres + video
  firehose.ts   # WebSocket + CBOR decode
  analytics.ts  # stats + anonymization
  db.ts         # pool config, table setup, insert
  video.ts     # frame builder + MP4 render
  types.ts
captures/        # anonymized event captures (committed)
output/          # rendered MP4s + insert error logs (gitignored)
```

## Schema

```sql
CREATE TABLE firehose_events (
  id          SERIAL PRIMARY KEY,
  did_hash    VARCHAR(32)  NOT NULL,
  event_type  VARCHAR(64)  NOT NULL,
  op_action   VARCHAR(32),
  op_path     VARCHAR(512),
  content_preview VARCHAR(128),
  ts          BIGINT       NOT NULL,
  inserted_at TIMESTAMPTZ  DEFAULT NOW()
);
```

The table is dropped and recreated at the start of each playback run.

## Output

Per playback run:
- `output/firehose_<timestamp>.mp4` — visualization
- `output/insert-errors-<timestamp>.log` — full per-error log if any inserts failed (terminal shows an aggregated breakdown by error code)
