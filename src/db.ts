import { Pool, PoolClient, PoolConfig } from 'pg';
import { AnonymizedEvent } from './types.js';

const DB_NAME = 'atproto_demo';

let pool: Pool;

/**
 * Resolve pool config: use DATABASE_URL if set (e.g. hosted Postgres),
 * otherwise fall back to the local default.
 */
export function poolConfig(extra: Partial<PoolConfig> = {}): PoolConfig {
  const url = process.env.DATABASE_URL;
  if (url) {
    return { connectionString: url, ...extra };
  }
  return {
    host: 'localhost',
    port: 5432,
    user: 'postgres',
    database: DB_NAME,
    ...extra,
  };
}

/**
 * Set up or recreate the table for firehose events.
 */
export async function setupTable(): Promise<void> {
  // For local dev: connect to 'postgres' first to create the demo DB if needed.
  // Skipped when DATABASE_URL is set (hosted DBs are pre-provisioned).
  if (!process.env.DATABASE_URL) {
    const adminPool = new Pool({
      host: 'localhost',
      port: 5432,
      user: 'postgres',
      database: 'postgres',
    });

    const exists = await adminPool.query<{ exists: boolean }>('SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = $1)', [DB_NAME]);
    if (!exists.rows[0]?.exists) {
      await adminPool.query('CREATE DATABASE ' + DB_NAME);
      console.log('🗄  Created database ' + DB_NAME);
    }
    await adminPool.end();
  }

  pool = new Pool(poolConfig());

  const client: PoolClient = await pool.connect();
  try {
    await client.query('DROP TABLE IF EXISTS firehose_events');
    await client.query(`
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
    `);
    console.log('🗄  Table firehose_events ready');
  } finally {
    client.release();
  }
}

/**
 * Attempt to INSERT the event. Reject if content_preview is empty.
 * Returns { ok: boolean, reason?: string }
 */
export async function insertEvent(ev: AnonymizedEvent): Promise<{ ok: boolean; reason?: string }> {
  const client: PoolClient = await pool.connect();
  try {
    // Business rule: reject events with empty content preview
    if (!ev.contentPreview || ev.contentPreview.length < 8) {
      return { ok: false, reason: 'short content' };
    }
    await client.query(
      `INSERT INTO firehose_events (did_hash, event_type, op_action, op_path, content_preview, ts)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [ev.didhash, ev.eventType, ev.opAction, ev.opPath, ev.contentPreview, ev.timestamp]
    );
    return { ok: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: msg };
  } finally {
    client.release();
  }
}

export { pool };
