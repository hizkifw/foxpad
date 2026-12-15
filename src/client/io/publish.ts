/**
 * Client side of publishing (see src/shared/protocol.ts).
 *
 * - Public page: the server renders the markdown (content visible to the server/Cloudflare), served at /p/:slug.
 * - Private link: {title, markdown} sealed under a random AES-256-GCM shareKey (AAD `share:<slug>`);
 *   the key only travels in the URL fragment: /s/:slug#<b64url(shareKey)>.
 *
 * slug / manageToken / shareKey live in the doc's catalog entry (synced E2EE between the user's own devices),
 * so any of the user's devices can update or unpublish. Updates reuse them so existing links keep working.
 * Switching kinds retires the old link (DELETE) and publishes under a fresh slug/token/key.
 */
import { fromBase64Url, toBase64Url } from "../../shared/base64";
import { HEADER_PROTOCOL, PROTOCOL_VERSION, type PublishKind, type PublishRequest, type PublishResponse } from "../../shared/protocol";
import { generateAesKey, importAesKey, randomToken, sealEnvelope } from "../crypto/e2ee";
import type { AppContext } from "../app-context";
import type { DocMeta } from "../storage/vault";
import { reportHttpResponseVersion } from "../updates";

export type PublishContext = Pick<AppContext, "vault" | "docMarkdown">;

export interface PublishOptions {
  /** Origin of the Foxpad server (default: location.origin). */
  baseUrl?: string;
  fetch?: typeof fetch;
}

export class PublishError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "PublishError";
  }
}

const enc = new TextEncoder();

function defaultOrigin(): string {
  return typeof location !== "undefined" ? location.origin : "";
}

function endpoint(opts: PublishOptions | undefined, path: string): string {
  const base = (opts?.baseUrl ?? defaultOrigin()).replace(/\/+$/, "");
  return `${base}${path}`;
}

async function call(opts: PublishOptions | undefined, path: string, init: RequestInit): Promise<Response> {
  const f = opts?.fetch ?? globalThis.fetch.bind(globalThis);
  const headers = new Headers(init.headers);
  if (!headers.has(HEADER_PROTOCOL)) headers.set(HEADER_PROTOCOL, String(PROTOCOL_VERSION));
  let res: Response;
  try {
    res = await f(endpoint(opts, path), { ...init, headers, credentials: "omit" });
  } catch {
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    throw new PublishError(
      offline ? "You're offline. Connect to publish." : "Couldn't reach the server. Try again.",
    );
  }
  reportHttpResponseVersion(res);
  return res;
}

async function errorFrom(res: Response): Promise<PublishError> {
  let detail = "";
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body?.error === "string") detail = body.error;
  } catch {
    /* not JSON */
  }
  const msg =
    res.status === 426
      ? "Update Foxpad to continue publishing."
      : res.status === 403
        ? "Couldn't update this link — it belongs to another vault."
        : res.status === 413
          ? "Document exceeds the 1 MB publish limit."
          : `Server error ${res.status}${detail ? `: ${detail}` : ""}`;
  return new PublishError(msg, res.status);
}

/** Share URL for a published doc, or null. Private links include the decryption key fragment. */
export function publishedUrl(meta: DocMeta | undefined, origin: string = defaultOrigin()): string | null {
  if (!meta?.publishedSlug || !meta.publishKind) return null;
  const base = origin.replace(/\/+$/, "");
  if (meta.publishKind === "public") return `${base}/p/${meta.publishedSlug}`;
  if (!meta.shareKey) return null;
  return `${base}/s/${meta.publishedSlug}#${meta.shareKey}`;
}

/**
 * Publishes (or updates) `docId` as `kind`. Returns the shareable URL (private: including `#key`).
 * Throws PublishError with a user-presentable message on failure.
 */
export async function publishDoc(
  app: PublishContext,
  docId: string,
  kind: PublishKind,
  opts?: PublishOptions,
): Promise<{ url: string }> {
  let meta = app.vault.getMeta(docId);
  if (!meta) throw new PublishError("Document not found.");

  // Switching kinds: take the old link down first so it can't outlive the user's intent.
  if (meta.publishedSlug && meta.publishKind && meta.publishKind !== kind) {
    await unpublishDoc(app, docId, opts);
    meta = app.vault.getMeta(docId)!;
  }

  const reuse = !!meta.publishedSlug && !!meta.manageToken && meta.publishKind === kind;
  const slug = reuse ? meta.publishedSlug! : randomToken(12);
  const manageToken = reuse ? meta.manageToken! : randomToken(32);
  const title = (meta.title || "Untitled").slice(0, 300);
  const markdown = await app.docMarkdown(docId);

  let body: PublishRequest;
  let shareKey: string | undefined;
  if (kind === "public") {
    body = { kind, slug, manageToken, title, markdown };
  } else {
    let key: CryptoKey;
    if (reuse && meta.shareKey) {
      shareKey = meta.shareKey;
      key = await importAesKey(fromBase64Url(shareKey));
    } else {
      const k = await generateAesKey();
      key = k.key;
      shareKey = toBase64Url(k.raw);
    }
    const sealed = await sealEnvelope(key, enc.encode(JSON.stringify({ title, markdown })), enc.encode(`share:${slug}`));
    body = { kind, slug, manageToken, ciphertext: toBase64Url(sealed) };
  }

  const res = await call(opts, "/api/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await errorFrom(res);
  const data = (await res.json()) as PublishResponse;

  app.vault.updateMeta(docId, { publishedSlug: slug, publishKind: kind, manageToken, shareKey });
  const url = typeof data?.url === "string" ? data.url : endpoint(opts, `/${kind === "public" ? "p" : "s"}/${slug}`);
  return { url: kind === "private" ? `${url}#${shareKey}` : url };
}

/** Removes the published copy. A 404 (already gone) also clears the local publish fields. */
export async function unpublishDoc(app: PublishContext, docId: string, opts?: PublishOptions): Promise<void> {
  const meta = app.vault.getMeta(docId);
  if (!meta?.publishedSlug) return;
  const clear = () =>
    app.vault.updateMeta(docId, {
      publishedSlug: undefined,
      publishKind: undefined,
      manageToken: undefined,
      shareKey: undefined,
    });
  if (!meta.manageToken) {
    clear();
    return;
  }
  const res = await call(opts, `/api/publish/${encodeURIComponent(meta.publishedSlug)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${meta.manageToken}` },
  });
  if (res.ok || res.status === 404) {
    clear();
    return;
  }
  throw await errorFrom(res);
}
