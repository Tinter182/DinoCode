/**
 * warp-cli wrapper.
 *
 * Handles both modern syntax (`warp-cli mode proxy`, `warp-cli proxy port`)
 * and legacy syntax (`warp-cli set-mode proxy`, `warp-cli set-proxy-port`).
 * All commands run synchronously via Bun.spawn with a timeout.
 */
import { spawnSync } from "node:child_process";
import { logger } from "./logger";

export interface CliResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

export type SpawnFn = (
  cmd: string,
  args: string[],
  timeoutMs: number,
) => CliResult;

export const WARP_INSTALL_HINT =
  "warp-cli not found in PATH. Install Cloudflare WARP on Windows: " +
  "`winget install Cloudflare.Warp` or download it from " +
  "https://one.dash.cloudflare.com/ (WARP client). " +
  "After installation make sure warp-cli is available in PATH.";

const defaultSpawn: SpawnFn = (cmd, args, timeoutMs) => {
  try {
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      shell: false,
    });
    if ((r as any).error?.code === "ENOENT") {
      return { ok: false, code: -1, stdout: "", stderr: "ENOENT" };
    }
    return {
      ok: r.status === 0,
      code: r.status ?? -1,
      stdout: (r.stdout ?? "").toString(),
      stderr: (r.stderr ?? "").toString(),
    };
  } catch (e) {
    return { ok: false, code: -1, stdout: "", stderr: String(e) };
  }
};

export class WarpCli {
  readonly binPath: string;
  private spawn: SpawnFn;
  /** detected CLI dialect: "modern" | "legacy" | null until probed */
  private dialect: "modern" | "legacy" | null = null;

  constructor(
    binPath: string = process.env.WARP_CLI_PATH ?? "warp-cli",
    spawnFn: SpawnFn = defaultSpawn,
  ) {
    this.binPath = binPath;
    this.spawn = spawnFn;
  }

  run(args: string[], timeoutMs = 20_000): CliResult {
    logger.debug(`warp-cli ${args.join(" ")}`);
    return this.spawn(this.binPath, args, timeoutMs);
  }

  /** Returns the installed version string or null when warp-cli is missing. */
  version(): string | null {
    const r = this.run(["--version"], 10_000);
    if (!r.ok && r.stderr.includes("ENOENT")) return null;
    return (r.stdout || r.stderr).trim() || "unknown";
  }

  isAvailable(): boolean {
    return this.version() !== null;
  }

  /** status --json if supported, else plain status. */
  status(): CliResult {
    let r = this.run(["status", "--json"], 10_000);
    if (!r.ok) r = this.run(["status"], 10_000);
    return r;
  }

  private detectDialect(): "modern" | "legacy" {
    if (this.dialect) return this.dialect;
    // Modern builds understand `warp-cli mode proxy`; legacy ones want
    // `warp-cli set-mode proxy`. Probe help output.
    const help = this.run(["--help"], 10_000);
    const text = `${help.stdout}\n${help.stderr}`.toLowerCase();
    if (text.includes("set-mode") || text.includes("set-proxy-port")) {
      this.dialect = "legacy";
    } else {
      this.dialect = "modern";
    }
    logger.info(`warp-cli dialect detected: ${this.dialect}`);
    return this.dialect;
  }

  /** Configure WARP to proxy mode on the given port. Idempotent. */
  ensureProxyMode(port: number): CliResult {
    const dialect = this.detectDialect();
    let last: CliResult = { ok: true, code: 0, stdout: "", stderr: "" };

    if (dialect === "modern") {
      last = this.run(["mode", "proxy"]);
      if (!last.ok) {
        // fall back to legacy syntax on failure
        last = this.run(["set-mode", "proxy"]);
        if (last.ok) this.dialect = "legacy";
      }
      const p =
        this.dialect === "modern"
          ? this.run(["proxy", "port", String(port)])
          : this.run(["set-proxy-port", String(port)]);
      if (!p.ok && last.ok) last = p;
    } else {
      last = this.run(["set-mode", "proxy"]);
      const p = this.run(["set-proxy-port", String(port)]);
      if (!p.ok && last.ok) last = p;
    }
    return last;
  }

  connect(): CliResult {
    return this.run(["connect"]);
  }

  disconnect(): CliResult {
    return this.run(["disconnect"]);
  }

  /** New machine registration == new exit endpoint (new IP). */
  registrationNew(): CliResult {
    return this.run(["registration", "new"], 30_000);
  }

  resetRegistrationLegacy(): CliResult {
    return this.run(["reg", "new"], 30_000);
  }

  settingsReset(): CliResult {
    return this.run(["settings", "reset"], 30_000);
  }

  /** Full rotation sequence. Returns final command result. */
  rotate(port: number): CliResult {
    this.disconnect();
    let r = this.registrationNew();
    if (!r.ok) r = this.resetRegistrationLegacy();
    if (!r.ok) {
      logger.warn("registration new failed, trying settings reset + reg new");
      this.settingsReset();
      r = this.registrationNew();
      if (!r.ok) r = this.resetRegistrationLegacy();
    }
    // Re-assert proxy mode after re-registration (some builds reset it).
    this.ensureProxyMode(port);
    this.connect();
    return r;
  }
}
