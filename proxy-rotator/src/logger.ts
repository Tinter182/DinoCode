/**
 * stdout logger with ISO timestamps; optionally mirrors to a file in the
 * DinoCode log directory (%APPDATA%/DinoCode/logs on Windows).
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LEVELS)[number];

const MIN_LEVEL: LogLevel =
  (process.env.ROTATOR_LOG as LogLevel) ?? "info";

let logFile: string | null = null;
if (process.env.DINOCODE_LOG_DIR) {
  try {
    mkdirSync(process.env.DINOCODE_LOG_DIR, { recursive: true });
    logFile = join(process.env.DINOCODE_LOG_DIR, "proxy-rotator.log");
  } catch {
    /* fall back to stdout only */
  }
}

function line(level: LogLevel, msg: string): string {
  return `[${new Date().toISOString()}] [${level.toUpperCase()}] ${msg}`;
}

export function log(level: LogLevel, msg: string): void {
  if (LEVELS.indexOf(level) < LEVELS.indexOf(MIN_LEVEL)) return;
  const l = line(level, msg);
  if (level === "error") console.error(l);
  else console.log(l);
  if (logFile) {
    try { appendFileSync(logFile, l + "\n"); } catch { /* ignore */ }
  }
}

export const logger = {
  debug: (m: string) => log("debug", m),
  info: (m: string) => log("info", m),
  warn: (m: string) => log("warn", m),
  error: (m: string) => log("error", m),
};
