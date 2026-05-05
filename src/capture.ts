import { captureFirehose } from './firehose.js';
import { computeStats, logStats, anonymize } from './analytics.js';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { AnonymizedEvent, EventStats, FirehoseEvent } from './types.js';

const CAPTURE_MINUTES = Number(process.env.CAPTURE_MINUTES ?? 5);
const CAPTURE_MS = CAPTURE_MINUTES * 60 * 1000;
const CAPTURE_DIR = 'captures';

export interface CaptureFile {
  capturedAt: string;
  durationMs: number;
  events: AnonymizedEvent[];
  stats: EventStats[];
}

async function main() {
  console.log('╔═══ ATPROTO FIREHOSE CAPTURE ═══╗');
  console.log(`Capturing for ${CAPTURE_MINUTES} minutes... (Ctrl+C to stop early)\n`);

  let raw: FirehoseEvent[] = [];
  try {
    raw = await captureFirehose(CAPTURE_MS);
  } catch {
    console.log('\nCapture interrupted');
  }

  if (raw.length === 0) {
    console.log('No events captured. Exiting.');
    process.exit(1);
  }

  console.log(`\n📊 Captured ${raw.length.toLocaleString()} events`);

  const stats = computeStats(raw, CAPTURE_MS);
  logStats(stats);

  console.log('Anonymizing...');
  const events = raw.map(anonymize);

  mkdirSync(CAPTURE_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = join(CAPTURE_DIR, `firehose-${stamp}.json`);

  const payload: CaptureFile = {
    capturedAt: new Date().toISOString(),
    durationMs: CAPTURE_MS,
    events,
    stats,
  };

  writeFileSync(outPath, JSON.stringify(payload));
  console.log(`\n✅ Wrote ${events.length.toLocaleString()} anonymized events → ${outPath}`);
  console.log(`   Replay with: npm run play -- ${outPath}\n`);
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
