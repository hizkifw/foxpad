import type { Env } from "./env";
import { API_SECURITY_HEADERS, apiError, rateLimited, withHeaders } from "./http";
import { handlePublishRoutes } from "./publish";

export { VaultSyncDO } from "./vault-sync-do";
export type { Env } from "./env";

const VAULT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SYNC_PATH_RE = /^\/api\/sync\/([^/]+)$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    const syncMatch = SYNC_PATH_RE.exec(path);
    if (syncMatch) {
      let vaultId: string;
      try {
        vaultId = decodeURIComponent(syncMatch[1]);
      } catch {
        return apiError(400, "invalid vault id");
      }
      if (!VAULT_ID_RE.test(vaultId)) return apiError(400, "invalid vault id");
      if (request.method !== "GET") return apiError(405, "method not allowed");
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return apiError(426, "expected websocket upgrade");
      }
      if (await rateLimited(env.SYNC_LIMITER, request)) return apiError(429, "too many requests");
      const stub = env.VAULT_SYNC.get(env.VAULT_SYNC.idFromName(vaultId));
      return stub.fetch(request);
    }

    if (path.startsWith("/api/") || path.startsWith("/p/") || path.startsWith("/s/")) {
      try {
        const res = await handlePublishRoutes(request, env, url);
        if (res) return res;
      } catch (err) {
        console.error("publish route error", err);
        return apiError(500, "internal error");
      }
      if (path.startsWith("/api/")) return apiError(404, "not found");
    }

    const res = await env.ASSETS.fetch(request);
    return path.startsWith("/api/") ? withHeaders(res, API_SECURITY_HEADERS) : res;
  },
} satisfies ExportedHandler<Env>;
