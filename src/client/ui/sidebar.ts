/**
 * Collapsible document sidebar: new/import, instant search (title + full text), doc list with per-item menu,
 * trash, settings. Also exports the quiet sync status indicator.
 *
 * Class names: fp-sidebar (root, provided by index.html), fp-sb-head, fp-brand, fp-sb-new, fp-sb-search,
 * fp-doclist, fp-doc, fp-doc-active, fp-doc-open, fp-doc-title, fp-doc-time, fp-doc-snippet, fp-doc-more,
 * fp-doc-rename, fp-menu, fp-menu-item, fp-trash, fp-trash-list, fp-doc-trashed, fp-doc-forever, fp-trash-foot,
 * fp-trash-empty, fp-sb-foot, fp-icon-btn, fp-status, fp-status-dot.
 */
import type { SyncStatus } from "../sync/client";
import type { SyncStatusSource } from "../app-context";
import type { DocMeta } from "../storage/vault";
import { ICON, h, relativeTime, snippet, svgIcon, type Shell } from "./shell";

export interface SidebarHandle {
  render(): void;
  focusSearch(): void;
  destroy(): void;
}

export function createSidebar(root: HTMLElement, shell: Shell): SidebarHandle {
  const { vault } = shell;

  const settingsBtn = h("button", { type: "button", class: "fp-icon-btn", "aria-label": "Settings", title: "Settings" }, svgIcon(ICON.gear));
  settingsBtn.addEventListener("click", () => shell.openSettings());
  const closeBtn = h("button", { type: "button", class: "fp-icon-btn fp-sb-close", "aria-label": "Hide sidebar", title: "Hide sidebar" }, svgIcon(ICON.sidebar));
  closeBtn.addEventListener("click", () => shell.toggleSidebar(false));

  const head = h(
    "div",
    { class: "fp-sb-head" },
    h("span", { class: "fp-brand" }, h("img", { src: "/icon.svg", alt: "", width: "22", height: "22" }), "Foxpad"),
    settingsBtn,
    closeBtn,
  );

  const newBtn = h("button", { type: "button", class: "fp-btn fp-btn-primary fp-sb-new" }, svgIcon(ICON.plus, 16), "New document");
  newBtn.addEventListener("click", () => void shell.newDoc());

  const search = h("input", {
    type: "search",
    class: "fp-input",
    placeholder: "Search documents",
    "aria-label": "Search documents",
    autocomplete: "off",
    spellcheck: "false",
  });
  const searchWrap = h("div", { class: "fp-sb-search" }, svgIcon(ICON.search, 16), search);

  const list = h("ul", { class: "fp-doclist", role: "list" });
  const listNav = h("nav", { class: "fp-sb-list", "aria-label": "Documents" }, list);
  const empty = h("p", { class: "fp-sb-empty", hidden: true });

  const trashList = h("ul", { class: "fp-doclist fp-trash-list", role: "list", "aria-label": "Trash" });
  const trashSummary = h("summary", { text: "Trash" });
  const emptyTrashBtn = h("button", { type: "button", class: "fp-btn fp-btn-small fp-btn-danger fp-trash-empty", text: "Empty trash" });
  emptyTrashBtn.addEventListener("click", () => {
    void shell.emptyTrash().then((done) => {
      if (done) newBtn.focus(); // the trash section is gone now
    });
  });
  const trash = h("details", { class: "fp-trash" }, trashSummary, trashList, h("div", { class: "fp-trash-foot" }, emptyTrashBtn));

  const importBtn = h("button", { type: "button", class: "fp-btn fp-sb-import" }, svgIcon(ICON.upload, 16), "Import .md");
  importBtn.addEventListener("click", () => void shell.importMarkdown());
  const foot = h("div", { class: "fp-sb-foot" }, importBtn);

  const scroll = h("div", { class: "fp-sb-scroll" }, listNav, empty, trash);
  root.replaceChildren(head, h("div", { class: "fp-sb-actions" }, newBtn, searchWrap), scroll, foot);

  /* ---------------- per-item menu ---------------- */

  let menu: HTMLElement | null = null;
  let menuAnchor: HTMLElement | null = null;
  const closeMenu = (refocus = false) => {
    if (!menu) return;
    menu.remove();
    menu = null;
    menuAnchor?.setAttribute("aria-expanded", "false");
    if (refocus) menuAnchor?.focus();
    menuAnchor = null;
    document.removeEventListener("pointerdown", onOutside, true);
  };
  const onOutside = (e: Event) => {
    if (menu && !menu.contains(e.target as Node) && e.target !== menuAnchor) closeMenu();
  };

  function openMenu(anchor: HTMLElement, doc: DocMeta) {
    closeMenu();
    const items: [string, () => void][] = [
      ["Rename", () => startRename(doc.id)],
      ["Export as .md", () => void shell.exportDoc(doc.id)],
      ["Publish…", () => shell.openPublish(doc.id)],
      ["Move to trash", () => shell.deleteDoc(doc.id)],
    ];
    const m = h("div", { class: "fp-menu", role: "menu", "aria-label": `Actions for ${doc.title}` });
    for (const [label, run] of items) {
      const b = h("button", { type: "button", role: "menuitem", class: "fp-menu-item", tabindex: "-1", text: label });
      b.addEventListener("click", () => {
        closeMenu();
        run();
      });
      m.append(b);
    }
    m.addEventListener("keydown", (e) => {
      const btns = Array.from(m.querySelectorAll<HTMLButtonElement>(".fp-menu-item"));
      const i = btns.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const n = (i + (e.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length;
        btns[n].focus();
      } else if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        btns[e.key === "Home" ? 0 : btns.length - 1].focus();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
      } else if (e.key === "Tab") {
        closeMenu();
      }
    });
    document.body.append(m);
    const r = anchor.getBoundingClientRect();
    const mw = m.offsetWidth;
    const mh = m.offsetHeight;
    m.style.left = `${Math.max(8, Math.min(r.right - mw, innerWidth - mw - 8))}px`;
    m.style.top = `${r.bottom + 4 + mh > innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4}px`;
    menu = m;
    menuAnchor = anchor;
    anchor.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onOutside, true);
    (m.firstElementChild as HTMLElement).focus();
  }

  /* ---------------- rename ---------------- */

  let renamingId: string | null = null;

  function startRename(id: string) {
    const li = list.querySelector<HTMLElement>(`li[data-id="${CSS.escape(id)}"]`);
    const meta = vault.getMeta(id);
    if (!li || !meta) return;
    renamingId = id;
    const input = h("input", { class: "fp-input fp-doc-rename", "aria-label": "Document title" });
    input.value = meta.title === "Untitled" ? "" : meta.title;
    input.placeholder = "Untitled";
    let done = false;
    const finish = (commit: boolean) => {
      if (done) return;
      done = true;
      renamingId = null;
      if (commit) shell.renameDoc(id, input.value);
      render();
      list.querySelector<HTMLElement>(`li[data-id="${CSS.escape(id)}"] .fp-doc-open`)?.focus();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    li.replaceChildren(input);
    input.focus();
    input.select();
  }

  /* ---------------- rendering ---------------- */

  let gen = 0;

  function docItem(doc: DocMeta, snip?: string): HTMLLIElement {
    const active = doc.id === shell.activeDocId();
    const title = doc.title || "Untitled";
    const open = h(
      "button",
      { type: "button", class: "fp-doc-open", "aria-current": active ? "page" : undefined },
      h("span", { class: "fp-doc-title", text: title }),
      h("span", { class: "fp-doc-time", text: relativeTime(doc.updatedAt) }),
      snip ? h("span", { class: "fp-doc-snippet", text: snip }) : null,
    );
    open.addEventListener("click", () => {
      void shell.openDoc(doc.id);
      if (matchMedia("(max-width: 759px)").matches) shell.toggleSidebar(false);
    });
    open.addEventListener("dblclick", () => startRename(doc.id));
    open.addEventListener("keydown", (e) => {
      if (e.key === "F2") {
        e.preventDefault();
        startRename(doc.id);
      }
    });
    const more = h(
      "button",
      { type: "button", class: "fp-doc-more", "aria-label": `Actions for ${title}`, "aria-haspopup": "menu", "aria-expanded": "false" },
      svgIcon(ICON.more, 16),
    );
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      if (menuAnchor === more) closeMenu();
      else openMenu(more, doc);
    });
    return h("li", { class: active ? "fp-doc fp-doc-active" : "fp-doc", "data-id": doc.id }, open, more);
  }

  function trashItem(doc: DocMeta): HTMLLIElement {
    const title = doc.title || "Untitled";
    const restore = h("button", { type: "button", class: "fp-btn fp-btn-small", text: "Restore", "aria-label": `Restore ${title}`, "data-fk": "restore" });
    restore.addEventListener("click", () => shell.restoreDoc(doc.id));
    const forever = h(
      "button",
      { type: "button", class: "fp-doc-forever", "aria-label": `Delete ${title} forever`, title: "Delete forever", "data-fk": "forever" },
      svgIcon(ICON.trash, 16),
    );
    forever.addEventListener("click", () => {
      // Keep keyboard focus in the trash list: move it to a neighbour once this item is gone.
      const li = forever.closest("li");
      const neighbour = (li?.nextElementSibling ?? li?.previousElementSibling) as HTMLElement | null;
      const nextId = neighbour?.dataset.id;
      void shell.purgeDoc(doc.id).then((done) => {
        if (!done) return;
        render();
        const target = nextId ? trashList.querySelector<HTMLElement>(`li[data-id="${CSS.escape(nextId)}"] .fp-doc-forever`) : null;
        (target ?? (trash.hidden ? newBtn : trashSummary)).focus();
      });
    });
    return h(
      "li",
      { class: "fp-doc fp-doc-trashed", "data-id": doc.id },
      h(
        "span",
        { class: "fp-doc-open" },
        h("span", { class: "fp-doc-title", text: doc.title || "Untitled" }),
        h("span", { class: "fp-doc-time", text: `Deleted ${relativeTime(doc.deletedAt ?? doc.updatedAt)}` }),
      ),
      restore,
      forever,
    );
  }

  /** Re-render while keeping focus on the equivalent element. */
  function swapList(target: HTMLElement, items: HTMLElement[]) {
    const active = document.activeElement as HTMLElement | null;
    const focusId = active && target.contains(active) ? active.closest<HTMLElement>("li")?.dataset.id : undefined;
    const focusCls = active?.dataset.fk
      ? `[data-fk="${active.dataset.fk}"]`
      : active?.classList.contains("fp-doc-more")
        ? ".fp-doc-more"
        : ".fp-doc-open";
    target.replaceChildren(...items);
    if (focusId) target.querySelector<HTMLElement>(`li[data-id="${CSS.escape(focusId)}"] ${focusCls}`)?.focus();
  }

  function render() {
    if (renamingId) return;
    const myGen = ++gen;
    const q = search.value.trim().toLowerCase();
    const docs = vault.listDocs();
    const deleted = vault.listDocs({ includeDeleted: true }).filter((d) => d.deletedAt !== null);

    trash.hidden = deleted.length === 0 || !!q;
    trashSummary.textContent = `Trash (${deleted.length})`;
    trashSummary.setAttribute("aria-label", `Trash, ${deleted.length === 1 ? "1 document" : `${deleted.length} documents`}`);
    emptyTrashBtn.setAttribute("aria-label", `Empty trash (${deleted.length === 1 ? "1 document" : `${deleted.length} documents`})`);
    swapList(trashList, deleted.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0)).map(trashItem));

    if (!q) {
      swapList(list, docs.map((d) => docItem(d)));
      empty.hidden = docs.length > 0;
      empty.textContent = "No documents yet.";
      return;
    }
    const titleHits = docs.filter((d) => d.title.toLowerCase().includes(q));
    const show = (items: HTMLElement[]) => {
      swapList(list, items);
      empty.hidden = items.length > 0;
      empty.textContent = `No documents match “${search.value.trim()}”.`;
    };
    // Instant: title matches plus content matches already cached.
    const instant: HTMLElement[] = [];
    for (const d of docs) {
      const t = shell.texts.peek(d.id);
      if (titleHits.includes(d)) instant.push(docItem(d));
      else if (t?.toLowerCase().includes(q)) instant.push(docItem(d, snippet(t, q, 70)));
    }
    show(instant);
    // Then full-text over every doc.
    void shell.texts.all(docs.map((d) => d.id)).then((texts) => {
      if (myGen !== gen) return;
      const items: HTMLElement[] = [];
      for (const d of docs) {
        const t = texts.get(d.id) ?? "";
        if (titleHits.includes(d)) items.push(docItem(d));
        else if (t.toLowerCase().includes(q)) items.push(docItem(d, snippet(t, q, 70)));
      }
      show(items);
    });
  }

  let raf = 0;
  const scheduleRender = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(render);
  };

  search.addEventListener("input", render);
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && search.value) {
      e.preventDefault();
      e.stopPropagation();
      search.value = "";
      render();
    } else if (e.key === "ArrowDown" || e.key === "Enter") {
      const first = list.querySelector<HTMLElement>(".fp-doc-open");
      if (!first) return;
      e.preventDefault();
      if (e.key === "Enter") first.click();
      else first.focus();
    }
  });
  // Arrow-key navigation between doc items.
  list.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const t = e.target as HTMLElement;
    if (!t.classList.contains("fp-doc-open")) return;
    const btns = Array.from(list.querySelectorAll<HTMLElement>(".fp-doc-open"));
    const i = btns.indexOf(t);
    const n = i + (e.key === "ArrowDown" ? 1 : -1);
    e.preventDefault();
    if (n < 0) search.focus();
    else btns[Math.min(n, btns.length - 1)].focus();
  });

  const unsub = vault.onCatalogChange(scheduleRender);
  const tick = setInterval(render, 60_000);
  render();

  return {
    render: scheduleRender,
    focusSearch: () => {
      search.focus();
      search.select();
    },
    destroy: () => {
      unsub();
      clearInterval(tick);
      closeMenu();
    },
  };
}

/* ---------------- sync status ---------------- */

const STATUS: Record<SyncStatus, { state: "local" | "syncing" | "synced"; label: string; detail: string }> = {
  local: { state: "local", label: "Local-only", detail: "Sync is off — link a device in Settings to turn it on" },
  offline: { state: "local", label: "Local-only", detail: "Offline. Changes are saved on this device and will sync when you reconnect." },
  error: { state: "local", label: "Local-only", detail: "Sync problem. Changes are saved on this device; retrying in the background." },
  connecting: { state: "syncing", label: "Syncing", detail: "Connecting to the sync server…" },
  syncing: { state: "syncing", label: "Syncing", detail: "Syncing end-to-end encrypted changes…" },
  synced: { state: "synced", label: "Synced", detail: "All changes synced (end-to-end encrypted)." },
};

/** Quiet 3-state sync indicator (Local-only / Syncing / Synced) rendered into `el`. */
export function createSyncStatus(el: HTMLElement, sync: SyncStatusSource | null): () => void {
  const dot = h("span", { class: "fp-status-dot", "aria-hidden": "true" });
  const label = h("span", { class: "fp-status-label" });
  el.classList.add("fp-status");
  el.setAttribute("role", "status");
  el.replaceChildren(dot, label);
  const set = (s: SyncStatus) => {
    const info = STATUS[s] ?? STATUS.local;
    el.dataset.state = info.state;
    el.dataset.sync = s; // exact status ("local" = sync turned off on this device)
    label.textContent = info.label;
    el.title = info.detail;
    el.setAttribute("aria-label", `${info.label}. ${info.detail}`);
  };
  set(sync?.status ?? "local");
  return sync ? sync.onStatus(set) : () => {};
}
