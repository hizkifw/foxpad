/** Shared HTTP helpers for the Worker. */

export const API_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};

export function withHeaders(res: Response, headers: Record<string, string>): Response {
  // Responses from fetch()/ASSETS can have immutable headers; copy first.
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  return out;
}

/**
 * Per-client-IP rate limit via a Workers Rate Limiting binding. Returns false (not limited) when the
 * binding is not configured or the limiter itself fails, so a missing binding never breaks the app.
 */
export async function rateLimited(limiter: RateLimit | undefined, request: Request): Promise<boolean> {
  if (!limiter) return false;
  const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
  try {
    const { success } = await limiter.limit({ key });
    return !success;
  } catch (err) {
    console.error("rate limiter error", err);
    return false;
  }
}

export function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...API_SECURITY_HEADERS, ...extra },
  });
}

export function apiError(status: number, message: string): Response {
  return json({ error: message }, status, status === 429 ? { "Retry-After": "60" } : {});
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison of two strings (equal-length fast path; length leak only). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.byteLength !== eb.byteLength) return false;
  return crypto.subtle.timingSafeEqual(ea, eb);
}
