/**
 * SQLite metrics (bun:sqlite). DB file: metrics.db.
 *
 * Tables:
 *   events(ts, type, ip, tokens)  — rotation / limit / clean-check events
 *   tokens(ip, total)             — per-IP token counters
 */
import { Database } from "bun:sqlite";

export interface EventRow {
  id?: number;
  ts: string;        // ISO timestamp
  type: string;      // rotate_start | rotate_ok | dirty_ip | clean_ip | rate_limited | direct ...
  ip: string | null;
  tokens: number | null;
}

export class Metrics {
  private db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        type TEXT NOT NULL,
        ip TEXT,
        tokens INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
      CREATE TABLE IF NOT EXISTS tokens (
        ip TEXT PRIMARY KEY,
        total INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  record(e: Omit<EventRow, "id">): void {
    this.db
      .prepare("INSERT INTO events (ts, type, ip, tokens) VALUES (?1, ?2, ?3, ?4)")
      .run(e.ts, e.type, e.ip, e.tokens);
    if (e.tokens && e.tokens > 0 && e.ip) this.addTokens(e.ip, e.tokens);
  }

  addTokens(ip: string, n: number): void {
    this.db
      .prepare(
        `INSERT INTO tokens (ip, total) VALUES (?1, ?2)
         ON CONFLICT(ip) DO UPDATE SET total = total + excluded.total`,
      )
      .run(ip, n);
  }

  tokensFor(ip: string | null): number {
    if (!ip) return 0;
    const row = this.db
      .prepare("SELECT total FROM tokens WHERE ip = ?1")
      .get(ip) as { total: number } | null;
    return row?.total ?? 0;
  }

  tokensTotal(): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(total), 0) AS t FROM tokens")
      .get() as { t: number };
    return row.t;
  }

  rotationsToday(): number {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS c FROM events WHERE type = 'rotate_ok' AND ts >= ?1",
      )
      .get(start.toISOString()) as { c: number };
    return row.c;
  }

  eventsSince(days: number): EventRow[] {
    const d = new Date();
    d.setDate(d.getDate() - Math.max(1, Math.min(days, 31)));
    return this.db
      .prepare(
        "SELECT id, ts, type, ip, tokens FROM events WHERE ts >= ?1 ORDER BY ts DESC LIMIT 2000",
      )
      .all(d.toISOString()) as EventRow[];
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Rough token estimate when the provider response has no `usage` object:
 * ~4 chars per token for mixed Latin/Cyrillic text.
 */
export function estimateTokens(...texts: (string | undefined | null)[]): number {
  let chars = 0;
  for (const t of texts) if (t) chars += t.length;
  return Math.max(1, Math.ceil(chars / 4));
}

/** Parse usage tokens out of a chat-completion JSON body (if present). */
export function parseUsageTokens(jsonText: string): number | null {
  try {
    const j = JSON.parse(jsonText);
    const u = j?.usage;
    if (!u) return null;
    const total =
      Number(u.total_tokens) ||
      (Number(u.prompt_tokens ?? u.input_tokens) || 0) +
        (Number(u.completion_tokens ?? u.output_tokens) || 0);
    return total > 0 ? total : null;
  } catch {
    return null;
  }
}
