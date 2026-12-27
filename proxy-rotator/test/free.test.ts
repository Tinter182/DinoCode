import { describe, expect, test } from "bun:test";
import {
  isFreeModelBody,
  looksLikeFreeEndpoint,
  shouldRotate,
  isQuotaExhaustedBody,
} from "../src/free";
import { OPENCODE_FREE_HOSTS, CHAT_PATH_RE } from "../src/config";

describe("free model detection", () => {
  test("model ending in -free matches", () => {
    expect(isFreeModelBody({ model: "deepseek/deepseek-chat-v3-0324:free" }, "-free")).toBe(true);
    expect(isFreeModelBody({ model: "qwen/qwen-2.5-coder-32b-instruct:FREe" }, "-free")).toBe(true);
  });

  test("paid model does not match", () => {
    expect(isFreeModelBody({ model: "anthropic/claude-3.5-sonnet" }, "-free")).toBe(false);
    expect(isFreeModelBody({}, "-free")).toBe(false);
    expect(isFreeModelBody(null, "-free")).toBe(false);
  });

  test("providerId/modelId pair matches", () => {
    expect(
      isFreeModelBody({ providerId: "openrouter", modelId: "x/y-free" }, "-free"),
    ).toBe(true);
  });
});

describe("endpoint pre-filter", () => {
  test("openrouter chat completions -> intercept", () => {
    expect(
      looksLikeFreeEndpoint("openrouter.ai", "/api/v1/chat/completions", OPENCODE_FREE_HOSTS, CHAT_PATH_RE),
    ).toBe(true);
  });
  test("non-chat path on openrouter -> pass", () => {
    expect(
      looksLikeFreeEndpoint("openrouter.ai", "/api/v1/models", OPENCODE_FREE_HOSTS, CHAT_PATH_RE),
    ).toBe(false);
  });
  test("other host -> pass", () => {
    expect(
      looksLikeFreeEndpoint("example.com", "/chat", OPENCODE_FREE_HOSTS, CHAT_PATH_RE),
    ).toBe(false);
  });
});

describe("rotation trigger", () => {
  test("429 triggers", () => {
    expect(shouldRotate(429, "")).toBe(true);
  });
  test("FreeUsageLimitError body triggers (case-insensitive)", () => {
    expect(isQuotaExhaustedBody('{"error":{"type":"FreeUsageLimitError"}}')).toBe(true);
    expect(isQuotaExhaustedBody("Rate Limit EXHAUSTED for free tier")).toBe(true);
  });
  test("normal error body does not trigger", () => {
    expect(isQuotaExhaustedBody("internal server error")).toBe(false);
    expect(shouldRotate(500, "internal server error")).toBe(false);
  });
});
