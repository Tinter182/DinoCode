import { afterAll, describe, expect, test } from "bun:test";
import { createApp, type SidecarConfig } from "../src/index";
import { startSidecar } from "../src/index";

// The app-level tests exercise routing/health without a real warp-cli:
// point WARP_CLI_PATH at a binary that does not exist.
const cfg: SidecarConfig = {
  apiPort: 0, // unused; we call fetch() directly
  warpProxyPort: 59999, // nothing listening -> proxyUp false
  warpCliPath: process.platform === "win32" ? "warp-cli-missing.exe" : "/nonexistent/warp-cli-missing",
};

describe("sidecar HTTP API", () => {
  test("GET /health reports warpCli missing", async () => {
    const app = createApp(cfg);
    const res = await app.fetch(new Request("http://x/health"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.warpCli).toBeNull();
    expect(body.proxyUp).toBe(false);
    expect(body.ok).toBe(false);
    expect(String(body.installHint)).toInclude("winget install Cloudflare.Warp");
  });

  test("POST /rotate returns 503 with install hint when warp-cli missing", async () => {
    const app = createApp(cfg);
    const res = await app.fetch(
      new Request("http://x/rotate", { method: "POST" }),
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(String(body.error)).toInclude("Cloudflare.Warp");
  });

  test("GET /current returns 503 when no IP available", async () => {
    const app = createApp(cfg);
    const res = await app.fetch(new Request("http://x/current"));
    expect(res.status).toBe(503);
  });

  test("unknown route -> 404", async () => {
    const app = createApp(cfg);
    const res = await app.fetch(new Request("http://x/nope"));
    expect(res.status).toBe(404);
  });

  test("server binds on loopback", () => {
    const server = startSidecar({ ...cfg, apiPort: 0 });
    expect(server.hostname).toBe("127.0.0.1");
    server.stop(true);
  });
});
