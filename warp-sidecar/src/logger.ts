/**
 * Minimal stdout logger with ISO timestamps. Never logs secrets
 * (no device keys, no registration tokens).
 */
const LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LEVELS)[number];

const MIN_LEVEL: LogLevel =
  (process.env.WARP_SIDECAR_LOG as LogLevel) ?? "info";

function levelIndex(l: LogLevel): number {
  return LEVELS.indexOf(l);
}

function fmt(level: LogLevel, msg: string, extra?: unknown): string {
  const ts = new Date().toISOString();
  const base = `[${ts}] [${level.toUpperCase()}] ${msg}`;
  if (extra === undefined) return base;
  try {
    return `${base} ${typeof extra === "string" ? extra : JSON.stringify(extra)}`;
  } catch {
    return `${base} [unserializable]`;
  }
}

export function log(level: LogLevel, msg: string, extra?: unknown): void {
  if (levelIndex(level) < levelIndex(MIN_LEVEL)) return;
  const line = fmt(level, msg, extra);
  if (level === "error") console.error(line);
  else console.log(line);
}

export const logger = {
  debug: (m: string, e?: unknown) => log("debug", m, e),
  info: (m: string, e?: unknown) => log("info", m, e),
  warn: (m: string, e?: unknown) => log("warn", m, e),
  error: (m: string, e?: unknown) => log("error", m, e),
};
