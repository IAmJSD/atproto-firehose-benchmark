import WebSocket from 'ws';
import { decodeMultiple } from 'cbor-x';
import type { FirehoseEvent } from './types.js';

const FIREHOSE_URL = 'wss://bsky.network/xrpc/com.atproto.sync.subscribeRepos';

export function captureFirehose(durationMs: number): Promise<FirehoseEvent[]> {
  return new Promise((resolve, reject) => {
    console.log(`🔌 Connecting to ${FIREHOSE_URL}`);

    const events: FirehoseEvent[] = [];
    const startTime = Date.now();

    const ws = new WebSocket(FIREHOSE_URL);

    ws.on('open', () => {
      console.log('✅ Firehose WebSocket connected');
    });

    ws.on('message', (data: unknown) => {
      try {
        const raw = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        // cbor-x decodeMultiple wants Uint8Array and returns an array-like iterator result
        const parsed: unknown[] = [];
        const results = decodeMultiple(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)) as Iterable<unknown>;
        for (const item of results) {
          parsed.push(item);
        }
        if (!parsed.length) return;

        const envelope = parsed[0] as Record<string, unknown>;
        const body = parsed[1] as Record<string, unknown>;

        const eventType = String(envelope?.t ?? 'unknown');
        const seq = envelope?.seq as number;
        const did = String(body?.did ?? body?.repo ?? '');
        const ops = body?.ops as Record<string, unknown>[][] | null | undefined;

        const opArray = Array.isArray(ops) ? ops : [];

        events.push({
          seq: typeof seq === 'number' ? seq : 0,
          type: normalizeEventType(eventType),
          timestamp: Date.now(),
          raw: { did, ops: opArray },
        });
      } catch {
        // skip malformed frames
      }

      if (events.length % 1000 === 0) {
        const elapsed = ((Date.now() - startTime) / 1000 / 60).toFixed(1);
        console.log(`   📥 ${events.length.toLocaleString()} events in ${elapsed} min`);
      }

      if (Date.now() - startTime >= durationMs) {
        console.log(`⏱ ${durationMs / 1000 / 60} min reached — ${events.length} events captured`);
        ws.close(1000, 'done');
      }
    });

    ws.on('close', () => {
      console.log('📡 Firehose connection closed');
      resolve(events);
    });

    ws.on('error', (err: Error) => {
      console.error('❌ Firehose WebSocket error:', err.message);
      reject(err);
    });
  });
}

function normalizeEventType(raw: string): string {
  if (!raw || typeof raw !== 'string') return 'other';
  return raw.replace(/^#/, '').toLowerCase();
}
