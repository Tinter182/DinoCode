/**
 * Free-model request detection + 429 / quota-exhaustion triggers.
 */

/** Extract candidate model ids from a parsed JSON chat body. */
export function modelsFromBody(body: unknown): string[] {
  if (!body || typeof body !== "object") return [];
  const b = body as Record<string, any>;
  const out: string[] = [];
  for (const key of ["model", "modelSlug", "model_id", "modelId"]) {
    const v = b[key];
    if (typeof v === "string") out.push(v);
  }
  // OpenCode passes the slug in provider/model style metadata sometimes.
  if (typeof b.providerId === "string" && typeof b.modelId === "string")
    out.push(`${b.providerId}/${b.modelId}`);
  return out;
}

/** True when any model id in the JSON body ends with the free suffix. */
export function isFreeModelBody(body: unknown, suffix: string): boolean {
  const suf = suffix.toLowerCase();
  // Accept both "-free" and ":free" endings for a given suffix root "free".
  const roots = [suf.replace(/^[-:]/, "")];
  return modelsFromBody(body).some((m) => {
    const id = m.toLowerCase();
    return roots.some((r) => id.endsWith(`-${r}`) || id.endsWith(`:${r}`));
  });
}

/**
 * Decide whether a URL (CONNECT authority or absolute URL) targets a
 * free-model endpoint of an OpenCode provider. The definitive check happens on
 * the buffered request body; this is the cheap host/path pre-filter.
 */
export function looksLikeFreeEndpoint(
  host: string,
  path: string,
  knownFreeHosts: string[],
  chatPathRe: RegExp,
): boolean {
  const h = host.toLowerCase();
  const hostOk = knownFreeHosts.some((k) => h === k || h.endsWith(`.${k}`));
  return hostOk && chatPathRe.test(path);
}

/** Trigger strings: 429 status handled separately; here we scan bodies. */
const TRIGGER_PATTERNS = [
  "freeusagelimiterror",
  "rate limit exhausted",
  "free usage limit",
];

/** Case-insensitive check of an error body for quota-exhaustion markers. */
export function isQuotaExhaustedBody(text: string): boolean {
  const t = text.toLowerCase().replace(/\s+/g, " ");
  return TRIGGER_PATTERNS.some((p) => t.includes(p));
}

/** Should we intercept/retry this response? */
export function shouldRotate(status: number, bodyText: string): boolean {
  if (status === 429) return true;
  return isQuotaExhaustedBody(bodyText);
}
