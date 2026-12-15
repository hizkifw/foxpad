/**
 * Collapsible document sidebar: new/import, instant search (title + full text), a nested doc tree with per-item
 * menu, drag-and-drop reparenting and WAI-ARIA tree keyboard navigation, trash, settings.
 *
 * Tree markup (search box empty):
 *   ul.fp-doclist[role=tree] > li.fp-tree-item[role=treeitem][data-tree-id][aria-level][aria-expanded?]
 *     > div.fp-doc[data-id][draggable] (toggle or spacer, .fp-doc-open, .fp-doc-actions)
 *     > ul.fp-doclist.fp-tree-children[role=group] (only when the node has children and is expanded)
 * `.fp-doc[data-id]` is always the row, never the item that wraps the children, so `.fp-sb-list .fp-doc` matches
 * exactly one element per visible doc. With a search query the list is flat (depth 0) and nested matches show their
 * ancestor path.
 *
 * Class names: fp-sidebar (root, provided by index.html), fp-sb-head, fp-brand, fp-sb-actions, fp-sb-new-row,
 * fp-sb-new, fp-sb-import, fp-sb-search, fp-sb-scroll, fp-sb-list, fp-sb-root-drop, fp-drop-over, fp-sb-empty,
 * fp-doclist, fp-tree-item, fp-tree-children, fp-doc, fp-doc-active, fp-doc-dragging, fp-doc-drop-target,
 * fp-doc-toggle, fp-doc-toggle-spacer, fp-doc-open, fp-doc-title, fp-doc-time, fp-doc-path, fp-doc-snippet,
 * fp-doc-actions, fp-doc-add, fp-doc-more, fp-doc-rename, fp-menu, fp-menu-item, fp-trash, fp-trash-list,
 * fp-doc-trashed, fp-doc-forever, fp-trash-foot, fp-trash-empty, fp-icon-btn.
 */
import type { DocMeta } from "../storage/vault";
import { ancestorPath, buildDocTree, effectiveParentId, type DocTreeNode } from "./doc-tree";
import { ICON, h, relativeTime, snippet, svgIcon, type Shell } from "./shell";

export interface SidebarHandle {
  render(): void;
  focusSearch(): void;
  destroy(): void;
}

/** dataTransfer type for an in-app doc drag (never "Files", so the app's file-drop import ignores it). */
const DOC_DRAG_MIME = "application/x-foxpad-doc";

/** Focusable controls inside a row whose focus survives a re-render. */
const KEEP_FOCUS = [".fp-doc-open", ".fp-doc-add", ".fp-doc-more", ".fp-doc-toggle"];

export function createSidebar(
  root: HTMLElement,
  shell: Shell,
  opts: { deferInitialRender?: boolean } = {},
): SidebarHandle {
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
  const importBtn = h(
    "button",
    { type: "button", class: "fp-btn fp-sb-import", "aria-label": "Import Markdown (.md)", title: "Import Markdown (.md)" },
    svgIcon(ICON.import, 16),
  );
  importBtn.addEventListener("click", () => void shell.importMarkdown());
  const newRow = h("div", { class: "fp-sb-new-row" }, newBtn, importBtn);

  const search = h("input", {
    type: "search",
    class: "fp-input",
    placeholder: "Search documents",
    "aria-label": "Search documents",
    autocomplete: "off",
    spellcheck: "false",
  });
  const searchWrap = h("div", { class: "fp-sb-search" }, svgIcon(ICON.search, 16), search);

  const list = h("ul", { class: "fp-doclist", role: "tree", "aria-label": "Documents" });
  const rootDrop = h("div", { class: "fp-sb-root-drop", hidden: true, text: "Move to top level" });
  const listNav = h("nav", { class: "fp-sb-list", "aria-label": "Documents" }, rootDrop, list);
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

  const scroll = h("div", { class: "fp-sb-scroll" }, listNav, empty, trash);
  root.replaceChildren(head, h("div", { class: "fp-sb-actions" }, newRow, searchWrap), scroll);

  const rowSelector = (id: string) => `.fp-doc[data-id="${CSS.escape(id)}"]`;
  const searching = () => search.value.trim() !== "";
  const isMobile = () => typeof matchMedia === "function" && matchMedia("(max-width: 759px)").matches;

  /** Active docs and the full catalog (trashed included), as the tree helpers want them. */
  const catalog = () => ({ docs: vault.listDocs(), allDocs: vault.listDocs({ includeDeleted: true }) });

  function newSubNote(parentId: string) {
    shell.setDocCollapsed(parentId, false);
    void shell.newDoc(parentId);
  }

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
      ["New sub-note", () => newSubNote(doc.id)],
      ["Rename", () => startRename(doc.id)],
      ["Move to…", () => shell.openMoveDialog(doc.id)],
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
    const row = list.querySelector<HTMLElement>(rowSelector(id));
    const meta = vault.getMeta(id);
    if (!row || !meta) return;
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
      list.querySelector<HTMLElement>(`${rowSelector(id)} .fp-doc-open`)?.focus();
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation(); // keep tree navigation keys out of the text field
      if (e.key === "Enter") {
        e.preventDefault();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    // Only the row is replaced: the nested children list below it stays visible.
    row.draggable = false;
    row.replaceChildren(input);
    input.focus();
    input.select();
  }

  /* ---------------- drag & drop ---------------- */

  let draggingId: string | null = null;

  /** Whether `dragId` may be dropped under `targetId` (null = top level). */
  function canDropOn(dragId: string, targetId: string | null): boolean {
    if (!dragId) return false;
    const { docs, allDocs } = catalog();
    const parent = effectiveParentId(dragId, docs, allDocs);
    if (targetId === null) return parent !== null;
    if (dragId === targetId) return false;
    if (vault.isAncestor(dragId, targetId)) return false;
    if (parent === targetId) return false; // already a direct child
    return true;
  }

  function clearDragState() {
    draggingId = null;
    for (const el of root.querySelectorAll(".fp-doc-dragging, .fp-doc-drop-target, .fp-drop-over")) {
      el.classList.remove("fp-doc-dragging", "fp-doc-drop-target", "fp-drop-over");
    }
    rootDrop.hidden = true;
  }

  function wireDrag(row: HTMLElement, doc: DocMeta) {
    row.addEventListener("dragstart", (e: DragEvent) => {
      if (searching() || renamingId) {
        e.preventDefault();
        return;
      }
      closeMenu();
      draggingId = doc.id;
      row.classList.add("fp-doc-dragging");
      if (e.dataTransfer) {
        e.dataTransfer.setData(DOC_DRAG_MIME, doc.id);
        e.dataTransfer.effectAllowed = "move";
      }
      const { docs, allDocs } = catalog();
      if (effectiveParentId(doc.id, docs, allDocs) !== null) rootDrop.hidden = false;
    });
    row.addEventListener("dragend", clearDragState);
    row.addEventListener("dragover", (e: DragEvent) => {
      if (draggingId === null || !canDropOn(draggingId, doc.id)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      row.classList.add("fp-doc-drop-target");
    });
    row.addEventListener("dragleave", (e: DragEvent) => {
      if (draggingId === null) return;
      const to = e.relatedTarget as Node | null;
      if (!to || !row.contains(to)) row.classList.remove("fp-doc-drop-target");
    });
    row.addEventListener("drop", (e: DragEvent) => {
      const dragId = draggingId ?? e.dataTransfer?.getData(DOC_DRAG_MIME) ?? "";
      if (!dragId || !canDropOn(dragId, doc.id)) return;
      e.preventDefault();
      e.stopPropagation();
      clearDragState();
      shell.moveDoc(dragId, doc.id);
    });
  }

  const isRootDropArea = (e: Event) => e.currentTarget === rootDrop || e.target === scroll || e.target === listNav;
  const onRootDragOver = (e: DragEvent) => {
    if (!isRootDropArea(e) || draggingId === null || !canDropOn(draggingId, null)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    rootDrop.classList.add("fp-drop-over");
  };
  const onRootDragLeave = (e: DragEvent) => {
    if (!isRootDropArea(e)) return;
    rootDrop.classList.remove("fp-drop-over");
  };
  const onRootDrop = (e: DragEvent) => {
    if (!isRootDropArea(e) || draggingId === null || !canDropOn(draggingId, null)) return;
    e.preventDefault();
    e.stopPropagation();
    const id = draggingId;
    clearDragState();
    shell.moveDoc(id, null);
  };
  for (const el of [rootDrop, scroll]) {
    el.addEventListener("dragover", onRootDragOver);
    el.addEventListener("dragleave", onRootDragLeave);
    el.addEventListener("drop", onRootDrop);
  }

  /* ---------------- rendering ---------------- */

  let gen = 0;

  interface RowOpts {
    depth: number;
    /** Tree mode: draggable, with a toggle or spacer. */
    tree: boolean;
    hasChildren?: boolean;
    collapsed?: boolean;
    snip?: string;
    path?: string[];
  }

  function docRow(doc: DocMeta, o: RowOpts): HTMLDivElement {
    const active = doc.id === shell.activeDocId();
    const title = doc.title || "Untitled";
    const open = h(
      "button",
      { type: "button", class: "fp-doc-open", "aria-current": active ? "page" : undefined },
      h("span", { class: "fp-doc-title", text: title }),
      h("span", { class: "fp-doc-time", text: relativeTime(doc.updatedAt) }),
      o.path?.length ? h("span", { class: "fp-doc-path", text: o.path.join(" / ") }) : null,
      o.snip ? h("span", { class: "fp-doc-snippet", text: o.snip }) : null,
    );
    open.addEventListener("click", () => {
      void shell.openDoc(doc.id);
      if (isMobile()) shell.toggleSidebar(false);
    });
    open.addEventListener("dblclick", () => startRename(doc.id));
    open.addEventListener("keydown", (e) => {
      if (e.key === "F2") {
        e.preventDefault();
        startRename(doc.id);
      }
    });

    const add = h("button", { type: "button", class: "fp-doc-add", "aria-label": `New sub-note in ${title}`, title: "New sub-note" }, svgIcon(ICON.plus, 14));
    add.addEventListener("click", (e) => {
      e.stopPropagation();
      newSubNote(doc.id);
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

    let lead: HTMLElement | null = null;
    if (o.tree && o.hasChildren) {
      const collapsed = !!o.collapsed;
      lead = h(
        "button",
        {
          type: "button",
          class: "fp-doc-toggle",
          "aria-label": `${collapsed ? "Expand" : "Collapse"} ${title}`,
          tabindex: "-1",
          "data-expanded": collapsed ? "false" : "true",
        },
        svgIcon(ICON.chevron, 14),
      );
      lead.addEventListener("click", (e) => {
        e.stopPropagation();
        shell.setDocCollapsed(doc.id, !collapsed);
        render();
      });
    } else if (o.tree) {
      lead = h("span", { class: "fp-doc-toggle-spacer", "aria-hidden": "true" });
    }

    const row = h(
      "div",
      {
        class: active ? "fp-doc fp-doc-active" : "fp-doc",
        "data-id": doc.id,
        style: `--fp-depth: ${o.depth}`,
        draggable: o.tree ? "true" : undefined,
      },
      lead,
      open,
      h("div", { class: "fp-doc-actions" }, add, more),
    );
    if (o.tree) wireDrag(row, doc);
    return row;
  }

  function treeItem(node: DocTreeNode): HTMLLIElement {
    const { doc, children, depth } = node;
    const hasChildren = children.length > 0;
    const collapsed = hasChildren && shell.isDocCollapsed(doc.id);
    const li = h(
      "li",
      {
        class: "fp-tree-item",
        role: "treeitem",
        "data-tree-id": doc.id,
        "aria-level": String(depth + 1),
        "aria-expanded": hasChildren ? (collapsed ? "false" : "true") : undefined,
      },
      docRow(doc, { depth, tree: true, hasChildren, collapsed }),
    );
    if (hasChildren && !collapsed) {
      li.append(h("ul", { class: "fp-doclist fp-tree-children", role: "group" }, ...children.map(treeItem)));
    }
    return li;
  }

  function searchItem(doc: DocMeta, path: string[], snip?: string): HTMLLIElement {
    return h(
      "li",
      { class: "fp-tree-item", role: "treeitem", "data-tree-id": doc.id, "aria-level": "1" },
      docRow(doc, { depth: 0, tree: false, path, snip }),
    );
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

  /**
   * Re-render while keeping focus on the equivalent element. Rows are `.fp-doc[data-id]` in both the tree
   * (row div) and the trash (li).
   */
  function swapList(target: HTMLElement, items: HTMLElement[]) {
    const active = document.activeElement as HTMLElement | null;
    const focusId = active && target.contains(active) ? active.closest<HTMLElement>(".fp-doc[data-id]")?.dataset.id : undefined;
    let focusCls = ".fp-doc-open";
    if (active?.dataset.fk) focusCls = `[data-fk="${active.dataset.fk}"]`;
    else {
      const keep = KEEP_FOCUS.find((sel) => active?.matches(sel));
      if (keep) focusCls = keep;
    }
    target.replaceChildren(...items);
    if (!focusId) return;
    const row = target.querySelector<HTMLElement>(rowSelector(focusId));
    (row?.querySelector<HTMLElement>(focusCls) ?? row?.querySelector<HTMLElement>(".fp-doc-open"))?.focus();
  }

  function render() {
    if (renamingId) return;
    const myGen = ++gen;
    const q = search.value.trim().toLowerCase();
    const { docs, allDocs } = catalog();
    const deleted = allDocs.filter((d) => d.deletedAt !== null);

    trash.hidden = deleted.length === 0 || !!q;
    trashSummary.textContent = `Trash (${deleted.length})`;
    trashSummary.setAttribute("aria-label", `Trash, ${deleted.length === 1 ? "1 document" : `${deleted.length} documents`}`);
    emptyTrashBtn.setAttribute("aria-label", `Empty trash (${deleted.length === 1 ? "1 document" : `${deleted.length} documents`})`);
    swapList(trashList, deleted.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0)).map(trashItem));

    if (!q) {
      swapList(list, buildDocTree(docs, allDocs).map(treeItem));
      empty.hidden = docs.length > 0;
      empty.textContent = "No documents yet.";
      return;
    }
    const titleHits = new Set(docs.filter((d) => d.title.toLowerCase().includes(q)).map((d) => d.id));
    const paths = new Map<string, string[]>();
    const pathOf = (id: string) => {
      let p = paths.get(id);
      if (!p) paths.set(id, (p = ancestorPath(id, docs, allDocs)));
      return p;
    };
    const item = (d: DocMeta, text: string | undefined): HTMLElement | null => {
      if (titleHits.has(d.id)) return searchItem(d, pathOf(d.id));
      if (text?.toLowerCase().includes(q)) return searchItem(d, pathOf(d.id), snippet(text, q, 70));
      return null;
    };
    const show = (items: (HTMLElement | null)[]) => {
      const shown = items.filter((x): x is HTMLElement => x !== null);
      swapList(list, shown);
      empty.hidden = shown.length > 0;
      empty.textContent = `No matches for “${search.value.trim()}”.`;
    };
    // Instant: title matches plus content matches already cached.
    show(docs.map((d) => item(d, shell.texts.peek(d.id))));
    // Then full-text over every doc.
    void shell.texts.all(docs.map((d) => d.id)).then((texts) => {
      if (myGen !== gen) return;
      show(docs.map((d) => item(d, texts.get(d.id) ?? "")));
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

  /* ---------------- tree keyboard navigation ---------------- */

  const openOf = (li: Element | null | undefined) => li?.querySelector<HTMLElement>(":scope > .fp-doc .fp-doc-open") ?? null;

  list.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement;
    if (!t.classList.contains("fp-doc-open")) return;
    const btns = Array.from(list.querySelectorAll<HTMLElement>(".fp-doc-open"));
    const i = btns.indexOf(t);
    const li = t.closest<HTMLElement>(".fp-tree-item");
    const id = li?.dataset.treeId;

    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        e.preventDefault();
        const n = i + (e.key === "ArrowDown" ? 1 : -1);
        if (n < 0) search.focus();
        else btns[Math.min(n, btns.length - 1)].focus();
        return;
      }
      case "Home":
      case "End":
        e.preventDefault();
        btns[e.key === "Home" ? 0 : btns.length - 1]?.focus();
        return;
      case "ArrowRight":
      case "ArrowLeft": {
        if (searching() || !li || !id) return;
        e.preventDefault();
        const expanded = li.getAttribute("aria-expanded");
        if (e.key === "ArrowRight") {
          if (expanded === "false") {
            shell.setDocCollapsed(id, false);
            render();
          } else if (expanded === "true") {
            openOf(li.querySelector(":scope > .fp-tree-children > .fp-tree-item"))?.focus();
          }
        } else if (expanded === "true") {
          shell.setDocCollapsed(id, true);
          render();
        } else {
          openOf(li.parentElement?.closest(".fp-tree-item"))?.focus();
        }
        return;
      }
    }
  });

  const unsub = vault.onCatalogChange(scheduleRender);
  const tick = setInterval(render, 60_000);
  if (!opts.deferInitialRender) render();

  return {
    render: scheduleRender,
    focusSearch: () => {
      search.focus();
      search.select();
    },
    destroy: () => {
      unsub();
      clearInterval(tick);
      cancelAnimationFrame(raf);
      closeMenu();
    },
  };
}
