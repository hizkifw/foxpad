/**
 * Pure helpers that turn the flat doc catalog (DocMeta with `parentId` links) into a tree. No DOM.
 *
 * Parent resolution (shared by every export so they always agree):
 * 1. Only active docs (deletedAt === null) become nodes.
 * 2. A doc's raw parent is its stored `parentId`. Trashed docs (looked up in `allDocs`) are walked past, so a doc whose
 *    parent is in the trash shows up under its nearest active ancestor. Restoring the parent restores the original
 *    nesting, since the stored `parentId` links are never rewritten by trashing.
 * 3. A missing (dangling or purged) parent, or a cycle made of trashed docs only, resolves to the root.
 * 4. Concurrent moves on different devices can leave a cycle among active docs in the CRDT. Each such cycle is broken
 *    by promoting its member with the lexicographically smallest id to the root. This only depends on the data, so
 *    every device converges to the same tree.
 */
import type { DocMeta } from "../storage/vault";

export interface DocTreeNode {
  doc: DocMeta;
  children: DocTreeNode[];
  depth: number;
}

interface Resolution {
  /** Active docs by id. */
  active: Map<string, DocMeta>;
  /** Effective (active, acyclic) parent of every active doc; null = root. */
  parent: Map<string, string | null>;
}

/** Same order as Vault.listDocs (updatedAt desc, createdAt desc), with id as a final deterministic tie-break. */
function compareDocs(a: DocMeta, b: DocMeta): number {
  return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function resolve(docs: DocMeta[], allDocs: DocMeta[] = docs): Resolution {
  const active = new Map<string, DocMeta>();
  for (const d of docs) if (d.deletedAt === null) active.set(d.id, d);
  const all = new Map<string, DocMeta>();
  for (const d of allDocs) all.set(d.id, d);
  for (const d of docs) all.set(d.id, d);

  // Step 2/3: nearest active ancestor through stored links (may still point into an active-doc cycle, or at itself).
  const rawParent = (id: string): string | null => {
    const visited = new Set<string>();
    let cur = all.get(id)?.parentId ?? null;
    while (cur !== null) {
      if (active.has(cur)) return cur;
      if (visited.has(cur)) return null; // cycle among trashed docs
      visited.add(cur);
      const meta = all.get(cur);
      if (!meta) return null; // dangling
      cur = meta.parentId ?? null;
    }
    return null;
  };

  const raw = new Map<string, string | null>();
  for (const id of active.keys()) raw.set(id, rawParent(id));

  // Step 4: each active doc has at most one parent, so cycles are disjoint; break each at its smallest id.
  const parent = new Map(raw);
  const state = new Map<string, 1 | 2>(); // 1 = on the current path, 2 = done
  for (const start of active.keys()) {
    if (state.has(start)) continue;
    const path: string[] = [];
    let cur: string | null = start;
    while (cur !== null && !state.has(cur)) {
      state.set(cur, 1);
      path.push(cur);
      cur = raw.get(cur) ?? null;
    }
    if (cur !== null && state.get(cur) === 1) {
      const cycle = path.slice(path.indexOf(cur));
      let min = cycle[0];
      for (const id of cycle) if (id < min) min = id;
      parent.set(min, null);
    }
    for (const id of path) state.set(id, 2);
  }
  return { active, parent };
}

function ancestorChain(docId: string, r: Resolution): string[] {
  const out: string[] = [];
  let cur = r.parent.get(docId) ?? null;
  // The resolved parent graph is acyclic; the size bound is only a belt-and-braces guard.
  while (cur !== null && out.length <= r.active.size) {
    out.push(cur);
    cur = r.parent.get(cur) ?? null;
  }
  return out.reverse();
}

/**
 * Builds a forest of DocTreeNodes from active (non-deleted) docs.
 * - `allDocs` (optional, defaults to `docs`) may include trashed docs so that when an intermediate
 *   parent is in trash, its active children walk up to the nearest active ancestor (or root).
 * - Handles dangling parentIds (missing/purged) by placing the doc at root.
 * - Handles CRDT-induced cycles deterministically: if a cycle exists among active docs, break the
 *   cycle by promoting the cycle member with the lexicographically smallest `id` to root. Every
 *   device converges to the identical tree.
 * - Siblings at every level are sorted by `updatedAt desc, createdAt desc` (same order as `listDocs`).
 */
export function buildDocTree(docs: DocMeta[], allDocs?: DocMeta[]): DocTreeNode[] {
  const r = resolve(docs, allDocs);
  const nodes = new Map<string, DocTreeNode>();
  for (const [id, doc] of r.active) nodes.set(id, { doc, children: [], depth: 0 });
  const roots: DocTreeNode[] = [];
  for (const [id, node] of nodes) {
    const p = r.parent.get(id) ?? null;
    (p === null ? roots : nodes.get(p)!.children).push(node);
  }
  const finish = (list: DocTreeNode[], depth: number): void => {
    list.sort((a, b) => compareDocs(a.doc, b.doc));
    for (const n of list) {
      n.depth = depth;
      finish(n.children, depth + 1);
    }
  };
  finish(roots, 0);
  return roots;
}

/**
 * Resolves the effective active parent id for `docId` (walking past trashed docs, breaking cycles
 * deterministically using the same rules as `buildDocTree`). Returns `null` if root or not found.
 */
export function effectiveParentId(docId: string, docs: DocMeta[], allDocs?: DocMeta[]): string | null {
  return resolve(docs, allDocs).parent.get(docId) ?? null;
}

/**
 * Returns ancestor titles from root to immediate active parent (excluding `docId` itself),
 * e.g. ["Projects", "Foxpad"]. Empty array for root docs.
 */
export function ancestorPath(docId: string, docs: DocMeta[], allDocs?: DocMeta[]): string[] {
  const r = resolve(docs, allDocs);
  return ancestorChain(docId, r).map((id) => r.active.get(id)!.title);
}

/**
 * Returns ancestor ids from root to immediate active parent (excluding `docId` itself).
 * Empty array for root docs.
 */
export function ancestorIds(docId: string, docs: DocMeta[], allDocs?: DocMeta[]): string[] {
  return ancestorChain(docId, resolve(docs, allDocs));
}
