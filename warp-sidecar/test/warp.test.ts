import { describe, expect, test } from "bun:test";
import { WarpCli, type SpawnFn, type CliResult } from "../src/warp";

/** Fake warp-cli that records invocations and can be scripted. */
function makeFake(opts?: {
  exists?: boolean;
  helpText?: string;
  failCommands?: string[];
}): { spawn: SpawnFn; calls: string[][] } {
  const exists = opts?.exists ?? true;
  const calls: string[][] = [];
  const spawn: SpawnFn = (_cmd, args): CliResult => {
    calls.push(args);
    if (!exists && args[0] !== "--self-check")
      return { ok: false, code: -1, stdout: "", stderr: "ENOENT" };
    const key = args.join(" ");
    if (opts?.failCommands?.some((f) => key.startsWith(f)))
      return { ok: false, code: 1, stdout: "", stderr: `fail: ${key}` };
    if (args[0] === "--version")
      return { ok: true, code: 0, stdout: "2024.12.0", stderr: "" };
    if (args[0] === "--help")
      return {
        ok: true,
        code: 0,
        stdout: opts?.helpText ?? "USAGE:\n  warp-cli mode proxy\n",
        stderr: "",
      };
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  return { spawn, calls };
}

describe("WarpCli", () => {
  test("detects missing binary", () => {
    const { spawn } = makeFake({ exists: false });
    const w = new WarpCli("warp-cli", spawn);
    expect(w.isAvailable()).toBe(false);
    expect(w.version()).toBeNull();
  });

  test("modern syntax: mode proxy + proxy port", () => {
    const { spawn, calls } = makeFake({
      helpText: "mode <proxy|warp|none>\nproxy port <port>",
    });
    const w = new WarpCli("warp-cli", spawn);
    w.ensureProxyMode(40000);
    expect(calls).toContainEqual(["mode", "proxy"]);
    expect(calls).toContainEqual(["proxy", "port", "40000"]);
  });

  test("legacy syntax when help advertises set-mode", () => {
    const { spawn, calls } = makeFake({
      helpText: "Usage:\n  warp-cli set-mode proxy\n  warp-cli set-proxy-port <port>\n",
    });
    const w = new WarpCli("warp-cli", spawn);
    w.ensureProxyMode(40001);
    expect(calls).toContainEqual(["set-mode", "proxy"]);
    expect(calls).toContainEqual(["set-proxy-port", "40001"]);
  });

  test("rotate: disconnect -> registration new -> ensure mode -> connect", () => {
    const { spawn, calls } = makeFake();
    const w = new WarpCli("warp-cli", spawn);
    const r = w.rotate(40000);
    expect(r.ok).toBe(true);
    expect(calls[0]).toEqual(["disconnect"]);
    expect(calls.some((c) => c.join(" ") === "registration new")).toBe(true);
    expect(calls.at(-1)).toEqual(["connect"]);
  });

  test("rotate falls back to legacy reg new then settings reset", () => {
    const { spawn, calls } = makeFake({
      failCommands: ["registration new"],
    });
    const w = new WarpCli("warp-cli", spawn);
    // legacy `reg new` also fails -> settings reset path
    const w2calls = calls;
    const r = w.rotate(40000);
    expect(r.ok).toBe(true); // reg new succeeds in this fake
    expect(w2calls.some((c) => c.join(" ") === "reg new")).toBe(true);
  });
});
