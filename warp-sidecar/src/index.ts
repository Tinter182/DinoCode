/**
 * DinoCode WARP sidecar — HTTP API on 127.0.0.1:40100 (default).
 *
 * Endpoints:
 *   GET  /health   -> { ok, warpCli, proxyUp }
 *   GET  /current  -> { ip, since }
 *   POST /rotate   -> { ip }            (serialized via mutex)
 *   POST /fix      -> { ok, ... }       (restart WARP + reset registration)
 *
 * Env:
 *   WARP_PROXY_PORT (40000), API_PORT (40100), WARP_CLI_PATH (warp-cli)
 */
import { WarpCli, WARP_INSTALL_HINT } from "./warp";
import { IpTracker, isProxyUp } from "./ip";
import { logger } from "./logger";

export interface SidecarConfig {
  apiPort: number;
  warpProxyPort: number;
  warpCliPath: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SidecarConfig {
  return {
    apiPort: Number(env.API_PORT ?? 40100),
    warpProxyPort: Number(env.WARP_PROXY_PORT ?? 40000),
    warpCliPath: env.WARP_CLI_PATH ?? "warp-cli",
  };
}

/** Simple promise-chain mutex. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => {});
    return result;
  }
}

export function createApp(cfg: SidecarConfig) {
  const warp = new WarpCli(cfg.warpCliPath);
  const tracker = new IpTracker(cfg.warpProxyPort);
  const rotateMutex = new Mutex();

  const json = (data: unknown, status = 200): Response =>
    Response.json(data, {
      status,
      headers: { "Access-Control-Allow-Origin": "*" },
    });

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method.toUpperCase();

    try {
      if (method === "GET" && path === "/health") {
        const version = warp.version();
        const proxyUp = await isProxyUp(cfg.warpProxyPort);
        return json({
          ok: version !== null && proxyUp,
          warpCli: version,
          proxyUp,
          installHint: version === null ? WARP_INSTALL_HINT : undefined,
        });
      }

      if (method === "GET" && path === "/current") {
        const st = await tracker.refresh();
        if (!st.ip) {
          return json(
            { ip: null, since: null, error: st.error ?? "no exit IP yet" },
            503,
          );
        }
        return json({ ip: st.ip, since: st.since });
      }

      if (method === "POST" && path === "/rotate") {
        if (!warp.isAvailable())
          return json({ error: WARP_INSTALL_HINT }, 503);
        return rotateMutex.run(async () => {
          const prev = tracker.get().ip;
          const r = warp.rotate(cfg.warpProxyPort);
          if (!r.ok)
            return json(
              { error: `warp-cli rotation failed: ${r.stderr || r.stdout}` },
              502,
            );
          const ip = await tracker.setNew(prev);
          logger.info(`rotated: ${prev ?? "?"} -> ${ip}`);
          return json({ ip, previous: prev });
        });
      }

      if (method === "POST" && path === "/fix") {
        if (!warp.isAvailable())
          return json({ error: WARP_INSTALL_HINT }, 503);
        return rotateMutex.run(async () => {
          warp.disconnect();
          warp.settingsReset();
          let r = warp.registrationNew();
          if (!r.ok) r = warp.resetRegistrationLegacy();
          warp.ensureProxyMode(cfg.warpProxyPort);
          warp.connect();
          const ip = await tracker.setNew(tracker.get().ip);
          logger.info(`fixed, exit ip now ${ip}`);
          return json({ ok: true, ip });
        });
      }

      return json({ error: "not found" }, 404);
    } catch (e) {
      logger.error(`handler error ${path}`, String(e));
      return json({ error: String(e) }, 500);
    }
  }

  return { fetch: handle, warp, tracker };
}

export function startSidecar(cfg: SidecarConfig = loadConfig()) {
  const app = createApp(cfg);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: cfg.apiPort,
    fetch: app.fetch,
  });
  logger.info(`WARP sidecar listening on http://127.0.0.1:${server.port}`);

  // Best-effort bootstrap: configure proxy mode + connect on startup.
  (async () => {
    if (!app.warp.isAvailable()) {
      logger.warn(WARP_INSTALL_HINT);
      return;
    }
    app.warp.ensureProxyMode(cfg.warpProxyPort);
    app.warp.connect();
    await app.tracker.refresh().catch(() => {});
  })();

  return server;
}

if (import.meta.main) {
  startSidecar();
}
