/**
 * DinoCode proxy-rotator configuration.
 */
export interface RotatorConfig {
  listenPort: number;          // LISTEN_PORT (8877)
  warpApiUrl: string;          // WARP_API_URL (http://127.0.0.1:40100)
  freeModelSuffix: string;     // FREE_MODEL_SUFFIX (-free)
  maxRotateAttempts: number;   // MAX_ROTATE_ATTEMPTS (15)
  metricsDbPath: string;       // METRICS_DB (metrics.db)
  logDir: string | null;       // DINOCODE_LOG_DIR — when set, logs are also written to <logDir>/proxy-rotator.log
  cleanTestPrompt: string;     // CLEAN_TEST_PROMPT ("пришли одну букву а")
  requestTimeoutMs: number;    // UPSTREAM_TIMEOUT_MS
  bootstrap?: boolean;         // false in tests: skip startup fetch of current IP from the sidecar
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RotatorConfig {
  return {
    listenPort: Number(env.LISTEN_PORT ?? 8877),
    warpApiUrl: env.WARP_API_URL ?? "http://127.0.0.1:40100",
    freeModelSuffix: env.FREE_MODEL_SUFFIX ?? "-free",
    maxRotateAttempts: Number(env.MAX_ROTATE_ATTEMPTS ?? 15),
    metricsDbPath: env.METRICS_DB ?? "metrics.db",
    logDir: env.DINOCODE_LOG_DIR ?? null,
    cleanTestPrompt: env.CLEAN_TEST_PROMPT ?? "пришли одну букву а",
    requestTimeoutMs: Number(env.UPSTREAM_TIMEOUT_MS ?? 120_000),
  };
}

/**
 * Free-model endpoints used by OpenCode's built-in provider for `*-free`
 * models (e.g. `deepseek/deepseek-chat-v3-0324:free`,
 * `qwen/qwen-2.5-coder-32b-instruct:free`). Host + path detection lives here so
 * an upstream change is a one-line fix.
 */
export const OPENCODE_FREE_HOSTS = [
  "openrouter.ai",
  "opencode.ai",
];
export const CHAT_PATH_RE = /\/(chat|completions|messages|generate|infer)/i;
