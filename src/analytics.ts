import * as crypto from 'crypto';
import { FirehoseEvent, AnonymizedEvent, EventStats } from './types.js';

/**
 * Compute per-type counts and rates from captured events.
 */
export function computeStats(events: FirehoseEvent[], durationMs: number): EventStats[] {
  const counts = new Map<string, number>();
  for (const e of events) {
    counts.set(e.type, (counts.get(e.type) || 0) + 1);
  }

  const rateDivider = durationMs / 1000;
  return Array.from(counts.entries())
    .map(([type, count]) => ({
      type,
      count,
      ratePerSec: +(count / rateDivider).toFixed(4),
    }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Log stats to terminal.
 */
export function logStats(stats: EventStats[]) {
  console.log('\n═══════════════════════════════════════════════════');
  console.log('  EVENT TYPE ANALYSIS (30 min window)');
  console.log('═══════════════════════════════════════════════════');
  for (const s of stats) {
    const bar = '█'.repeat(Math.min(Math.round(s.ratePerSec * 10), 50));
    console.log(`  ${s.type.padEnd(12)}  ${s.count.toString().padStart(6)}  ${s.ratePerSec.toFixed(3)}/s  ${bar}`);
  }
  console.log('═══════════════════════════════════════════════════\n');
}

/**
 * Anonymize a firehose event: hash the DID, strip content, extract op info.
 */
export function anonymize(event: FirehoseEvent): AnonymizedEvent {
  const did = String((event.raw as any)?.did || (event.raw as any)?.repo || '');
  const didHash = crypto.createHash('sha256').update(did).digest('hex').substring(0, 16);

  const ops = Array.isArray(event.raw.ops) ? event.raw.ops : [];
  const op = ops[0] || {};

  return {
    id: crypto.randomUUID(),
    didhash: didHash,
    eventType: event.type,
    opAction: String((op as any)?.action || ''),
    opPath: String((op as any)?.path || ''),
    contentPreview: truncate(String((op as any)?.cid || ''), 32),
    timestamp: event.timestamp,
  };
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.substring(0, max) + '…' : s;
}
