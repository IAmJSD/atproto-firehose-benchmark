import { createCanvas } from 'canvas';
import { execSync } from 'child_process';
import { writeFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AnonymizedEvent, EventStats } from './types.js';

const FPS = 30;
const W = 720;
const H = 720;
const SQ = 16;

// Layout zones
const HEADER_H = 80;          // title + counter strip
const STATS_H = 90;           // event-type rate bars
const FOOTER_H = 30;          // progress bar
const ZONE_TOP = HEADER_H + STATS_H;
const ZONE_BOTTOM = H - FOOTER_H;
const SPAWN = { x: 20, y: ZONE_TOP + 20, w: 100, h: ZONE_BOTTOM - ZONE_TOP - 40 };
const DB = { x: W - 230, y: ZONE_TOP + 20, w: 200, h: 180 };
const REJECT = { x: W - 230, y: ZONE_BOTTOM - 170, w: 200, h: 150 };
const RATE_BAR_MAX = 200;     // cap on rate-bar pixel width
// Center column for query-time stats + graph (between SPAWN and DB/REJECT).
const QPANEL = { x: 230, y: ZONE_TOP + 20, w: 250, h: ZONE_BOTTOM - ZONE_TOP - 40 };

interface Square {
  x: number;
  y: number;
  vx: number;
  vy: number;
  targetX: number;
  targetY: number;
  color: string;
  alpha: number;
  label: string;
  phase: 'travel' | 'land' | 'bounce' | 'dead';
  life: number;
  maxLife: number;
  eventType: string;
}

interface FrameData {
  squares: Square[];
  accepted: number;
  rejected: number;
  stats: EventStats[];      // live per-type rates this frame, in stable display order
  elapsed: number;
  frameIndex: number;
  maxFrames: number;
  avgQueryMs: number;       // rolling-window average at this frame
  avgSeries: number[];      // shared ref: avgQueryMs per frame, indexed 0..maxFrames-1
}

/**
 * Build the animation timeline from events + outcomes.
 */
export function buildFrames(
  events: AnonymizedEvent[],
  stats: EventStats[],
  outcomes: Array<{ ok: boolean; durationMs?: number }>,
  captureDurationSec: number
): FrameData[] {
  // Compress 30 min into ~45 seconds of video
  const videoSec = 45;
  const totalFrames = videoSec * FPS;
  const eventsPerFrame = events.length / totalFrames;

  const frames: FrameData[] = [];
  let evIdx = 0;
  let accepted = 0;
  let rejected = 0;

  // Rolling window of recent insert durations for the avg query-time graph.
  const WINDOW = 500;
  const recentDurations: number[] = [];
  let recentSum = 0;
  const avgSeries: number[] = new Array(totalFrames).fill(0);

  // Stable display order for the rate bars: top-4 types by overall count.
  const displayTypes = stats.slice(0, 4).map((s) => s.type);

  // Sliding window over recent events for live per-type rate calculation.
  const RATE_WINDOW = 1000;
  const recentEvents: Array<{ type: string; ts: number }> = [];
  const typeCounts = new Map<string, number>();

  // Active squares that may persist across frames
  const active: Square[] = [];

  for (let f = 0; f < totalFrames; f++) {
    // Feed new events this frame
    const count = Math.max(1, Math.round(eventsPerFrame + (Math.random() - 0.5) * 2));
    for (let i = 0; i < count && evIdx < events.length; i++) {
      const ev = events[evIdx];
      const outcome = outcomes[evIdx];
      const ok = outcome?.ok ?? true;
      const dur = outcome?.durationMs;
      if (typeof dur === 'number' && Number.isFinite(dur)) {
        recentDurations.push(dur);
        recentSum += dur;
        if (recentDurations.length > WINDOW) {
          recentSum -= recentDurations.shift()!;
        }
      }

      // Update rolling per-type window.
      recentEvents.push({ type: ev.eventType, ts: ev.timestamp });
      typeCounts.set(ev.eventType, (typeCounts.get(ev.eventType) ?? 0) + 1);
      if (recentEvents.length > RATE_WINDOW) {
        const old = recentEvents.shift()!;
        typeCounts.set(old.type, (typeCounts.get(old.type) ?? 1) - 1);
      }

      evIdx++;

      if (ok) {
        accepted++;
        active.push({
          x: SPAWN.x + Math.random() * (SPAWN.w - SQ),
          y: SPAWN.y + Math.random() * (SPAWN.h - SQ),
          vx: 4 + Math.random() * 3,
          vy: (Math.random() - 0.5) * 2,
          targetX: DB.x + 20 + Math.random() * (DB.w - 40 - SQ),
          targetY: DB.y + 50 + Math.random() * (DB.h - 80 - SQ),
          color: '#22c55e',
          alpha: 1,
          label: '',
          phase: 'travel',
          life: 0,
          maxLife: 40,
          eventType: ev.eventType,
        });
      } else {
        rejected++;
        active.push({
          x: SPAWN.x + Math.random() * (SPAWN.w - SQ),
          y: SPAWN.y + Math.random() * (SPAWN.h - SQ),
          vx: 2 + Math.random() * 2,
          vy: 3 + Math.random() * 2,
          targetX: REJECT.x + Math.random() * REJECT.w,
          targetY: REJECT.y + Math.random() * REJECT.h,
          color: '#ef4444',
          alpha: 1,
          label: '✗',
          phase: 'bounce',
          life: 0,
          maxLife: 50,
          eventType: ev.eventType,
        });
      }
    }

    // Update active squares
    for (const sq of active) {
      sq.life++;

      if (sq.phase === 'travel') {
        // Move towards target
        const dx = sq.targetX - sq.x;
        const dy = sq.targetY - sq.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist > 2) {
          sq.x += (dx / dist) * sq.vx * 6;
          sq.y += (dy / dist) * sq.vx * 4;
        } else {
          sq.phase = 'land';
        }
      } else if (sq.phase === 'bounce') {
        sq.x += sq.vx * 4;
        sq.y += sq.vy * 4;
        // Slow down
        sq.vx *= 0.97;
        sq.vy *= 0.97;
        if (sq.life > 25) {
          sq.alpha -= 0.03;
        }
      } else if (sq.phase === 'land') {
        sq.alpha -= 0.05;
      }
    }

    // Remove dead squares (keep max 50 to avoid perf issues)
    while (active.length > 60) active.shift();

    const avgQueryMs = recentDurations.length > 0 ? recentSum / recentDurations.length : 0;
    avgSeries[f] = avgQueryMs;

    // Live rates: count over capture-time span of the rolling window, in stable order.
    const winSpanSec = recentEvents.length > 1
      ? Math.max(0.001, (recentEvents[recentEvents.length - 1].ts - recentEvents[0].ts) / 1000)
      : 1;
    const liveStats: EventStats[] = displayTypes.map((type) => {
      const c = typeCounts.get(type) ?? 0;
      return { type, count: c, ratePerSec: +(c / winSpanSec).toFixed(2) };
    });

    frames.push({
      squares: [...active],
      accepted,
      rejected,
      stats: liveStats,
      elapsed: +(f / FPS).toFixed(1),
      frameIndex: f,
      maxFrames: totalFrames,
      avgQueryMs,
      avgSeries,                // shared reference; populated as we go
    });
  }

  console.log(`🎞 ${frames.length} frames built for ${evIdx} events`);
  return frames;
}

/**
 * Render frames to PNGs and encode to MP4 via ffmpeg.
 */
export async function renderVideo(frames: FrameData[], outPath: string): Promise<string> {
  const frameDir = join(tmpdir(), `fh_frames_${Date.now()}`);
  mkdirSync(frameDir, { recursive: true });

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d') as import('canvas').CanvasRenderingContext2D;

  const outDir = join(outPath.split('/').slice(0, -1).join('/') || '.');
  mkdirSync(outDir, { recursive: true });

  for (let i = 0; i < frames.length; i++) {
    drawFrame(ctx, frames[i]);

    const path = join(frameDir, `${String(i).padStart(6, '0')}.png`);
    const stream = canvas.createPNGStream();
    const chunks: Buffer[] = [];

    await new Promise<void>(res => {
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        writeFileSync(path, Buffer.concat(chunks));
        res();
      });
    });

    if ((i + 1) % 100 === 0 || i === frames.length - 1) {
      console.log(`   🎨 ${((i + 1) / frames.length * 100).toFixed(0)}%  (${i + 1}/${frames.length})`);
    }
  }

  // Encode
  console.log(`🎬 ffmpeg encoding → ${outPath}`);
  execSync(
    `ffmpeg -y -framerate ${FPS} -i "${frameDir}/%06d.png" -c:v libx264 -pix_fmt yuv420p -preset medium "${outPath}"`,
    { stdio: 'inherit' }
  );

  rmSync(frameDir, { recursive: true, force: true });
  console.log(`✅ Video written to ${outPath}`);
  return outPath;
}

function fmt(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function drawFrame(ctx: import('canvas').CanvasRenderingContext2D, data: FrameData): void {
  // ── Background gradient ──
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, '#020617');
  grad.addColorStop(1, '#0c1426');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  // ── Subtle grid ──
  ctx.strokeStyle = 'rgba(56, 70, 120, 0.15)';
  ctx.lineWidth = 0.5;
  for (let x = 0; x < W; x += 50) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }
  for (let y = 0; y < H; y += 50) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }

  // ── Header: title + single counter strip ──
  ctx.fillStyle = '#475569';
  ctx.font = 'bold 13px "Courier New", monospace';
  ctx.textAlign = 'left';
  ctx.fillText('ATPROTO FIREHOSE → POSTGRES PIPELINE', 20, 24);

  const acceptRate = data.elapsed > 0 ? (data.accepted / data.elapsed) : 0;
  const rejectRate = data.elapsed > 0 ? (data.rejected / data.elapsed) : 0;

  ctx.fillStyle = '#0f172a';
  ctx.fillRect(20, 38, W - 40, 28);
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.15)';
  ctx.lineWidth = 1;
  ctx.strokeRect(20, 38, W - 40, 28);

  ctx.fillStyle = '#cbd5e1';
  ctx.font = 'bold 11px "Courier New", monospace';
  ctx.fillText(`t+${fmt(data.elapsed)}`, 30, 56);
  ctx.fillStyle = '#22c55e';
  ctx.fillText(`✓ ${data.accepted.toLocaleString()} accepted (${acceptRate.toFixed(0)}/s)`, 110, 56);
  ctx.fillStyle = '#ef4444';
  ctx.textAlign = 'right';
  ctx.fillText(`✗ ${data.rejected.toLocaleString()} rejected (${rejectRate.toFixed(0)}/s)`, W - 30, 56);

  // ── Event-type rate bars ──
  ctx.textAlign = 'left';
  const top3 = data.stats.slice(0, 4);
  ctx.font = '10px "Courier New", monospace';
  const barX = 130;
  for (let i = 0; i < top3.length; i++) {
    const s = top3[i];
    const barW = Math.min(RATE_BAR_MAX, Math.max(2, s.ratePerSec * 8));
    const y = HEADER_H + i * 18;
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(barX, y, RATE_BAR_MAX, 12);
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(barX, y, barW, 12);
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(`${s.type}`, 30, y + 10);
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(`${s.ratePerSec.toFixed(2)}/s`, barX + RATE_BAR_MAX + 8, y + 10);
  }

  // ── Spawn zone ──
  ctx.strokeStyle = 'rgba(34, 197, 94, 0.25)';
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  round(ctx, SPAWN.x, SPAWN.y, SPAWN.w, SPAWN.h, 8);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#22c55e88';
  ctx.font = '10px monospace';
  ctx.fillText('EVENTS', SPAWN.x + 10, SPAWN.y + 16);

  // ── DB vault ── (dashed outline, no fill — green to match accepted squares)
  ctx.strokeStyle = 'rgba(34, 197, 94, 0.45)';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  round(ctx, DB.x, DB.y, DB.w, DB.h, 6);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#22c55eaa';
  ctx.font = 'bold 11px monospace';
  ctx.textAlign = 'center';
  ctx.fillText('ACCEPTED', DB.x + DB.w / 2, DB.y + 18);
  ctx.fillStyle = '#86efac';
  ctx.font = '10px monospace';
  ctx.fillText(data.accepted.toLocaleString(), DB.x + DB.w / 2, DB.y + 34);

  // ── Reject zone ──
  ctx.strokeStyle = 'rgba(239, 68, 68, 0.35)';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  round(ctx, REJECT.x, REJECT.y, REJECT.w, REJECT.h, 6);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#ef4444aa';
  ctx.font = 'bold 11px monospace';
  ctx.textAlign = 'center';
  ctx.fillText('REJECTED / TOSSED', REJECT.x + REJECT.w / 2, REJECT.y + 18);
  ctx.fillStyle = '#fca5a5';
  ctx.font = '10px monospace';
  ctx.fillText(data.rejected.toLocaleString(), REJECT.x + REJECT.w / 2, REJECT.y + 34);

  // ── Squares with motion ──
  ctx.textAlign = 'left';
  for (const sq of data.squares) {
    if (sq.alpha <= 0) continue;

    ctx.save();
    ctx.globalAlpha = sq.alpha;

    // Glow
    ctx.shadowColor = sq.color;
    ctx.shadowBlur = 8;
    ctx.fillStyle = sq.color;
    ctx.fillRect(sq.x, sq.y, SQ, SQ);
    ctx.shadowBlur = 0;

    // Border brightness
    ctx.strokeStyle = 'rgba(255,255,255,0.3)';
    ctx.lineWidth = 1;
    ctx.strokeRect(sq.x, sq.y, SQ, SQ);

    // Label for rejected
    if (sq.phase === 'bounce') {
      ctx.fillStyle = '#fca5a5';
      ctx.font = '10px monospace';
      ctx.fillText(sq.label, sq.x + SQ + 3, sq.y + 14);
    }

    ctx.restore();
  }

  // ── Query-time panel (drawn last so it occludes any squares passing behind) ──
  drawQueryPanel(ctx, data);

  // ── Progress bar ──
  const pct = data.frameIndex / data.maxFrames;
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(20, H - 16, W - 40, 6);
  ctx.fillStyle = '#3b82f6';
  ctx.fillRect(20, H - 16, (W - 40) * pct, 6);
}

function round(
  ctx: import('canvas').CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number, r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawQueryPanel(
  ctx: import('canvas').CanvasRenderingContext2D,
  data: FrameData,
) {
  const { x, y, w, h } = QPANEL;

  // Panel background — opaque so traveling squares don't bleed through.
  ctx.fillStyle = '#0b1220';
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
  ctx.lineWidth = 1;
  round(ctx, x, y, w, h, 8);
  ctx.fill();
  ctx.stroke();

  // Label
  ctx.fillStyle = '#64748b';
  ctx.font = '10px "Courier New", monospace';
  ctx.textAlign = 'center';
  ctx.fillText('AVG QUERY TIME (last 500)', x + w / 2, y + 18);

  // Big number
  ctx.fillStyle = '#facc15';
  ctx.font = 'bold 32px "Courier New", monospace';
  ctx.fillText(`${data.avgQueryMs.toFixed(1)} ms`, x + w / 2, y + 52);

  // Graph area
  const gx = x + 12;
  const gy = y + 70;
  const gw = w - 24;
  const gh = h - 84;

  // Graph background + axis
  ctx.fillStyle = 'rgba(2, 6, 23, 0.6)';
  ctx.fillRect(gx, gy, gw, gh);
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.15)';
  ctx.lineWidth = 0.5;
  ctx.strokeRect(gx, gy, gw, gh);

  // Determine y-scale from the series we'll actually plot.
  const upTo = Math.max(1, data.frameIndex + 1);
  let maxVal = 1;
  for (let i = 0; i < upTo; i++) {
    if (data.avgSeries[i] > maxVal) maxVal = data.avgSeries[i];
  }
  // Round up to a nice number for headroom.
  const yMax = niceCeiling(maxVal * 1.15);

  // Horizontal gridlines + labels (3 ticks)
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
  ctx.fillStyle = '#475569';
  ctx.font = '8px "Courier New", monospace';
  ctx.textAlign = 'right';
  for (let t = 0; t <= 3; t++) {
    const yy = gy + (gh * t) / 3;
    ctx.beginPath();
    ctx.moveTo(gx, yy);
    ctx.lineTo(gx + gw, yy);
    ctx.stroke();
    const v = yMax * (1 - t / 3);
    ctx.fillText(`${v.toFixed(0)}`, gx - 2, yy + 3);
  }

  // Plot the line (frame 0..frameIndex over full graph width).
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let i = 0; i < upTo; i++) {
    const px = gx + (gw * i) / Math.max(1, data.maxFrames - 1);
    const py = gy + gh - (data.avgSeries[i] / yMax) * gh;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();

  // Highlight current point
  const lastX = gx + (gw * (upTo - 1)) / Math.max(1, data.maxFrames - 1);
  const lastY = gy + gh - (data.avgSeries[upTo - 1] / yMax) * gh;
  ctx.fillStyle = '#facc15';
  ctx.beginPath();
  ctx.arc(lastX, lastY, 2.5, 0, Math.PI * 2);
  ctx.fill();
}

function niceCeiling(v: number): number {
  if (v <= 1) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  const mant = v / exp;
  const niceMant = mant <= 1 ? 1 : mant <= 2 ? 2 : mant <= 5 ? 5 : 10;
  return niceMant * exp;
}
