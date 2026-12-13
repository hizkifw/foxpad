/**
 * Read-only viewer for private (E2EE) share links: /s/:slug#<b64url shareKey>.
 * Fetches the ciphertext from /api/share/:slug and decrypts it locally; the key never leaves the browser
 * (URL fragments are not sent to servers). Kept lean on purpose: e2ee + base64 + markdown-it only.
 */
import MarkdownIt from "markdown-it";
import type { StateCore } from "markdown-it";
import { importAesKey, openEnvelope } from "./crypto/e2ee";
import { fromBase64Url } from "../shared/base64";
import type { ShareFetchResponse } from "../shared/protocol";
import "./styles/viewer.css";

/* ---------------- markdown ---------------- */

const md = new MarkdownIt({ html: false, linkify: true, typographer: false });

const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/;
/** Same allowlist as the server's public renderer: relative, http, https, mailto. */
md.validateLink = (url: string): boolean => {
  // Strip characters browsers ignore inside schemes (whitespace/control chars).
  const u = url.replace(/[\u0000- ]/g, "").toLowerCase();
  const m = SCHEME_RE.exec(u);
  if (!m) return true;
  return m[1] === "http" || m[1] === "https" || m[1] === "mailto";
};

const defaultLinkOpen =
  md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  tokens[idx].attrSet("rel", "noopener noreferrer nofollow ugc");
  return defaultLinkOpen(tokens, idx, options, env, self);
};

const TASK_RE = /^\[([ xX])\](?=\s|$)\s?/;

/** GFM task list items: `- [ ] foo` / `- [x] foo` → disabled checkbox. */
function taskLists(state: StateCore): void {
  const tokens = state.tokens;
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i];
    if (inline.type !== "inline" || tokens[i - 1].type !== "paragraph_open" || tokens[i - 2].type !== "list_item_open") {
      continue;
    }
    const m = TASK_RE.exec(inline.content);
    const first = inline.children?.[0];
    if (!m || !first || first.type !== "text" || !TASK_RE.test(first.content)) continue;
    const checked = m[1] !== " ";
    first.content = first.content.replace(TASK_RE, "");
    inline.content = inline.content.replace(TASK_RE, "");
    const box = new state.Token("html_inline", "", 0);
    box.content = `<input class="task-list-item-checkbox" type="checkbox" disabled${checked ? " checked" : ""}> `;
    inline.children!.unshift(box);
    tokens[i - 2].attrJoin("class", "task-list-item");
    // Mark the enclosing list.
    const level = tokens[i - 2].level - 1;
    for (let j = i - 3; j >= 0; j--) {
      const t = tokens[j];
      if (t.level === level && (t.type === "bullet_list_open" || t.type === "ordered_list_open")) {
        if (!String(t.attrGet("class") ?? "").includes("contains-task-list")) t.attrJoin("class", "contains-task-list");
        break;
      }
    }
  }
}
md.core.ruler.push("fp_task_lists", taskLists); // after text_join, so "[ ] foo" is one text token

/* ---------------- page ---------------- */

const main = document.getElementById("viewer") as HTMLElement;

function showMessage(title: string, detail: string): void {
  document.title = `${title} — Foxpad`;
  const h1 = document.createElement("h1");
  h1.textContent = title;
  const p = document.createElement("p");
  p.className = "fpv-status";
  p.textContent = detail;
  main.replaceChildren(h1, p);
  main.classList.add("fpv-message");
}

async function run(): Promise<void> {
  const m = /^\/s\/([A-Za-z0-9_-]{10,64})\/?$/.exec(location.pathname);
  if (!m) {
    showMessage("Not found", "This doesn't look like a Foxpad share link.");
    return;
  }
  const slug = m[1];
  const keyStr = location.hash.replace(/^#/, "");
  if (!keyStr) {
    showMessage("Missing key", "This link is missing its decryption key (the part after #). Ask the sender for the full link.");
    return;
  }
  let key: CryptoKey;
  try {
    const raw = fromBase64Url(keyStr);
    if (raw.length !== 32) throw new Error("bad key length");
    key = await importAesKey(raw);
  } catch {
    showMessage("Invalid key", "The decryption key in this link is damaged. Ask the sender for the full link.");
    return;
  }

  let res: Response;
  try {
    res = await fetch(`/api/share/${encodeURIComponent(slug)}`, { credentials: "omit", cache: "no-store" });
  } catch {
    showMessage("Couldn't load", "The document couldn't be loaded. Check your connection and try again.");
    return;
  }
  if (res.status === 404) {
    showMessage("Not found", "This document doesn't exist or is no longer shared.");
    return;
  }
  if (!res.ok) {
    showMessage("Couldn't load", `The server returned an error (${res.status}). Try again later.`);
    return;
  }

  let doc: { title?: unknown; markdown?: unknown };
  try {
    const { ciphertext } = (await res.json()) as ShareFetchResponse;
    const plain = await openEnvelope(key, fromBase64Url(ciphertext), new TextEncoder().encode(`share:${slug}`));
    doc = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    showMessage("Can't decrypt", "This document couldn't be decrypted. The link may be incomplete or out of date.");
    return;
  }
  const title = typeof doc.title === "string" && doc.title.trim() ? doc.title : "Untitled";
  const markdown = typeof doc.markdown === "string" ? doc.markdown : "";
  document.title = `${title} — Foxpad`;
  const article = document.createElement("article");
  article.className = "fpv-doc";
  // markdown-it with html:false escapes all raw HTML; links are restricted by validateLink above.
  article.innerHTML = md.render(markdown);
  // The Foxpad title lives outside the document body: show it as the heading unless the body already starts with it.
  const first = article.firstElementChild;
  if (!(first?.tagName === "H1" && first.textContent?.trim() === title.trim())) {
    const h1 = document.createElement("h1");
    h1.textContent = title;
    article.prepend(h1);
  }
  main.classList.remove("fpv-message");
  main.replaceChildren(article);
}

void run();
addEventListener("hashchange", () => void run());
