/**
 * End-to-end proxy behaviour tests with a mocked upstream + mocked WARP
 * sidecar (no network, no real WARP).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { startRotator, type RotatorServer } from "../src/index";
import { Metrics } from "../src/metrics";
import type { RotatorConfig } from "../src/config";

const FREE_URL = "http://openrouter.ai.test/api/v1/chat/completions"; // not used; see host override below
const BASE: RotatorConfig = {
  listenPort: 0,
  warpApiUrl: "http://127.0.0.1:1", // never hit — rotateOnce is injected
  freeModelSuffix: "-free",
  maxRotateAttempts: 3,
  metricsDbPath: ":memory:",
  logDir: null,
  cleanTestPrompt: "пришли одну букву а",
  requestTimeoutMs: 5000,
  bootstrap: false, // no sidecar in tests
};

// looksLikeFreeEndpoint matches suffixes of known hosts, so ".test" hosts fail.
// The client request goes to the rotator itself (loopback URL); Bun rewrites
// req.url with the absolute target, so the handler sees openrouter.ai and
// intercepts it while `upstream` below stays fully mocked (no real network).
const CHAT_URL = "http://127.0.0.1:{PORT}/api/v1/chat/completions";
const HOST_HDR = "openrouter.ai";

let running: RotatorServer | null = null;
afterEach(() => {
  running?.server.stop(true);
  running = null;
});

function freeBody(model = "deepseek/deepseek-chat-v3-0324:free"): string {
  return JSON.stringify({ model, messages: [{ role: "user", content: "hello" }] });
}

async function chatPost(port: number, body: string): Promise<Response> {
  return fetch(CHAT_URL.replace("{PORT}", String(port)), {
    method: "POST",
    headers: { "content-type": "application/json", host: HOST_HDR },
    body,
  });
}

async function postJson(port: number, path: string, body?: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("proxy-rotator e2e", () => {
  test("429 on *-free -> rotate -> retry -> 200 reaches client", async () => {
    let calls = 0;
    const ips = ["9.9.9.1", "9.9.9.2"];
    let ipIdx = 0;
    running = startRotator(BASE, {
      metrics: new Metrics(":memory:"),
      upstream: async (_url, init) => {
        calls += 1;
        if (calls === 1)
          return Response.json(
            { error: { type: "FreeUsageLimitError", message: "rate limit exhausted" } },
            { status: 429 },
          );
        return Response.json({
          choices: [{ message: { content: "a" } }],
          usage: { total_tokens: 77 },
        });
      },
      rotateOnce: async () => ({ ip: ips[ipIdx++] ?? "9.9.9.9" }),
      probeClean: async () => ({ status: 200, text: "ok" }),
    });
    const port = (running.server as any).port as number;

    const res = await chatPost(port, freeBody());
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.usage.total_tokens).toBe(77);
    expect(calls).toBe(2); // first 429, then successful retry
    expect(running.rotator.currentIp).toBe("9.9.9.1");

    const st = await (await fetch(`http://127.0.0.1:${port}/status`)).json();
    expect(st.state).toBe("ready");
    expect(st.rotationsToday).toBe(1);
    expect(st.tokensTotal).toBeGreaterThanOrEqual(77);
  });

  test("dirty IP loops until clean", async () => {
    let probes = 0;
    let ipIdx = 0;
    running = startRotator(BASE, {
      metrics: new Metrics(":memory:"),
      upstream: async () =>
        Response.json({ ok: true, usage: { total_tokens: 5 } }),
      rotateOnce: async () => ({ ip: `8.8.8.${ipIdx++}` }),
      probeClean: async () => {
        probes += 1;
        if (probes < 3) return { status: 429, text: "FREEUSAGELIMITERROR" };
        return { status: 200, text: "a" };
      },
    });
    const port = (running.server as any).port as number;
    const res = await chatPost(port, freeBody());
    // First upstream call is already 200 in this mock, so no rotation happens
    // on the request itself; drive rotation through the control API instead.
    expect(res.status).toBe(200);

    const out = await (await postJson(port, "/rotate")).json();
    expect(out.rotated).toBe(true);
    expect(probes).toBe(3);
    expect(running.rotator.currentIp).toBe("8.8.8.2");
    const evs = await (await fetch(`http://127.0.0.1:${port}/events?days=1`)).json();
    const types = evs.events.map((e: any) => e.type);
    expect(types).toContain("dirty_ip");
    expect(types).toContain("clean_ip");
  });

  test("same-IP limit after MAX_ROTATE_ATTEMPTS -> try later", async () => {
    running = startRotator(BASE, {
      metrics: new Metrics(":memory:"),
      upstream: async () => Response.json({}, { status: 429 }),
      rotateOnce: async () => ({ ip: "7.7.7.7" }), // always same
      probeClean: async () => ({ status: 429, text: "rate limit exhausted" }),
    });
    // Seed the current IP so every rotation returns the identical address.
    running.rotator.setCurrentIp("7.7.7.7");
    const port = (running.server as any).port as number;
    const out = await (await postJson(port, "/rotate")).json();
    expect(out.rotated).toBe(false);
    expect(String(out.message)).toInclude("Попробуй позже");
    expect(running.metrics.eventsSince(1).some((e) => e.type === "same_ip_limit")).toBe(true);
  });

  test("paid model goes direct, no rotation", async () => {
    let calls = 0;
    running = startRotator(BASE, {
      metrics: new Metrics(":memory:"),
      upstream: async () => {
        calls += 1;
        return Response.json({ id: "resp-paid" });
      },
      rotateOnce: async () => {
        throw new Error("rotate must not be called for paid models");
      },
    });
    const port = (running.server as any).port as number;
    const res = await chatPost(port, JSON.stringify({ model: "anthropic/claude-3.5-sonnet", messages: [] }));
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
    expect(running.metrics.eventsSince(1).filter((e) => e.type.startsWith("rotate"))).toHaveLength(0);
  });

  test("SSE stream that started is not interrupted / not rotated", async () => {
    running = startRotator(BASE, {
      metrics: new Metrics(":memory:"),
      upstream: async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("data: partial\n\n"));
              // keep stream open briefly then end normally
              setTimeout(() => c.close(), 50);
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      rotateOnce: async () => {
        throw new Error("must not rotate during live SSE");
      },
    });
    const port = (running.server as any).port as number;
    const res = await chatPost(port, freeBody());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toInclude("data: partial");
  });

  test("control API: pause/resume/status/events/stream present", async () => {
    running = startRotator(BASE, {
      metrics: new Metrics(":memory:"),
      upstream: async () => Response.json({}),
      rotateOnce: async () => ({ ip: "5.5.5.5" }),
      probeClean: async () => ({ status: 200, text: "" }),
    });
    const port = (running.server as any).port as number;

    let st = await (await fetch(`http://127.0.0.1:${port}/status`)).json();
    expect(Object.keys(st).sort()).toEqual(
      ["currentIp", "lastError", "paused", "previousIp", "rotationsToday", "state", "tokensByIp", "tokensTotal"].sort(),
    );

    await postJson(port, "/pause");
    st = await (await fetch(`http://127.0.0.1:${port}/status`)).json();
    expect(st.paused).toBe(true);
    expect(st.state).toBe("paused");

    // while paused, /rotate aborts
    const out = await (await postJson(port, "/rotate")).json();
    expect(out.rotated).toBe(false);

    await postJson(port, "/resume");
    st = await (await fetch(`http://127.0.0.1:${port}/status`)).json();
    expect(st.paused).toBe(false);

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    expect(health.ok).toBe(true);

    // SSE endpoint emits an initial status frame
    const sse = await fetch(`http://127.0.0.1:${port}/events/stream`);
    expect(sse.headers.get("content-type")).toInclude("text/event-stream");
    const reader = sse.body!.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    expect(chunk).toInclude("event: status");
    reader.cancel();
  });
});
