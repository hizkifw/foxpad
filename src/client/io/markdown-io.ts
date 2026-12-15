/**
 * Markdown import/export between files, Y.Docs and the browser.
 */
import * as Y from "yjs";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import { parseMarkdown, serializeMarkdown } from "../editor/markdown";
import { schema } from "../editor/schema";

export const FRAGMENT_NAME = "prosemirror";

export { installMarkdownDrop, pickMarkdownFiles } from "./markdown-files";

export function yDocToMarkdown(ydoc: Y.Doc): string {
  const fragment = ydoc.getXmlFragment(FRAGMENT_NAME);
  if (fragment.length === 0) return "";
  const node = yXmlFragmentToProseMirrorRootNode(fragment, schema);
  return serializeMarkdown(node);
}

/** Replaces the fragment contents with the parsed markdown (diffed, in a single transaction). */
export function markdownIntoYDoc(md: string, ydoc: Y.Doc): void {
  const doc = parseMarkdown(md);
  const fragment = ydoc.getXmlFragment(FRAGMENT_NAME);
  ydoc.transact(() => {
    prosemirrorToYXmlFragment(doc, fragment);
  });
}

function stripInlineMarkdown(s: string): string {
  return s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1") // links/images -> text
    .replace(/<((?:https?|mailto):[^>]+)>/g, "$1") // autolinks
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(\*|_)(\S(?:.*?\S)?)\1/g, "$2")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Title for a document: text of the first non-empty line (heading markers & inline markup stripped). */
/**
 * Title + body for importing a .md file. Foxpad keeps the title outside the document body, so a leading
 * `# Heading` (first non-blank line, ATX level 1) becomes the title and is removed from the body instead of
 * showing up twice. Otherwise the title is derived with titleFromMarkdown and the body is unchanged.
 */
export function splitTitleFromMarkdown(md: string, fallbackName?: string): { title: string; body: string } {
  const text = md.replace(/\r\n?/g, "\n");
  const m = /^\s*#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*(?:\n|$)/.exec(text);
  if (m) {
    const title = stripInlineMarkdown(m[1].trim());
    if (title) {
      return {
        title: title.length > 120 ? title.slice(0, 117).trimEnd() + "…" : title,
        body: text.slice(m[0].length).replace(/^\s*\n/, ""),
      };
    }
  }
  return { title: titleFromMarkdown(md, fallbackName), body: md };
}

export function titleFromMarkdown(md: string, fallbackName?: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  // Skip YAML front matter.
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, k) => k > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (end > 0) i = end + 1;
  }
  for (; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line) continue;
    if (/^(`{3,}|~{3,})/.test(line)) continue; // fence markers
    if (/^([-*_])(\s*\1){2,}$/.test(line)) continue; // hr
    if (/^\|?\s*:?-{3,}/.test(line)) continue; // table delimiter row
    line = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/\s+#+\s*$/, "")
      .replace(/^(>\s*)+/, "")
      .replace(/^([-*+]|\d+[.)])\s+/, "")
      .replace(/^\[[ xX]\]\s+/, "")
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .replace(/\s*\|\s*/g, " ");
    const title = stripInlineMarkdown(line);
    if (title) return title.length > 120 ? title.slice(0, 117).trimEnd() + "…" : title;
  }
  if (fallbackName) {
    const name = fallbackName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "").trim();
    if (name) return name;
  }
  return "Untitled";
}

function safeFilename(name: string): string {
  let base = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/\s+/g, " ").trim() || "Untitled";
  if (base.length > 120) base = base.slice(0, 120).trimEnd();
  return /\.(md|markdown)$/i.test(base) ? base : `${base}.md`;
}

export function downloadMarkdown(filename: string, md: string): void {
  const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = safeFilename(filename);
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
