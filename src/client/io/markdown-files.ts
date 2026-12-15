/**
 * Lightweight browser file-picker and drag-and-drop helpers for Markdown files.
 * Kept free of markdown-it / ProseMirror / Yjs so the app shell can wire them up
 * synchronously (preserving user-gesture requirements for `<input type="file">`)
 * without pulling the Markdown parser into the startup bundle.
 */

const MD_EXT = /\.(md|markdown|mdown|mkd|txt)$/i;
const MD_ACCEPT = ".md,.markdown,.txt,text/markdown,text/plain";

function isMarkdownFile(f: File): boolean {
  return MD_EXT.test(f.name) || f.type === "text/markdown" || f.type === "text/x-markdown";
}

export function pickMarkdownFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = MD_ACCEPT;
    input.style.display = "none";
    let done = false;
    const finish = (files: File[]) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => finish(Array.from(input.files ?? []).filter(isMarkdownFile)));
    input.addEventListener("cancel", () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

function dragMayContainMarkdown(dt: DataTransfer | null): boolean {
  if (!dt || !Array.from(dt.types).includes("Files")) return false;
  const items = Array.from(dt.items ?? []);
  // File names are hidden until drop; accept when any file item could be text.
  if (!items.length) return true;
  return items.some((it) => it.kind === "file" && (it.type === "" || it.type.startsWith("text/")));
}

/** Window-level drag & drop of .md files; returns uninstall fn. */
export function installMarkdownDrop(target: HTMLElement, onFiles: (files: File[]) => void): () => void {
  const win = target.ownerDocument.defaultView ?? window;
  let depth = 0;
  const setActive = (on: boolean) => target.classList.toggle("fp-drop-active", on);

  const onEnter = (e: DragEvent) => {
    if (!dragMayContainMarkdown(e.dataTransfer)) return;
    depth++;
    setActive(true);
  };
  const onOver = (e: DragEvent) => {
    if (!dragMayContainMarkdown(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    setActive(true);
  };
  const onLeave = (e: DragEvent) => {
    if (!dragMayContainMarkdown(e.dataTransfer)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) setActive(false);
  };
  const reset = () => {
    depth = 0;
    setActive(false);
  };
  const onDrop = (e: DragEvent) => {
    const accepted = dragMayContainMarkdown(e.dataTransfer);
    reset();
    if (!accepted) return;
    const files = Array.from(e.dataTransfer?.files ?? []).filter(isMarkdownFile);
    // Prevent the browser from navigating to the dropped file, and keep ProseMirror from inserting it.
    e.preventDefault();
    e.stopPropagation();
    if (files.length) onFiles(files);
  };

  // Capture phase so we see the drop before the editor's own drop handling.
  win.addEventListener("dragenter", onEnter, true);
  win.addEventListener("dragover", onOver, true);
  win.addEventListener("dragleave", onLeave, true);
  win.addEventListener("drop", onDrop, true);
  win.addEventListener("dragend", reset, true);
  return () => {
    win.removeEventListener("dragenter", onEnter, true);
    win.removeEventListener("dragover", onOver, true);
    win.removeEventListener("dragleave", onLeave, true);
    win.removeEventListener("drop", onDrop, true);
    win.removeEventListener("dragend", reset, true);
    reset();
  };
}
