import {
  HEADER_APP_BUILD,
  HEADER_MIN_PROTOCOL,
  HEADER_PROTOCOL,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
} from "../shared/protocol";
import type { Env } from "./env";

let cachedAssetsBuild: string | null | undefined;

/** Effective minimum protocol version enforced by this Worker (env var may override for ops/tests). */
export function minProtocolVersion(env: Env): number {
  const raw = env.MIN_PROTOCOL_VERSION;
  if (!raw) return MIN_PROTOCOL_VERSION;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : MIN_PROTOCOL_VERSION;
}

/**
 * True when the client's reported protocol version is below the server's minimum.
 * Clients that omit `protocolVersion` are treated as version 1 (backwards-compatible until MIN_PROTOCOL_VERSION > 1).
 */
export function isClientVersionTooOld(clientVersion: unknown, env: Env): boolean {
  const v = typeof clientVersion === "number" && Number.isSafeInteger(clientVersion) ? clientVersion : 1;
  return v < minProtocolVersion(env);
}

/** Parses `X-Foxpad-Protocol` from an HTTP request header (returns undefined when absent). */
export function parseProtocolHeader(request: Request): number | undefined {
  const raw = request.headers.get(HEADER_PROTOCOL);
  if (!raw) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/**
 * Latest client build id deployed with this Worker. Uses `env.APP_BUILD` when configured, otherwise reads
 * `/version.json` from static assets once per isolate and caches it.
 */
export async function getAppBuild(env: Env): Promise<string | undefined> {
  if (env.APP_BUILD) return env.APP_BUILD;
  if (cachedAssetsBuild !== undefined) return cachedAssetsBuild ?? undefined;
  try {
    const res = await env.ASSETS?.fetch(new Request("https://assets.local/version.json"));
    if (res?.ok) {
      const data = (await res.json()) as { build?: unknown };
      if (typeof data?.build === "string" && data.build.length > 0 && data.build.length <= 64) {
        cachedAssetsBuild = data.build;
        return cachedAssetsBuild;
      }
    }
  } catch {
    // Missing in minimal test fixtures without built dist/client/version.json
  }
  cachedAssetsBuild = null;
  return undefined;
}

/** Version metadata headers attached to /api/* HTTP responses. */
export async function versionHeaders(env: Env): Promise<Record<string, string>> {
  const appBuild = await getAppBuild(env);
  return {
    [HEADER_PROTOCOL]: String(PROTOCOL_VERSION),
    [HEADER_MIN_PROTOCOL]: String(minProtocolVersion(env)),
    ...(appBuild ? { [HEADER_APP_BUILD]: appBuild } : {}),
  };
}
