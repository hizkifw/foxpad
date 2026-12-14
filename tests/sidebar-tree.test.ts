// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FoxpadDB } from "../src/client/storage/idb";
import { Vault } from "../src/client/storage/vault";
import { openMoveDialog } from "../src/client/ui/move-dialog";
import { DocTextCache, type Shell } from "../src/client/ui/shell";
import { createSidebar, type SidebarHandle } from "../src/client/ui/sidebar";

let n = 0;
let db: FoxpadDB;
let vault: Vault;
let root: HTMLElement;
let sidebar: SidebarHandle | null = null;

type MockShell = Shell & {
  collapsed: Set<string>;
  newDoc: ReturnType<typeof vi.fn>;
  moveDoc: ReturnType<typeof vi.fn>;
  openDoc: ReturnType<typeof vi.fn>;
  openMoveDialog: ReturnType<typeof vi.fn>;
  setDocCollapsed: ReturnType<typeof vi.fn>;
};

function mockShell(): MockShell {
  const collapsed = new Set<string>();
  const shell = {
    db,
    vault,
    keys: {},
    vaultKey: new Uint8Array(32),
    sync: null,
    collapsed,
    texts: new DocTextCache(vault, () => false),
    activeDocId: () => null,
    openDoc: vi.fn(async () => {}),
    docMarkdown: vi.fn(async () => ""),
    setTheme: vi.fn(),
    setFont: vi.fn(),
    setVimMode: vi.fn(),
    setAutoPunctuation: vi.fn(),
    toast: vi.fn(() => ({ dismiss() {} })),
    newDoc: vi.fn(async () => {}),
    moveDoc: vi.fn(() => true),
    openMoveDialog: vi.fn(),
    importMarkdown: vi.fn(async () => {}),
    exportDoc: vi.fn(async () => {}),
    renameDoc: vi.fn((id: string, title: string) => vault.updateMeta(id, { title })),
    deleteDoc: vi.fn(),
    restoreDoc: vi.fn(),
    purgeDoc: vi.fn(async () => true),
    emptyTrash: vi.fn(async () => true),
    toggleSidebar: vi.fn(),
    toggleTheme: vi.fn(),
    toggleVimMode: vi.fn(),
    toggleAutoPunctuation: vi.fn(),
    openSettings: vi.fn(),
    openPublish: vi.fn(),
    openPalette: vi.fn(),
    print: vi.fn(),
    isDocCollapsed: (id: string) => collapsed.has(id),
    setDocCollapsed: vi.fn((id: string, c: boolean) => {
      if (c) collapsed.add(id);
      else collapsed.delete(id);
    }),
  };
  return shell as unknown as MockShell;
}

/** Creates a doc with a fixed updatedAt so sibling order is deterministic (newest first). */
async function doc(title: string, parentId: string | null, updatedAt: number): Promise<string> {
  const id = await vault.createDoc({ title, parentId });
  vault.updateMeta(id, { updatedAt, createdAt: updatedAt });
  return id;
}

/**
 * Tree used by most tests:
 *   Projects (A)
 *     Foxpad (B)
 *       Notes (C)
 *     Ideas (D)
 *   Inbox (E)
 */
async function seed() {
  const A = await doc("Projects", null, 1000);
  const E = await doc("Inbox", null, 900);
  const B = await doc("Foxpad", A, 800);
  const D = await doc("Ideas", A, 700);
  const C = await doc("Notes", B, 600);
  return { A, B, C, D, E };
}

const q = <T extends Element = HTMLElement>(sel: string, from: ParentNode = document) => from.querySelector<T>(sel)!;
const qa = <T extends Element = HTMLElement>(sel: string, from: ParentNode = document) => Array.from(from.querySelectorAll<T>(sel));
const row = (id: string) => q(`.fp-sb-list .fp-doc[data-id="${id}"]`);
const item = (id: string) => q(`.fp-sb-list li[data-tree-id="${id}"]`);
const openBtn = (id: string) => q<HTMLButtonElement>(".fp-doc-open", row(id));
const visibleTitles = () => qa(".fp-sb-list .fp-doc-title").map((el) => el.textContent);
const key = (el: HTMLElement, k: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

function drag(type: string, target: HTMLElement, dt: DataTransfer = new DataTransfer()): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "dataTransfer", { value: dt });
  target.dispatchEvent(ev);
  return ev;
}

/** Closes open dialogs the way a user would (Esc), so the dialog stack stays clean between tests. */
function closeDialogs() {
  for (let i = 0; i < 5 && document.querySelector(".fp-dialog"); i++) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  }
}

function mount(shell: Shell): SidebarHandle {
  sidebar = createSidebar(root, shell);
  return sidebar;
}

beforeEach(async () => {
  document.body.innerHTML = "";
  root = document.createElement("aside");
  root.className = "fp-sidebar";
  document.body.append(root);
  db = await FoxpadDB.open(`sidebar-tree-${++n}-${Math.random()}`);
  vault = await Vault.open(db);
});

afterEach(async () => {
  sidebar?.destroy();
  sidebar = null;
  closeDialogs();
  await vault.close({ discard: true });
  db.close();
});

describe("sidebar layout", () => {
  it("tucks an icon-only import button beside New document, with no footer", async () => {
    mount(mockShell());
    const newRow = q(".fp-sb-actions > .fp-sb-new-row");
    const [newBtn, importBtn] = Array.from(newRow.children) as HTMLButtonElement[];
    expect(newBtn.classList.contains("fp-sb-new")).toBe(true);
    expect(newBtn.textContent).toContain("New document");
    expect(importBtn.classList.contains("fp-sb-import")).toBe(true);
    expect(importBtn.getAttribute("aria-label")).toBe("Import Markdown (.md)");
    expect(importBtn.getAttribute("title")).toBe("Import Markdown (.md)");
    expect(importBtn.textContent?.trim()).toBe("");
    expect(importBtn.querySelector("svg")).not.toBeNull();
    expect(document.querySelector(".fp-sb-foot")).toBeNull();
    expect(Array.from(root.children).map((c) => c.className)).toEqual(["fp-sb-head", "fp-sb-actions", "fp-sb-scroll"]);
  });

  it("wires New document and Import", async () => {
    const shell = mockShell();
    mount(shell);
    q<HTMLButtonElement>(".fp-sb-new").click();
    q<HTMLButtonElement>(".fp-sb-import").click();
    expect(shell.newDoc).toHaveBeenCalledWith();
    expect(shell.importMarkdown).toHaveBeenCalled();
  });

  it("shows an empty state without documents", () => {
    mount(mockShell());
    expect(q(".fp-sb-empty").hidden).toBe(false);
    expect(q(".fp-sb-empty").textContent).toBe("No documents yet.");
  });
});

describe("tree rendering", () => {
  it("renders the nested tree with levels, depths, toggles and spacers", async () => {
    const { A, B, C, D, E } = await seed();
    mount(mockShell());
    const tree = q(".fp-sb-list > ul.fp-doclist");
    expect(tree.getAttribute("role")).toBe("tree");
    expect(tree.getAttribute("aria-label")).toBe("Documents");
    expect(visibleTitles()).toEqual(["Projects", "Foxpad", "Notes", "Ideas", "Inbox"]);

    const expectNode = (id: string, level: number, expanded: string | null) => {
      const li = item(id);
      expect(li.getAttribute("role")).toBe("treeitem");
      expect(li.getAttribute("aria-level")).toBe(String(level));
      expect(li.getAttribute("aria-expanded")).toBe(expanded);
      const r = li.firstElementChild as HTMLElement;
      expect(r.classList.contains("fp-doc")).toBe(true);
      expect(r.dataset.id).toBe(id);
      expect(r.getAttribute("style")).toContain(`--fp-depth: ${level - 1}`);
      expect(r.getAttribute("draggable")).toBe("true");
      if (expanded === null) {
        expect(r.querySelector(".fp-doc-toggle")).toBeNull();
        expect(r.querySelector(".fp-doc-toggle-spacer")).not.toBeNull();
      } else {
        expect(r.querySelector(".fp-doc-toggle")).not.toBeNull();
        expect(r.querySelector(".fp-doc-toggle-spacer")).toBeNull();
      }
    };
    expectNode(A, 1, "true");
    expectNode(B, 2, "true");
    expectNode(C, 3, null);
    expectNode(D, 2, null);
    expectNode(E, 1, null);

    // Children are nested in a role=group list inside the parent's li, not inside the row.
    const group = q(":scope > ul.fp-tree-children", item(A));
    expect(group.getAttribute("role")).toBe("group");
    expect(qa(":scope > li", group).map((li) => li.dataset.treeId)).toEqual([B, D]);
    // One .fp-doc per doc, none of them wrapping another row.
    const rows = qa(".fp-sb-list .fp-doc");
    expect(rows).toHaveLength(5);
    for (const r of rows) {
      expect(r.tagName).toBe("DIV");
      expect(r.querySelector(".fp-doc")).toBeNull();
    }
    expect(qa("[data-id]", tree).every((el) => el.classList.contains("fp-doc"))).toBe(true);
  });

  it("renders the action buttons for each row", async () => {
    const { A } = await seed();
    mount(mockShell());
    const actions = q(".fp-doc-actions", row(A));
    expect(q(".fp-doc-add", actions).getAttribute("aria-label")).toBe("New sub-note in Projects");
    expect(q(".fp-doc-more", actions).getAttribute("aria-label")).toBe("Actions for Projects");
  });

  it("walks past trashed parents", async () => {
    const { A, B, C } = await seed();
    vault.deleteDoc(B);
    mount(mockShell());
    expect(item(C).getAttribute("aria-level")).toBe("2");
    expect(item(C).parentElement?.closest("li")?.dataset.treeId).toBe(A);
  });

  it("toggles collapse via setDocCollapsed and updates aria-expanded", async () => {
    const { A, B } = await seed();
    const shell = mockShell();
    mount(shell);
    const toggle = q<HTMLButtonElement>(".fp-doc-toggle", row(A));
    expect(toggle.getAttribute("aria-label")).toBe("Collapse Projects");
    expect(toggle.dataset.expanded).toBe("true");
    toggle.click();
    expect(shell.setDocCollapsed).toHaveBeenLastCalledWith(A, true);
    expect(item(A).getAttribute("aria-expanded")).toBe("false");
    expect(item(A).querySelector(".fp-tree-children")).toBeNull();
    expect(document.querySelector(`.fp-doc[data-id="${B}"]`)).toBeNull();
    expect(visibleTitles()).toEqual(["Projects", "Inbox"]);
    const again = q<HTMLButtonElement>(".fp-doc-toggle", row(A));
    expect(again.getAttribute("aria-label")).toBe("Expand Projects");
    again.click();
    expect(shell.setDocCollapsed).toHaveBeenLastCalledWith(A, false);
    expect(item(A).getAttribute("aria-expanded")).toBe("true");
    expect(visibleTitles()).toEqual(["Projects", "Foxpad", "Notes", "Ideas", "Inbox"]);
  });

  it("does not open the doc when the toggle is clicked", async () => {
    const { A } = await seed();
    const shell = mockShell();
    mount(shell);
    q<HTMLButtonElement>(".fp-doc-toggle", row(A)).click();
    expect(shell.openDoc).not.toHaveBeenCalled();
  });

  it("adds a sub-note and expands the parent", async () => {
    const { A } = await seed();
    const shell = mockShell();
    shell.collapsed.add(A);
    mount(shell);
    q<HTMLButtonElement>(".fp-doc-add", row(A)).click();
    expect(shell.setDocCollapsed).toHaveBeenCalledWith(A, false);
    expect(shell.newDoc).toHaveBeenCalledWith(A);
    expect(shell.collapsed.has(A)).toBe(false);
    expect(shell.openDoc).not.toHaveBeenCalled();
  });

  it("opens a doc from its row", async () => {
    const { C } = await seed();
    const shell = mockShell();
    mount(shell);
    openBtn(C).click();
    expect(shell.openDoc).toHaveBeenCalledWith(C);
  });
});

describe("context menu", () => {
  it("lists the actions in order and runs them", async () => {
    const { B } = await seed();
    const shell = mockShell();
    mount(shell);
    q<HTMLButtonElement>(".fp-doc-more", row(B)).click();
    const items = qa<HTMLButtonElement>(".fp-menu .fp-menu-item");
    expect(items.map((b) => b.textContent)).toEqual(["New sub-note", "Rename", "Move to…", "Export as .md", "Publish…", "Move to trash"]);
    items[2].click();
    expect(shell.openMoveDialog).toHaveBeenCalledWith(B);
    expect(document.querySelector(".fp-menu")).toBeNull();

    q<HTMLButtonElement>(".fp-doc-more", row(B)).click();
    qa<HTMLButtonElement>(".fp-menu .fp-menu-item")[0].click();
    expect(shell.newDoc).toHaveBeenCalledWith(B);
    expect(shell.setDocCollapsed).toHaveBeenCalledWith(B, false);

    q<HTMLButtonElement>(".fp-doc-more", row(B)).click();
    qa<HTMLButtonElement>(".fp-menu .fp-menu-item")[5].click();
    expect(shell.deleteDoc).toHaveBeenCalledWith(B);
  });
});

describe("inline rename", () => {
  it("replaces only the row content and keeps the children list", async () => {
    const { A, B, D } = await seed();
    const shell = mockShell();
    mount(shell);
    key(openBtn(A), "F2");
    const r = row(A);
    const input = q<HTMLInputElement>(".fp-doc-rename", r);
    expect(r.children).toHaveLength(1);
    expect(input.value).toBe("Projects");
    expect(document.activeElement).toBe(input);
    const group = q(":scope > .fp-tree-children", item(A));
    expect(qa(":scope > li", group).map((li) => li.dataset.treeId)).toEqual([B, D]);
    expect(row(B).querySelector(".fp-doc-open")).not.toBeNull();

    input.value = "Work";
    key(input, "Enter");
    expect(shell.renameDoc).toHaveBeenCalledWith(A, "Work");
    expect(openBtn(A).querySelector(".fp-doc-title")?.textContent).toBe("Work");
    expect(document.activeElement).toBe(openBtn(A));
    expect(document.querySelector(".fp-doc-rename")).toBeNull();
  });

  it("cancels with Escape", async () => {
    const { B } = await seed();
    const shell = mockShell();
    mount(shell);
    openBtn(B).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    const input = q<HTMLInputElement>(".fp-doc-rename", row(B));
    input.value = "Nope";
    key(input, "Escape");
    expect(shell.renameDoc).not.toHaveBeenCalled();
    expect(openBtn(B).querySelector(".fp-doc-title")?.textContent).toBe("Foxpad");
  });
});

describe("keyboard navigation", () => {
  it("moves focus with ArrowDown / ArrowUp and back to the search box", async () => {
    const { A, B, E } = await seed();
    mount(mockShell());
    openBtn(A).focus();
    key(openBtn(A), "ArrowDown");
    expect(document.activeElement).toBe(openBtn(B));
    key(openBtn(B), "End");
    expect(document.activeElement).toBe(openBtn(E));
    key(openBtn(E), "Home");
    expect(document.activeElement).toBe(openBtn(A));
    key(openBtn(A), "ArrowUp");
    expect(document.activeElement).toBe(q(".fp-sb-search input"));
  });

  it("ArrowRight expands a collapsed node, then descends to its first child", async () => {
    const { A, B } = await seed();
    const shell = mockShell();
    shell.collapsed.add(A);
    mount(shell);
    expect(item(A).getAttribute("aria-expanded")).toBe("false");
    openBtn(A).focus();
    key(openBtn(A), "ArrowRight");
    expect(shell.setDocCollapsed).toHaveBeenCalledWith(A, false);
    expect(item(A).getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(openBtn(A));
    key(openBtn(A), "ArrowRight");
    expect(document.activeElement).toBe(openBtn(B));
  });

  it("ArrowLeft collapses an expanded node, or moves to the parent", async () => {
    const { A, B, C } = await seed();
    const shell = mockShell();
    mount(shell);
    openBtn(C).focus();
    key(openBtn(C), "ArrowLeft"); // leaf -> parent
    expect(document.activeElement).toBe(openBtn(B));
    key(openBtn(B), "ArrowLeft"); // expanded -> collapse
    expect(shell.setDocCollapsed).toHaveBeenLastCalledWith(B, true);
    expect(item(B).getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(openBtn(B));
    key(openBtn(B), "ArrowLeft"); // collapsed -> parent
    expect(document.activeElement).toBe(openBtn(A));
    key(openBtn(A), "ArrowLeft"); // collapse root
    expect(item(A).getAttribute("aria-expanded")).toBe("false");
    key(openBtn(A), "ArrowLeft"); // root without parent: stays
    expect(document.activeElement).toBe(openBtn(A));
  });
});

describe("drag and drop", () => {
  it("drops a doc onto another doc", async () => {
    const { A, D, E } = await seed();
    const shell = mockShell();
    mount(shell);
    const dt = new DataTransfer();
    drag("dragstart", row(E), dt);
    expect(dt.getData("application/x-foxpad-doc")).toBe(E);
    expect(row(E).classList.contains("fp-doc-dragging")).toBe(true);
    expect(q(".fp-sb-root-drop").hidden).toBe(true); // E is already top level

    const over = drag("dragover", row(D), dt);
    expect(over.defaultPrevented).toBe(true);
    expect(row(D).classList.contains("fp-doc-drop-target")).toBe(true);
    const drop = drag("drop", row(D), dt);
    expect(drop.defaultPrevented).toBe(true);
    expect(shell.moveDoc).toHaveBeenCalledWith(E, D);
    expect(row(D).classList.contains("fp-doc-drop-target")).toBe(false);
    expect(row(E).classList.contains("fp-doc-dragging")).toBe(false);
    expect(shell.moveDoc).toHaveBeenCalledTimes(1);
    expect(shell.moveDoc).not.toHaveBeenCalledWith(E, A);
  });

  it("rejects dropping onto itself, a descendant or its current parent", async () => {
    const { A, B, C } = await seed();
    const shell = mockShell();
    mount(shell);
    drag("dragstart", row(A));
    for (const target of [A, B, C]) {
      expect(drag("dragover", row(target)).defaultPrevented).toBe(false);
      expect(row(target).classList.contains("fp-doc-drop-target")).toBe(false);
      expect(drag("drop", row(target)).defaultPrevented).toBe(false);
    }
    drag("dragend", row(A));
    drag("dragstart", row(C));
    expect(drag("dragover", row(B)).defaultPrevented).toBe(false); // already its parent
    drag("drop", row(B));
    expect(shell.moveDoc).not.toHaveBeenCalled();
  });

  it("moves a nested doc to the top level through the root drop target", async () => {
    const { C } = await seed();
    const shell = mockShell();
    mount(shell);
    const rootDrop = q(".fp-sb-list > .fp-sb-root-drop");
    expect(rootDrop.hidden).toBe(true);
    expect(rootDrop.textContent).toBe("Move to top level");
    drag("dragstart", row(C));
    expect(rootDrop.hidden).toBe(false);
    expect(drag("dragover", rootDrop).defaultPrevented).toBe(true);
    expect(rootDrop.classList.contains("fp-drop-over")).toBe(true);
    drag("drop", rootDrop);
    expect(shell.moveDoc).toHaveBeenCalledWith(C, null);
    expect(rootDrop.hidden).toBe(true);
    expect(rootDrop.classList.contains("fp-drop-over")).toBe(false);
  });

  it("accepts a top-level drop on the empty sidebar area", async () => {
    const { B } = await seed();
    const shell = mockShell();
    mount(shell);
    drag("dragstart", row(B));
    expect(drag("dragover", q(".fp-sb-scroll")).defaultPrevented).toBe(true);
    drag("drop", q(".fp-sb-scroll"));
    expect(shell.moveDoc).toHaveBeenCalledWith(B, null);
  });

  it("ignores drags that are not doc drags, and clears state on dragend", async () => {
    const { B, E } = await seed();
    const shell = mockShell();
    mount(shell);
    expect(drag("dragover", row(E)).defaultPrevented).toBe(false); // e.g. files from the desktop
    drag("dragstart", row(B));
    drag("dragover", row(E));
    drag("dragend", row(B));
    expect(document.querySelector(".fp-doc-dragging, .fp-doc-drop-target")).toBeNull();
    expect(q(".fp-sb-root-drop").hidden).toBe(true);
    expect(drag("dragover", q(".fp-sb-scroll")).defaultPrevented).toBe(false);
  });

  it("does not start a drag while searching", async () => {
    const { B } = await seed();
    mount(mockShell());
    const search = q<HTMLInputElement>(".fp-sb-search input");
    search.value = "Foxpad";
    search.dispatchEvent(new Event("input"));
    expect(row(B).getAttribute("draggable")).toBeNull();
    expect(drag("dragstart", row(B)).defaultPrevented).toBe(false); // no drag handler attached at all
    expect(row(B).classList.contains("fp-doc-dragging")).toBe(false);
  });
});

describe("search mode", () => {
  it("flattens matches and shows the ancestor path of nested docs", async () => {
    const { B, C, E } = await seed();
    mount(mockShell());
    const search = q<HTMLInputElement>(".fp-sb-search input");
    search.value = "o"; // Projects, Foxpad, Notes, Inbox
    search.dispatchEvent(new Event("input"));
    expect(visibleTitles()).toEqual(["Projects", "Inbox", "Foxpad", "Notes"]);
    expect(qa(".fp-sb-list .fp-tree-children")).toHaveLength(0);
    expect(qa(".fp-sb-list .fp-doc-toggle, .fp-sb-list .fp-doc-toggle-spacer")).toHaveLength(0);
    for (const r of qa(".fp-sb-list .fp-doc")) expect(r.getAttribute("style")).toContain("--fp-depth: 0");
    expect(row(C).querySelector(".fp-doc-path")?.textContent).toBe("Projects / Foxpad");
    expect(row(B).querySelector(".fp-doc-path")?.textContent).toBe("Projects");
    expect(row(E).querySelector(".fp-doc-path")).toBeNull();
    expect(q(".fp-doc-path", openBtn(C))).not.toBeNull();
  });

  it("restores the tree when the search is cleared", async () => {
    await seed();
    mount(mockShell());
    const search = q<HTMLInputElement>(".fp-sb-search input");
    search.value = "notes";
    search.dispatchEvent(new Event("input"));
    expect(visibleTitles()).toEqual(["Notes"]);
    key(search, "Escape");
    expect(visibleTitles()).toEqual(["Projects", "Foxpad", "Notes", "Ideas", "Inbox"]);
  });
});

describe("openMoveDialog", () => {
  const options = () => qa(".fp-move-list .fp-move-item");
  const titles = () => options().map((li) => q(".fp-move-title", li).textContent);
  const filterInput = () => q<HTMLInputElement>(".fp-move-dialog .fp-move-search");

  it("excludes the doc and its descendants and marks the current parent", async () => {
    const { A, B } = await seed();
    const shell = mockShell();
    openMoveDialog(shell, B);
    expect(q(".fp-move-dialog .fp-dialog-title").textContent).toBe("Move document");
    expect(q(".fp-move-dialog .fp-muted strong").textContent).toBe("Foxpad");
    expect(q(".fp-move-list").getAttribute("role")).toBe("listbox");
    expect(titles()).toEqual(["Top level", "Projects", "Ideas", "Inbox"]);
    const current = qa(".fp-move-item-current");
    expect(current).toHaveLength(1);
    expect(current[0].dataset.parentId).toBe(A);
    expect(q(".fp-badge", current[0]).textContent).toBe("Current");
    expect(options().every((li) => li.getAttribute("role") === "option")).toBe(true);
  });

  it("marks Top level as current for a root doc", async () => {
    const { E } = await seed();
    openMoveDialog(mockShell(), E);
    expect(q(".fp-move-item-current .fp-move-title").textContent).toBe("Top level");
    expect(titles()).not.toContain("Inbox");
  });

  it("filters by title or path and shows breadcrumbs", async () => {
    const { A, C } = await seed();
    openMoveDialog(mockShell(), A);
    const input = filterInput();
    input.value = "notes";
    input.dispatchEvent(new Event("input"));
    expect(titles()).toEqual([]); // Notes lives under Projects, which is being moved
    expect(document.querySelector(".fp-move-empty")).not.toBeNull();

    closeDialogs();
    expect(document.querySelector(".fp-move-dialog")).toBeNull();
    openMoveDialog(mockShell(), C);
    const input2 = filterInput();
    input2.value = "projects / fox";
    input2.dispatchEvent(new Event("input"));
    expect(titles()).toEqual(["Foxpad"]);
    expect(q(".fp-move-item .fp-move-path").textContent).toBe("Projects");
    input2.value = "top";
    input2.dispatchEvent(new Event("input"));
    expect(titles()).toEqual(["Top level"]);
    input2.value = "root";
    input2.dispatchEvent(new Event("input"));
    expect(titles()).toEqual(["Top level"]);
  });

  it("selects with the keyboard and moves the doc", async () => {
    const { C, E } = await seed();
    const shell = mockShell();
    openMoveDialog(shell, C);
    const input = filterInput();
    input.value = "inbox";
    input.dispatchEvent(new Event("input"));
    expect(titles()).toEqual(["Inbox"]);
    key(input, "Enter");
    expect(shell.moveDoc).toHaveBeenCalledWith(C, E);
    expect(document.querySelector(".fp-move-dialog")).toBeNull();
  });

  it("moves the active option with the arrow keys", async () => {
    const { B } = await seed();
    const shell = mockShell();
    openMoveDialog(shell, B);
    const input = filterInput();
    expect(q(".fp-move-item-active .fp-move-title").textContent).toBe("Top level");
    key(input, "ArrowDown");
    key(input, "ArrowDown");
    expect(q(".fp-move-item-active .fp-move-title").textContent).toBe("Ideas");
    expect(input.getAttribute("aria-activedescendant")).toBe(q(".fp-move-item-active").id);
    key(input, "ArrowUp");
    key(input, "ArrowUp");
    key(input, "ArrowUp");
    expect(q(".fp-move-item-active .fp-move-title").textContent).toBe("Inbox"); // wraps
    key(input, "Enter");
    expect(shell.moveDoc).toHaveBeenCalledWith(B, vault.listDocs().find((d) => d.title === "Inbox")!.id);
  });

  it("selects by click; choosing the current location just closes", async () => {
    const { B } = await seed();
    const shell = mockShell();
    openMoveDialog(shell, B);
    q<HTMLElement>(".fp-move-item-current").click();
    expect(shell.moveDoc).not.toHaveBeenCalled();
    expect(document.querySelector(".fp-move-dialog")).toBeNull();

    openMoveDialog(shell, B);
    options()[0].click(); // Top level
    expect(shell.moveDoc).toHaveBeenCalledWith(B, null);
    expect(document.querySelector(".fp-move-dialog")).toBeNull();
  });
});
