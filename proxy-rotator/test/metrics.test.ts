import { describe, expect, test } from "bun:test";
import { Metrics, estimateTokens, parseUsageTokens } from "../src/metrics";

describe("Metrics (sqlite)", () => {
  test("records events and tokens, filters by days", () => {
    const m = new Metrics(":memory:");
    const now = new Date().toISOString();
    m.record({ ts: now, type: "rotate_ok", ip: "1.1.1.1", tokens: null });
    m.record({ ts: now, type: "clean_ip", ip: "1.1.1.1", tokens: 42 });
    m.addTokens("1.1.1.1", 8);
    expect(m.tokensFor("1.1.1.1")).toBe(50);
    expect(m.tokensTotal()).toBe(50);
    expect(m.rotationsToday()).toBe(1);
    const evs = m.eventsSince(1);
    expect(evs.length).toBe(2);
    expect(evs[0].ts >= evs[1].ts).toBe(true); // desc order
    expect(m.eventsSince(7).length).toBe(2);
    m.close();
  });

  test("parse usage tokens from JSON", () => {
    expect(parseUsageTokens(JSON.stringify({ usage: { total_tokens: 123 } }))).toBe(123);
    expect(
      parseUsageTokens(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5 } })),
    ).toBe(15);
    expect(parseUsageTokens("{}")).toBeNull();
    expect(parseUsageTokens("not json")).toBeNull();
  });

  test("estimate falls back to chars/4", () => {
    expect(estimateTokens("a".repeat(40))).toBe(10);
    expect(estimateTokens(null, undefined)).toBe(1);
  });
});
