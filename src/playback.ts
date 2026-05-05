import { setupTable, poolConfig } from './db.js';
import { buildFrames, renderVideo } from './video.js';
import { Pool } from 'pg';
import { readFileSync, readdirSync, mkdirSync, createWriteStream } from 'fs';
import { join } from 'path';
import type { AnonymizedEvent } from './types.js';
import type { CaptureFile } from './capture.js';

const INSERT_TIMEOUT_MS = Number(process.env.INSERT_TIMEOUT_MS ?? 500);
const POOL_MAX = Number(process.env.POOL_MAX ?? 500);
const CAPTURE_DIR = 'captures';

export type Outcome = { ok: boolean; durationMs?: number };

async function streamInsert(events: AnonymizedEvent[]): Promise<{ accepted: number; rejected: number; outcomes: Outcome[] }> {
  const pool = new Pool(poolConfig({
    max: POOL_MAX,
  }));

  // statement_timeout is set per-checkout the first time we see each client.
  // We avoid libpq's `-c` startup option because PgBouncer / Supabase poolers
  // reject it (08P01 protocol_violation). Tracking with WeakSet keeps the
  // SET to one extra roundtrip per connection lifetime, not per query.
  // Note: in *transaction*-mode poolers session state resets between
  // checkouts; for accurate timeout enforcement use session-mode or direct URL.
  const initializedClients = new WeakSet<import('pg').PoolClient>();
  async function timedInsert(text: string, values: unknown[]): Promise<void> {
    const client = await pool.connect();
    try {
      if (!initializedClients.has(client)) {
        await client.query(`SET statement_timeout = ${INSERT_TIMEOUT_MS}`);
        initializedClients.add(client);
      }
      await client.query(text, values);
    } finally {
      client.release();
    }
  }

  const outcomes: Outcome[] = new Array(events.length);
  const inflight: Promise<void>[] = [];
  let accepted = 0;
  let rejected = 0;
  let completed = 0;

  // Error logging: aggregate by message, write full details to a log file.
  mkdirSync('output', { recursive: true });
  const logPath = `output/insert-errors-${Date.now()}.log`;
  const errLog = createWriteStream(logPath, { flags: 'a' });
  const errorCounts = new Map<string, number>();
  const seenReasons = new Set<string>();

  function recordError(idx: number, ev: AnonymizedEvent | null, err: unknown, reason: string) {
    const key = err instanceof Error ? (err as { code?: string }).code ?? err.message : String(err);
    errorCounts.set(key, (errorCounts.get(key) ?? 0) + 1);
    const ts = new Date().toISOString();
    const evType = ev?.eventType ?? 'pre-validation';
    errLog.write(`${ts}\tidx=${idx}\ttype=${evType}\treason=${reason}\terror=${key}\n`);
    if (!seenReasons.has(key)) {
      seenReasons.add(key);
      console.log(`   ⚠ first ${key} (idx ${idx})`);
    }
  }

  if (events.length === 0) {
    await pool.end();
    errLog.end();
    return { accepted, rejected, outcomes };
  }

  const t0Ev = events[0].timestamp;
  const t0Wall = Date.now();
  const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

  for (let i = 0; i < events.length; i++) {
    const idx = i;
    const ev = events[idx];

    const target = t0Wall + (ev.timestamp - t0Ev);
    const delay = target - Date.now();
    if (delay > 0) await sleep(delay);

    // timedInsert checks out a client from the pool, sets statement_timeout
    // on first use of that client, then runs the insert. Capped at POOL_MAX
    // concurrent in-flight queries.
    const startedAt = performance.now();
    const p = timedInsert(
      'INSERT INTO firehose_events (did_hash, event_type, op_action, op_path, content_preview, ts) VALUES ($1, $2, $3, $4, $5, $6)',
      [ev.didhash, ev.eventType, ev.opAction || '', ev.opPath || '', ev.contentPreview, ev.timestamp]
    ).then(
      () => { outcomes[idx] = { ok: true, durationMs: performance.now() - startedAt }; accepted++; },
      (err) => {
        outcomes[idx] = { ok: false, durationMs: performance.now() - startedAt };
        rejected++;
        recordError(idx, ev, err, 'insert');
      },
    ).finally(() => { completed++; });
    inflight.push(p);

    if ((i + 1) % 1000 === 0) {
      const pct = ((i + 1) / events.length * 100).toFixed(1);
      console.log(`   queued ${pct}% — ✓${accepted.toLocaleString()} ✗${rejected.toLocaleString()} (${completed.toLocaleString()} done)`);
    }
  }

  console.log(`   draining ${inflight.length - completed} in-flight inserts...`);
  await Promise.allSettled(inflight);
  await pool.end();

  for (let i = 0; i < outcomes.length; i++) {
    if (!outcomes[i]) outcomes[i] = { ok: false };
  }

  // Summary of error reasons.
  if (errorCounts.size > 0) {
    console.log('\n   error breakdown:');
    const sorted = [...errorCounts.entries()].sort((a, b) => b[1] - a[1]);
    for (const [reason, count] of sorted) {
      console.log(`     ${count.toLocaleString().padStart(8)}  ${reason}`);
    }
    console.log(`   full log → ${logPath}`);
  }
  errLog.end();

  return { accepted, rejected, outcomes };
}

function resolveCapturePath(arg: string | undefined): string {
  if (arg) return arg;
  const files = readdirSync(CAPTURE_DIR)
    .filter((f) => f.startsWith('firehose-') && f.endsWith('.json'))
    .sort();
  if (files.length === 0) {
    throw new Error(`No captures found in ${CAPTURE_DIR}/. Run \`npm run capture\` first.`);
  }
  return join(CAPTURE_DIR, files[files.length - 1]);
}

async function main() {
  const path = resolveCapturePath(process.argv[2]);
  console.log(`╔═══ PLAYBACK: ${path} ═══╗\n`);

  const capture: CaptureFile = JSON.parse(readFileSync(path, 'utf8'));
  console.log(`📂 ${capture.events.length.toLocaleString()} events (captured ${capture.capturedAt}, duration ${(capture.durationMs / 60000).toFixed(1)} min)`);

  console.log('Phase 1: Setting up Postgres...');
  await setupTable();

  console.log(`Phase 2: Inserting at firehose pace (timeout ${INSERT_TIMEOUT_MS}ms)...\n`);
  const { accepted, rejected, outcomes } = await streamInsert(capture.events);
  console.log(`\n📈 Inserted: ${accepted.toLocaleString()} | Rejected: ${rejected.toLocaleString()}\n`);

  console.log('Phase 3: Generating video...\n');
  const frames = buildFrames(capture.events, capture.stats, outcomes, capture.durationMs / 1000);
  const outPath = `output/firehose_${Date.now()}.mp4`;
  const finalPath = await renderVideo(frames, outPath);

  console.log(`\n✅ Done! → ${finalPath}\n`);
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
