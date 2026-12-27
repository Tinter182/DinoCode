/**
 * Core rotation logic: talks to the WARP sidecar, tracks state, verifies IP
 * cleanliness with a test request, emits events for the UI (SSE).
 */
import { Metrics } from "./metrics";
import type { RotatorConfig } from "./config";
import { logger } from "./logger";

/** Structural copy of the injectable seams (see index.ts RotatorDeps). */
interface InjectedDeps {
  rotateOnce?: () => Promise<{ ip: string | null; error?: string }>;
  probeClean?: () => Promise<{ status: number; text: string }>;
}

export type RotatorState =
  | "ready"        // idle, current IP usable
  | "starting"     // bootstrapping / first IP probe
  | "rotating"     // WARP re-registration in progress
  | "checking"     // cleanliness test on new IP in flight
  | "paused"       // user paused rotation
  | "error";       // last operation failed

export interface StatusSnapshot {
  currentIp: string | null;
  previousIp: string | null;
  rotationsToday: number;
  tokensTotal: number;
  tokensByIp: number;
  paused: boolean;
  lastError: string | null;
  state: RotatorState;
}

export interface RotateOutcome {
  ok: boolean;
  ip: string | null;
  reason?: "same-ip-limit" | "sidecar-error" | "aborted";
  message?: string;
}

export class EventBus {
  private listeners = new Set<(payload: string) => void>();
  publish(event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const l of this.listeners) {
      try { l(payload); } catch { this.listeners.delete(l); }
    }
  }
  subscribe(fn: (payload: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  get size(): number { return this.listeners.size; }
}

export class Rotator {
  cfg: RotatorConfig;
  metrics: Metrics;
  bus = new EventBus();

  currentIp: string | null = null;
  previousIp: string | null = null;
  state: RotatorState = "starting";
  paused = false;
  lastError: string | null = null;

  /** serialized so parallel 429s don't double-rotate */
  private rotateChain: Promise<RotateOutcome> = Promise.resolve({ ok: true, ip: null });

  constructor(
    cfg: RotatorConfig,
    metrics: Metrics,
    deps?: InjectedDeps,
  ) {
    this.cfg = cfg;
    this.metrics = metrics;
    if (deps?.rotateOnce) this.rotateOnce = deps.rotateOnce;
    if (deps?.probeClean) this.defaultProbe = deps.probeClean;
  }

  private defaultProbe?: () => Promise<{ status: number; text: string }>;

  status(): StatusSnapshot {
    return {
      currentIp: this.currentIp,
      previousIp: this.previousIp,
      rotationsToday: this.metrics.rotationsToday(),
      tokensTotal: this.metrics.tokensTotal(),
      tokensByIp: this.metrics.tokensFor(this.currentIp),
      paused: this.paused,
      lastError: this.lastError,
      state: this.paused ? "paused" : this.state,
    };
  }

  private emit(type: string, ip: string | null, tokens: number | null = null): void {
    const ts = new Date().toISOString();
    this.metrics.record({ ts, type, ip, tokens });
    this.bus.publish("event", { ts, type, ip, tokens });
    this.bus.publish("status", this.status());
    logger.info(`event ${type} ip=${ip ?? "-"}${tokens ? ` tokens=${tokens}` : ""}`);
  }

  setCurrentIp(ip: string | null): void {
    if (ip && ip !== this.currentIp) {
      // Don't clobber previousIp when the new IP equals it (e.g. WARP keeps
      // handing back the same address across consecutive rotations).
      if (ip !== this.previousIp) this.previousIp = this.currentIp;
      this.currentIp = ip;
    }
  }

  async fetchCurrentIp(): Promise<string | null> {
    try {
      const r = await fetch(`${this.cfg.warpApiUrl}/current`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) return this.currentIp;
      const j = (await r.json()) as { ip?: string | null };
      this.setCurrentIp(j.ip ?? null);
      if (this.state === "starting" && this.currentIp) this.state = "ready";
      return this.currentIp;
    } catch (e) {
      this.lastError = String(e);
      return this.currentIp;
    }
  }

  /** Ask the sidecar for a brand-new exit IP. No cleanliness check here. */
  async rotateOnce(): Promise<{ ip: string | null; error?: string }> {
    try {
      const r = await fetch(`${this.cfg.warpApiUrl}/rotate`, {
        method: "POST",
        signal: AbortSignal.timeout(60_000),
      });
      const j = (await r.json().catch(() => ({}))) as any;
      if (!r.ok) return { ip: null, error: j?.error ?? `sidecar HTTP ${r.status}` };
      const ip: string | null = j?.ip ?? null;
      this.setCurrentIp(ip);
      return { ip };
    } catch (e) {
      return { ip: null, error: String(e) };
    }
  }

  /**
   * Cleanliness probe: a minimal chat request to the OpenCode free endpoint
   * through the current upstream path. Returns true on 2xx, false on 429/limit.
   * `probe` is injectable for tests.
   */
  async isCleanIp(
    probe?: () => Promise<{ status: number; text: string }>,
  ): Promise<boolean> {
    const doProbe =
      probe ??
      this.defaultProbe ??
      (async () => {
        const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "meta-llama/llama-3.2-3b-instruct:free",
            messages: [{ role: "user", content: this.cfg.cleanTestPrompt }],
            max_tokens: 4,
          }),
          signal: AbortSignal.timeout(30_000),
        });
        return { status: res.status, text: await res.text() };
      });
    try {
      const { status, text } = await doProbe();
      const dirty = status === 429 || /freeusagelimit|rate limit exhausted/i.test(text);
      return !dirty;
    } catch {
      // unreachable probe -> treat as not clean, retry with another IP
      return false;
    }
  }

  /**
   * Full rotation flow triggered by a 429:
   * rotate -> compare with old IP -> cleanliness test -> repeat until clean.
   * Bounded by MAX_ROTATE_ATTEMPTS identical consecutive IPs ("try later").
   * Serialized via promise chain.
   */
  rotateToCleanIp(
    probe?: () => Promise<{ status: number; text: string }>,
  ): Promise<RotateOutcome> {
    const task = this.rotateChain.then(async (): Promise<RotateOutcome> => {
      if (this.paused) return { ok: false, ip: this.currentIp, reason: "aborted", message: "rotation paused" };
      const startIp = this.currentIp;
      let sameCount = 0;
      this.state = "rotating";
      this.emit("rotate_start", startIp);

      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (this.paused) {
          this.state = "ready";
          return { ok: false, ip: this.currentIp, reason: "aborted", message: "rotation paused" };
        }
        const { ip, error } = await this.rotateOnce();
        if (error) {
          this.state = "error";
          this.lastError = error;
          this.emit("rotate_error", ip, null);
          return { ok: false, ip, reason: "sidecar-error", message: error };
        }
        this.emit("rotate_ok", ip);

        // WARP returned the very same exit IP -> pointless, count and retry.
        // previousIp is updated by setCurrentIp, so compare against startIp.
        if (ip && ip === startIp) {
          sameCount += 1;
          if (sameCount >= this.cfg.maxRotateAttempts) {
            this.state = "error";
            this.lastError = "WARP keeps returning the same IP";
            this.emit("same_ip_limit", ip);
            return {
              ok: false,
              ip,
              reason: "same-ip-limit",
              message: "WARP вернул один и тот же IP 15 раз подряд. Попробуй позже.",
            };
          }
        } else {
          sameCount = 0;
        }

        this.state = "checking";
        const clean = await this.isCleanIp(probe);
        if (clean) {
          this.emit("clean_ip", ip);
          this.state = "ready";
          this.lastError = null;
          return { ok: true, ip };
        }
        this.emit("dirty_ip", ip);
        // loop continues: pick yet another IP
      }
    });
    this.rotateChain = task.catch(() => ({ ok: false, ip: null }));
    return task;
  }

  private previousIpOr(fallback: string | null): string | null {
    return this.previousIp ?? fallback;
  }

  /** Token accounting hooks used by the proxy layer. */
  recordTokensUsed(tokens: number): void {
    if (tokens > 0) {
      this.metrics.addTokens(this.currentIp ?? "unknown", tokens);
      this.bus.publish("status", this.status());
    }
  }

  emitTokenCount(tokens: number): void {
    this.recordTokensUsed(tokens);
  }

  markRateLimited(): void {
    this.emit("rate_limited", this.currentIp);
  }

  pause(): void {
    this.paused = true;
    this.emit("paused", this.currentIp);
  }

  resume(): void {
    this.paused = false;
    if (this.state === "paused") this.state = "ready";
    this.emit("resumed", this.currentIp);
  }

  /** POST /fix — restart WARP + reset registration via the sidecar. */
  async fix(): Promise<{ ok: boolean; ip?: string | null; error?: string }> {
    try {
      const r = await fetch(`${this.cfg.warpApiUrl}/fix`, {
        method: "POST",
        signal: AbortSignal.timeout(90_000),
      });
      const j = (await r.json().catch(() => ({}))) as any;
      if (!r.ok) {
        this.lastError = j?.error ?? `sidecar HTTP ${r.status}`;
        this.state = "error";
        return { ok: false, error: this.lastError };
      }
      this.setCurrentIp(j?.ip ?? null);
      this.state = "ready";
      this.lastError = null;
      this.emit("fixed", this.currentIp);
      return { ok: true, ip: this.currentIp };
    } catch (e) {
      this.lastError = String(e);
      this.state = "error";
      return { ok: false, error: this.lastError };
    }
  }
}
