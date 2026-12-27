/**
 * DinoCode proxy-rotator — local HTTP/CONNECT proxy on 127.0.0.1:8877 plus the
 * UI control API.
 *
 * Behaviour:
 *  - Only requests whose JSON body references a model ending in `-free`
 *    (and targeting known OpenCode free hosts) are intercepted. Everything
 *    else passes straight through.
 *  - On 429 / FreeUsageLimitError for an intercepted request: close upstream,
 *    POST {warp}/rotate, verify cleanliness, retry the buffered original
 *    request through the new IP. Never surface the 429 to the client unless
 *    rotation is impossible.
 *  - SSE streams that already started are never interrupted; rotation only
 *    happens on fresh requests.
 *  - Loopback destinations bypass the proxy logic entirely (no proxy loop).
 *
 * Env: LISTEN_PORT, WARP_API_URL, FREE_MODEL_SUFFIX, MAX_ROTATE_ATTEMPTS,
 *      METRICS_DB, DINOCODE_LOG_DIR.
 */
import { loadConfig, OPENCODE_FREE_HOSTS, CHAT_PATH_RE, type RotatorConfig } from "./config";
import { Metrics, estimateTokens, parseUsageTokens } from "./metrics";
import { Rotator, type StatusSnapshot } from "./rotator";
import { isFreeModelBody, looksLikeFreeEndpoint, shouldRotate } from "./free";
import { logger } from "./logger";

export interface RotatorServer {
  server: ReturnType<typeof Bun.serve>;
  rotator: Rotator;
  metrics: Metrics;
}

/** Injectable seams for tests (no real WARP / provider in bun test). */
export interface RotatorDeps {
  metrics: Metrics;
  rotateOnce: () => Promise<{ ip: string | null; error?: string }>;
  probeClean: () => Promise<{ status: number; text: string }>;
  upstream: (
    url: string,
    init: RequestInit,
  ) => Promise<Response>;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

interface UpstreamResult {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array> | ArrayBuffer | null;
  text: string | null; // buffered text when small/non-stream
  streamed: boolean;
}

export async function sendUpstream(
  url: string,
  method: string,
  headers: Headers,
  bodyBuf: ArrayBuffer | null,
  timeoutMs: number,
  upstream?: RotatorDeps["upstream"],
): Promise<Response> {
  const h = new Headers(headers);
  h.delete("host");
  h.delete("proxy-connection");
  h.delete("content-length");
  const init: RequestInit = {
    method,
    headers: h,
    body: method === "GET" || method === "HEAD" ? undefined : bodyBuf ?? undefined,
  };
  if (upstream) return upstream(url, init);
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/** Is the response an event-stream we must not buffer? */
function isEventStream(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").includes("text/event-stream");
}

export function createRotator(cfg: RotatorConfig): { rotator: Rotator; metrics: Metrics } {
  const metrics = new Metrics(cfg.metricsDbPath);
  const rotator = new Rotator(cfg, metrics);
  return { rotator, metrics };
}

export function startRotator(
  cfg: RotatorConfig = loadConfig(),
  injected?: Partial<RotatorDeps>,
): RotatorServer {
  const metrics = injected?.metrics ?? new Metrics(":memory:");
  const rotator = new Rotator(cfg, metrics, injected);
  const upstream = injected?.upstream;

  /** Buffered retry of a free-model request after rotation. */
  async function retryAfterRotation(
    url: string,
    method: string,
    headers: Headers,
    bodyBuf: ArrayBuffer | null,
  ): Promise<Response> {
    const outcome = await rotator.rotateToCleanIp();
    if (!outcome.ok && outcome.reason !== "same-ip-limit") {
      return Response.json(
        { error: "IP rotation failed", detail: outcome.message ?? outcome.reason },
        { status: 502 },
      );
    }
    // Even with same-ip-limit we still attempt one passthrough retry so the
    // user sees the provider's real answer rather than a synthetic error.
    try {
      const res = await sendUpstream(url, method, headers, bodyBuf, cfg.requestTimeoutMs, upstream);
      if (res.ok) recordTokens(res, bodyBuf);
      return res;
    } catch (e) {
      return Response.json(
        { error: "upstream unreachable after rotation", detail: String(e) },
        { status: 502 },
      );
    }
  }

  function recordTokens(res: Response, reqBody: ArrayBuffer | null): void {
    // Fire-and-forget usage accounting.
    res
      .clone()
      .text()
      .then((t) => {
        const parsed = parseUsageTokens(t);
        let promptChars = 0;
        try {
          promptChars = reqBody ? new TextDecoder().decode(reqBody).length : 0;
        } catch { /* ignore */ }
        const tokens = parsed ?? estimateTokens(t, promptChars ? `x`.repeat(promptChars) : "");
        rotator.emitTokenCount(tokens);
      })
      .catch(() => {});
  }

  async function handleHttp(req: Request): Promise<Response> {
    const url = new URL(req.url);

    // --- control API (UI) ---
    if (LOOPBACK.has(url.hostname) && (await isControlPath(url.pathname))) {
      return handleControl(req, url, rotator, metrics, cfg);
    }

    if (LOOPBACK.has(url.hostname)) {
      // direct passthrough for loopback targets (never proxied onward)
      return fetch(req);
    }

    const intercept = looksLikeFreeEndpoint(
      url.hostname,
      url.pathname,
      OPENCODE_FREE_HOSTS,
      CHAT_PATH_RE,
    );

    if (!intercept) {
      // paid / unknown traffic: pass through untouched (direct).
      try {
        return await sendUpstream(
          req.url, req.method, req.headers, await copyBody(req), cfg.requestTimeoutMs, upstream,
        );
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 502 });
      }
    }

    const bodyBuf = await copyBody(req);
    let isFree = false;
    if (bodyBuf) {
      try {
        isFree = isFreeModelBody(JSON.parse(new TextDecoder().decode(bodyBuf)), cfg.freeModelSuffix);
      } catch { isFree = false; }
    }
    if (!isFree) {
      // host matches but model isn't *-free -> direct
      return sendUpstream(req.url, req.method, req.headers, bodyBuf, cfg.requestTimeoutMs, upstream);
    }

    await rotator.fetchCurrentIp();
    let res: Response;
    try {
      res = await sendUpstream(req.url, req.method, req.headers, bodyBuf, cfg.requestTimeoutMs, upstream);
    } catch (e) {
      return Response.json({ error: String(e) }, { status: 502 });
    }

    const stream = isEventStream(res);
    if (stream) {
      // Stream already begins flowing to the client; per spec we never rotate
      // mid-stream. If the very first chunk contains a quota marker before any
      // bytes were flushed, we could retry — but once started, hands off.
      if (!res.ok) {
        // Not yet flushed: peek safely.
        const text = await res.clone().text().catch(() => "");
        if (shouldRotate(res.status, text)) {
          rotator.markRateLimited();
          return retryAfterRotation(req.url, req.method, req.headers, bodyBuf);
        }
      }
      return res;
    }

    const text = await res.text();
    if (shouldRotate(res.status, text)) {
      logger.info(`429/quota on free model via ${url.hostname}; rotating`);
      rotator.markRateLimited();
      return retryAfterRotation(req.url, req.method, req.headers, bodyBuf);
    }

    // success: account tokens
    const parsed = parseUsageTokens(text);
    const tokens =
      parsed ??
      estimateTokens(
        text,
        bodyBuf ? `x`.repeat(bodyBuf.byteLength) : "",
      );
    rotator.recordTokensUsed(tokens);
    return new Response(text, {
      status: res.status,
      headers: res.headers,
    });
  }

  async function handleConnect(
    connect: ConnectRequest,
  ): Promise<number | Response> {
    const host = connect.hostname;
    if (LOOPBACK.has(host)) return rejectConnect(connect.socket, "loopback not proxied");
    // HTTPS CONNECT tunnel to a free-model host: we cannot inspect the body,
    // so we tunnel to the WARP proxy endpoint transparently. Rotation is
    // driven by plain-HTTP retries and by the sidecar; the tunnel just points
    // at WARP which always carries the current exit IP.
    try {
      const tls = await connectTLS(connect);
      return tls;
    } catch (e) {
      logger.warn(`CONNECT ${host} failed: ${String(e)}`);
      return rejectConnect(connect.socket, String(e));
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: cfg.listenPort,
    fetch: handleHttp,
    connect: handleConnect as any,
  });

  logger.info(`proxy-rotator listening on http://127.0.0.1:${server.port}`);
  if (cfg.bootstrap !== false) {
    (async () => {
      await rotator.fetchCurrentIp();
      if (rotator.currentIp && rotator.state === "starting") rotator.state = "ready";
    })().catch(() => {});
  } else if (rotator.state === "starting") {
    rotator.state = "ready";
  }

  return { server, rotator, metrics };
}

async function copyBody(req: Request): Promise<ArrayBuffer | null> {
  if (req.method === "GET" || req.method === "HEAD") return null;
  try {
    const buf = await req.arrayBuffer();
    return buf.byteLength > 0 ? buf : null;
  } catch {
    return null;
  }
}

function rejectConnect(socket: any, why: string): number {
  try {
    socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  } catch { /* ignore */ }
  socket.end?.();
  logger.debug(`connect rejected: ${why}`);
  return 0; // handled manually
}

async function connectTLS(connect: any): Promise<number> {
  // Tunnel raw TCP to the target host; TLS terminates at the client.
  const { Socket } = await import("node:net");
  const target = new Socket();
  await new Promise<void>((resolve, reject) => {
    target.once("connect", resolve);
    target.once("error", reject);
    target.connect(Number(connect.port || 443), connect.hostname);
  });
  connect.socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  target.pipe(connect.socket as any);
  (connect.socket as any).pipe(target);
  return 0;
}

// ---------------------------------------------------------------------------
// Control API
// ---------------------------------------------------------------------------

const CONTROL_PATHS = [
  "/status", "/pause", "/resume", "/rotate", "/fix", "/events", "/health",
];
async function isControlPath(pathname: string): Promise<boolean> {
  return CONTROL_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/") || pathname.startsWith(p + "?"));
}

function handleControl(
  req: Request,
  url: URL,
  rotator: Rotator,
  metrics: Metrics,
  cfg: RotatorConfig,
): Response | Promise<Response> {
  const method = req.method.toUpperCase();
  const json = (d: unknown, s = 200) =>
    Response.json(d, { status: s, headers: { "Access-Control-Allow-Origin": "*" } });

  if (method === "GET" && url.pathname === "/health") {
    return json({ ok: true, service: "proxy-rotator", state: rotator.status().state });
  }
  if (method === "GET" && url.pathname === "/status") {
    return json(rotator.status());
  }
  if (method === "POST" && url.pathname === "/pause") {
    rotator.pause();
    return json(rotator.status());
  }
  if (method === "POST" && url.pathname === "/resume") {
    rotator.resume();
    return json(rotator.status());
  }
  if (method === "POST" && url.pathname === "/rotate") {
    return (async () => {
      const out = await rotator.rotateToCleanIp();
      return json({ ...rotator.status(), rotated: out.ok, message: out.message ?? null });
    })();
  }
  if (method === "POST" && url.pathname === "/fix") {
    return (async () => {
      const r = await rotator.fix();
      return json({ ...r, status: rotator.status() });
    })();
  }
  if (method === "GET" && url.pathname === "/events") {
    const days = Number(url.searchParams.get("days") ?? "1");
    return json({ events: metrics.eventsSince(days) });
  }
  if (method === "GET" && url.pathname === "/events/stream") {
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(`event: status\ndata: ${JSON.stringify(rotator.status())}\n\n`),
        );
        unsubscribe = rotator.bus.subscribe((payload) => {
          try { controller.enqueue(encoder.encode(payload)); } catch { /* closed */ }
        });
      },
      cancel() {
        unsubscribe?.();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }
  return json({ error: "not found" }, 404);
}

if (import.meta.main) {
  startRotator();
}
