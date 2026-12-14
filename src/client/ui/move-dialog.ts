/**
 * "Move to…" dialog: a filterable list of destinations (top level + every active doc in tree order, minus the doc
 * itself and its descendants). Choosing one calls `shell.moveDoc`.
 *
 * Markup: section.fp-dialog.fp-move-dialog > .fp-dialog-body > p.fp-muted, input.fp-move-search,
 *   ul.fp-move-list[role=listbox] > li.fp-move-item[role=option] (+ fp-move-item-active, fp-move-item-current)
 *     > span.fp-move-title, span.fp-move-path (when filtering a nested doc), span.fp-badge ("Current")
 *   li.fp-move-empty when nothing matches.
 */
import { openDialog } from "./dialog";
import { buildDocTree, effectiveParentId, type DocTreeNode } from "./doc-tree";
import { h, type Shell } from "./shell";

interface Destination {
  /** Target parent id; null = top level. */
  parentId: string | null;
  title: string;
  /** Ancestor titles, root first. */
  path: string[];
  depth: number;
}

let listCounter = 0;

export function openMoveDialog(shell: Shell, docId: string): void {
  const { vault } = shell;
  const meta = vault.getMeta(docId);
  if (!meta || meta.deletedAt !== null) return;
  const docs = vault.listDocs();
  const allDocs = vault.listDocs({ includeDeleted: true });
  const current = effectiveParentId(docId, docs, allDocs);

  const destinations: Destination[] = [{ parentId: null, title: "Top level", path: [], depth: 0 }];
  const walk = (nodes: DocTreeNode[], path: string[]) => {
    for (const n of nodes) {
      const d = n.doc;
      // Skip the doc itself and everything below it (stored links included, so a move can never form a cycle).
      if (d.id === docId || vault.isAncestor(docId, d.id)) continue;
      const title = d.title || "Untitled";
      destinations.push({ parentId: d.id, title, path, depth: n.depth });
      walk(n.children, [...path, title]);
    }
  };
  walk(buildDocTree(docs, allDocs), []);

  const listId = `fp-move-list-${++listCounter}`;
  const input = h("input", {
    class: "fp-input fp-move-search",
    type: "search",
    placeholder: "Filter destinations…",
    "aria-label": "Filter destinations",
    autocomplete: "off",
    spellcheck: "false",
    role: "combobox",
    "aria-expanded": "true",
    "aria-autocomplete": "list",
    "aria-controls": listId,
  });
  const listEl = h("ul", { class: "fp-move-list", id: listId, role: "listbox", "aria-label": "Destinations" });

  const dialog = openDialog({ title: "Move document", className: "fp-move-dialog", initialFocus: () => input });
  dialog.body.append(
    h("p", { class: "fp-muted" }, "Choose a new location for ", h("strong", { text: meta.title || "Untitled" }), "."),
    input,
    listEl,
  );

  let shown: Destination[] = [];
  let active = 0;

  const choose = (dest: Destination | undefined) => {
    if (!dest) return;
    dialog.close();
    if (dest.parentId !== current) shell.moveDoc(docId, dest.parentId);
  };

  const paint = () => {
    const filtering = input.value.trim() !== "";
    listEl.replaceChildren(
      ...shown.map((dest, i) => {
        const isCurrent = dest.parentId === current;
        const cls = ["fp-move-item"];
        if (i === active) cls.push("fp-move-item-active");
        if (isCurrent) cls.push("fp-move-item-current");
        const li = h(
          "li",
          {
            id: `${listId}-opt-${i}`,
            class: cls.join(" "),
            role: "option",
            "aria-selected": i === active ? "true" : "false",
            "data-parent-id": dest.parentId ?? "",
            style: `--fp-depth: ${filtering ? 0 : dest.depth}`,
          },
          h("span", { class: "fp-move-title", text: dest.title }),
          filtering && dest.path.length ? h("span", { class: "fp-move-path", text: dest.path.join(" / ") }) : null,
          isCurrent ? h("span", { class: "fp-badge", text: "Current" }) : null,
        );
        li.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in the filter field
        li.addEventListener("click", () => choose(dest));
        li.addEventListener("mousemove", () => {
          if (active !== i) {
            active = i;
            paint();
          }
        });
        return li;
      }),
    );
    if (!shown.length) listEl.append(h("li", { class: "fp-move-empty", role: "presentation", text: "No matching documents" }));
    input.setAttribute("aria-activedescendant", shown.length ? `${listId}-opt-${active}` : "");
    const act = listEl.querySelector<HTMLElement>(".fp-move-item-active");
    if (act && typeof act.scrollIntoView === "function") act.scrollIntoView({ block: "nearest" });
  };

  const filter = () => {
    const q = input.value.trim().toLowerCase();
    shown = destinations.filter((d) => {
      if (!q) return true;
      if (d.parentId === null) return "top level".includes(q) || "root".includes(q);
      return d.title.toLowerCase().includes(q) || [...d.path, d.title].join(" / ").toLowerCase().includes(q);
    });
    active = 0;
    paint();
  };

  input.addEventListener("input", filter);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!shown.length) return;
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
      paint();
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(shown[active]);
    }
  });

  filter();
}
