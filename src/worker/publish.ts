import MarkdownIt from "markdown-it";
import taskLists from "markdown-it-task-lists";
import type { PublishKind, PublishRequest, PublishResponse, ShareFetchResponse } from "../shared/protocol";
import type { Env } from "./env";
import { API_SECURITY_HEADERS, apiError, json, rateLimited, sha256Hex, timingSafeEqualStr, withHeaders } from "./http";

/** KV record stored at `pub:<slug>`. */
interface PublishedRecord {
  kind: PublishKind;
  title?: string;
  html?: string;
  ciphertext?: string;
  manageHash: string;
  createdAt: number;
  updatedAt: number;
}

const SLUG_RE = /^[A-Za-z0-9_-]{10,64}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_BODY_BYTES = 1024 * 1024;
/**
 * Cap on the stored KV value (rendered HTML can expand well beyond the 1 MiB markdown, e.g. many tiny
 * links or table cells). KV's own limit is 25 MiB; we stay far below it.
 */
export const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_TITLE_CHARS = 300;
const MIN_MANAGE_TOKEN = 32;
const MAX_MANAGE_TOKEN = 512;

export const PUBLIC_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export const VIEWER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const kvKey = (slug: string) => `pub:${slug}`;

/* ---------------- markdown rendering ---------------- */

const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
md.use(taskLists, { enabled: false });

const SAFE_IMAGE_DATA_RE = /^data:image\/(gif|png|jpeg|webp);/;
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/;
md.validateLink = (url: string): boolean => {
  const u = url.trim().toLowerCase();
  const m = SCHEME_RE.exec(u);
  if (!m) return true; // relative / fragment
  const scheme = m[1];
  if (scheme === "http" || scheme === "https" || scheme === "mailto") return true;
  return scheme === "data" && SAFE_IMAGE_DATA_RE.test(u);
};
const defaultLinkOpen =
  md.renderer.rules.link_open ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  tokens[idx].attrSet("rel", "noopener noreferrer nofollow ugc");
  return defaultLinkOpen(tokens, idx, options, env, self);
};

export function renderMarkdown(markdown: string): string {
  return md.render(markdown);
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const PAGE_CSS = `
:root{color-scheme:light dark;--fg:#1f2328;--bg:#fff;--muted:#59636e;--border:#d1d9e0;--code:#f6f8fa;--link:#0969da}
@media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--bg:#0d1117;--muted:#9198a1;--border:#3d444d;--code:#161b22;--link:#4493f8}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
main{max-width:46rem;margin:0 auto;padding:2.5rem 1.25rem 4rem;overflow-wrap:break-word}
h1,h2,h3,h4,h5,h6{line-height:1.25;margin:1.6em 0 .6em}
h1{font-size:2em}h2{font-size:1.5em;border-bottom:1px solid var(--border);padding-bottom:.3em}h3{font-size:1.25em}
a{color:var(--link)}
img{max-width:100%;height:auto}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em}
code{background:var(--code);padding:.15em .35em;border-radius:4px}
pre{background:var(--code);padding:1em;border-radius:6px;overflow:auto;line-height:1.45}
pre code{background:none;padding:0}
blockquote{margin:1em 0;padding:0 1em;color:var(--muted);border-left:.25em solid var(--border)}
table{border-collapse:collapse;display:block;overflow:auto;margin:1em 0}
th,td{border:1px solid var(--border);padding:.4em .8em}
th{background:var(--code)}
hr{border:0;border-top:1px solid var(--border);margin:2em 0}
ul.contains-task-list{list-style:none;padding-left:1.2em}
.task-list-item-checkbox{margin:0 .4em 0 -1.2em;vertical-align:middle}
footer{margin-top:3rem;color:var(--muted);font-size:.85em}
`;

/** Plain-text summary of rendered HTML for link previews (OpenGraph / meta description). */
export function htmlToDescription(html: string, title: string, max = 200): string {
  let text = html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  // Drop a leading heading that just repeats the title.
  if (title && text.startsWith(title)) text = text.slice(title.length).trim();
  if (text.length > max) text = text.slice(0, max - 1).replace(/\s+\S*$/, "") + "…";
  return text;
}

export interface PageMeta {
  url: string;
  description: string;
  imageUrl: string;
  modified?: number;
}

function openGraphTags(title: string, meta: PageMeta): string {
  const tags: [string, string, string][] = [
    ["property", "og:type", "article"],
    ["property", "og:site_name", "Foxpad"],
    ["property", "og:title", title],
    ["property", "og:url", meta.url],
    ["property", "og:image", meta.imageUrl],
    ["property", "og:image:width", "512"],
    ["property", "og:image:height", "512"],
    ["property", "og:image:alt", "Foxpad"],
    ["name", "twitter:card", "summary"],
    ["name", "twitter:title", title],
  ];
  if (meta.description) {
    tags.push(["name", "description", meta.description]);
    tags.push(["property", "og:description", meta.description]);
    tags.push(["name", "twitter:description", meta.description]);
  }
  if (meta.modified) tags.push(["property", "article:modified_time", new Date(meta.modified).toISOString()]);
  return tags.map(([k, n, v]) => `<meta ${k}="${n}" content="${escapeHtml(v)}">`).join("\n");
}

function pageHtml(title: string, bodyHtml: string, meta?: PageMeta): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
${meta ? `<link rel="canonical" href="${escapeHtml(meta.url)}">\n${openGraphTags(title, meta)}` : ""}
<style>${PAGE_CSS}</style>
</head>
<body>
<main>
${bodyHtml}
<footer>Published with Foxpad</footer>
</main>
</body>
</html>`;
}

function pageHeaders(cache: string): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": PUBLIC_PAGE_CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cache-Control": cache,
  };
}

function notFoundPage(): Response {
  return new Response(pageHtml("Not found", "<h1>Not found</h1><p>This page does not exist or was unpublished.</p>"), {
    status: 404,
    headers: pageHeaders("no-store"),
  });
}

/* ---------------- routes ---------------- */

/** Returns a Response for publishing routes, or null when the path is not one of them. */
export async function handlePublishRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/publish") {
    if (method !== "POST") return apiError(405, "method not allowed");
    if (await rateLimited(env.PUBLISH_LIMITER, request)) return apiError(429, "too many requests");
    return handlePublish(request, env, url);
  }

  let m = /^\/api\/publish\/([^/]+)$/.exec(path);
  if (m) {
    if (method !== "DELETE") return apiError(405, "method not allowed");
    if (await rateLimited(env.PUBLISH_LIMITER, request)) return apiError(429, "too many requests");
    return handleUnpublish(request, env, m[1]);
  }

  m = /^\/api\/share\/([^/]+)$/.exec(path);
  if (m) {
    if (method !== "GET" && method !== "HEAD") return apiError(405, "method not allowed");
    const slug = m[1];
    if (!SLUG_RE.test(slug)) return apiError(404, "not found");
    const rec = await getRecord(env, slug);
    if (!rec || rec.kind !== "private" || !rec.ciphertext) return apiError(404, "not found");
    return json({ ciphertext: rec.ciphertext } satisfies ShareFetchResponse);
  }

  if (path.startsWith("/p/")) {
    m = /^\/p\/([^/]+)\/?$/.exec(path);
    if (!m || !SLUG_RE.test(m[1]) || (method !== "GET" && method !== "HEAD")) return notFoundPage();
    const rec = await getRecord(env, m[1]);
    if (!rec || rec.kind !== "public" || rec.html === undefined) return notFoundPage();
    // Foxpad titles live outside the document body, so show the title as the page heading
    // (unless the body already starts with the same h1, e.g. an imported "# Title" doc).
    const title = rec.title || "Untitled";
    const heading = `<h1>${escapeHtml(title)}</h1>`;
    const body = rec.html.trimStart().startsWith(heading) ? rec.html : `${heading}\n${rec.html}`;
    // Revalidate on every view so an unpublish/update takes effect immediately (no shared/browser cache).
    const origin = new URL(request.url).origin;
    const meta: PageMeta = {
      url: `${origin}/p/${m[1]}`,
      description: htmlToDescription(rec.html, title),
      imageUrl: `${origin}/icon-512.png`,
      modified: rec.updatedAt,
    };
    return new Response(pageHtml(title, body, meta), {
      status: 200,
      headers: pageHeaders("no-cache"),
    });
  }

  if (path.startsWith("/s/")) {
    m = /^\/s\/([^/]+)\/?$/.exec(path);
    if (!m || !SLUG_RE.test(m[1]) || (method !== "GET" && method !== "HEAD")) return notFoundPage();
    // `/viewer` rather than `/viewer.html`: the assets layer canonicalises *.html to the
    // extension-less path with a redirect, while `/viewer` serves viewer.html directly.
    const asset = await env.ASSETS.fetch(new Request(new URL("/viewer", request.url), { method: "GET" }));
    return withHeaders(asset, {
      "Content-Security-Policy": VIEWER_CSP,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Cache-Control": "no-cache",
    });
  }

  return null;
}

async function getRecord(env: Env, slug: string): Promise<PublishedRecord | null> {
  return env.PUBLISHED.get<PublishedRecord>(kvKey(slug), "json");
}

async function readJsonBody(request: Request): Promise<unknown | Response> {
  const ct = request.headers.get("Content-Type") ?? "";
  if (!/^application\/json\b/i.test(ct)) return apiError(415, "expected application/json");
  const len = Number(request.headers.get("Content-Length") ?? "0");
  if (len > MAX_BODY_BYTES) return apiError(413, "body too large");
  if (!request.body) return apiError(400, "missing body");
  // Read with a hard cap regardless of Content-Length.
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return apiError(413, "body too large");
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf));
  } catch {
    return apiError(400, "malformed JSON");
  }
}

async function handlePublish(request: Request, env: Env, url: URL): Promise<Response> {
  const body = await readJsonBody(request);
  if (body instanceof Response) return body;
  if (typeof body !== "object" || body === null) return apiError(400, "invalid request");
  const req = body as Partial<PublishRequest> & Record<string, unknown>;

  const { slug, manageToken, kind } = req;
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) return apiError(400, "invalid slug");
  if (
    typeof manageToken !== "string" ||
    manageToken.length < MIN_MANAGE_TOKEN ||
    manageToken.length > MAX_MANAGE_TOKEN
  ) {
    return apiError(400, "invalid manageToken");
  }
  if (kind !== "public" && kind !== "private") return apiError(400, "invalid kind");

  let fields: Pick<PublishedRecord, "title" | "html" | "ciphertext">;
  if (kind === "public") {
    const { title, markdown } = req as Record<string, unknown>;
    if (typeof title !== "string" || title.length > MAX_TITLE_CHARS) return apiError(400, "invalid title");
    if (typeof markdown !== "string") return apiError(400, "invalid markdown");
    fields = { title, html: renderMarkdown(markdown) };
  } else {
    const { ciphertext } = req as Record<string, unknown>;
    if (typeof ciphertext !== "string" || !B64URL_RE.test(ciphertext)) {
      return apiError(400, "invalid ciphertext");
    }
    fields = { ciphertext };
  }

  const manageHash = await sha256Hex(manageToken);
  const existing = await getRecord(env, slug);
  if (existing && !timingSafeEqualStr(existing.manageHash, manageHash)) {
    return apiError(403, "forbidden");
  }
  const now = Date.now();
  const rec: PublishedRecord = {
    kind,
    ...fields,
    manageHash,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const value = JSON.stringify(rec);
  if (new TextEncoder().encode(value).byteLength > MAX_RECORD_BYTES) return apiError(413, "document too large");
  await env.PUBLISHED.put(kvKey(slug), value);

  const res: PublishResponse = {
    slug,
    url: new URL(`/${kind === "public" ? "p" : "s"}/${slug}`, url.origin).toString(),
  };
  return json(res, existing ? 200 : 201);
}

async function handleUnpublish(request: Request, env: Env, slug: string): Promise<Response> {
  if (!SLUG_RE.test(slug)) return apiError(404, "not found");
  const existing = await getRecord(env, slug);
  if (!existing) return apiError(404, "not found");
  const auth = request.headers.get("Authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!m) return apiError(403, "forbidden");
  const hash = await sha256Hex(m[1]);
  if (!timingSafeEqualStr(existing.manageHash, hash)) return apiError(403, "forbidden");
  await env.PUBLISHED.delete(kvKey(slug));
  return new Response(null, { status: 204, headers: API_SECURITY_HEADERS });
}
