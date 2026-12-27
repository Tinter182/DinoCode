/**
 * Exit-IP probing through the local WARP SOCKS/HTTP proxy port.
 * Uses Bun fetch with `proxy` option (Bun >= 1.0).
 */
import { logger } from "./logger";

export const IP_ECHO_URL = process.env.IP_ECHO_URL ?? "https://ifconfig.me/ip";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function proxyUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** True when something is listening on the WARP proxy port. */
export async function isProxyUp(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(1500),
    });
    // Any HTTP response (even 4xx/5xx) means the listener is up.
    return r.status > 0;
  } catch (e: any) {
    // A connection that completes TLS/HTTP handshake also counts.
    if (e?.name === "TimeoutError") return true;
    return false;
  }
}

/** Fetch current exit IP via the WARP proxy. Throws on failure. */
export async function fetchCurrentIp(port: number): Promise<string> {
  const res = await fetch(IP_ECHO_URL, {
    proxy: proxyUrl(port),
    signal: AbortSignal.timeout(10_000),
    headers: { Accept: "text/plain" },
  });
  if (!res.ok) throw new Error(`ip echo returned ${res.status}`);
  const ip = (await res.text()).trim();
  if (!ip || ip.length > 64) throw new Error("ip echo returned garbage");
  return ip;
}

/** Retry fetchCurrentIp until success or deadline. */
export async function waitForIp(
  port: number,
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      return await fetchCurrentIp(port);
    } catch (e) {
      lastErr = e;
      await sleep(700);
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("timed out waiting for exit IP");
}

export interface CurrentState {
  ip: string | null;
  since: string | null; // ISO timestamp of when this ip became current
  error?: string;
}

export class IpTracker {
  private state: CurrentState = { ip: null, since: null };
  private port: number;

  constructor(port: number) {
    this.port = port;
  }

  get(): CurrentState {
    return { ...this.state };
  }

  async refresh(): Promise<CurrentState> {
    try {
      const ip = await fetchCurrentIp(this.port);
      if (ip !== this.state.ip) this.state = { ip, since: new Date().toISOString() };
      else this.state = { ...this.state, error: undefined };
    } catch (e) {
      logger.warn("current-ip probe failed", String(e));
      this.state = { ...this.state, error: String(e) };
    }
    return this.get();
  }

  /** Called after a successful rotation to record the new IP. */
  async setNew(expectedOld: string | null): Promise<string> {
    const ip = await waitForIp(this.port);
    this.state = { ip, since: new Date().toISOString() };
    if (expectedOld && ip === expectedOld) {
      logger.warn(`rotation produced same IP ${ip}`);
    }
    return ip;
  }
}
