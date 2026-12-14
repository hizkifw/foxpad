import { describe, expect, it } from "vitest";
import type { DocMeta } from "../src/client/storage/vault";
import { ancestorIds, ancestorPath, buildDocTree, effectiveParentId, type DocTreeNode } from "../src/client/ui/doc-tree";

function doc(id: string, opts: Partial<Omit<DocMeta, "id">> = {}): DocMeta {
  return {
    id,
    title: opts.title ?? id.toUpperCase(),
    createdAt: opts.createdAt ?? 0,
    updatedAt: opts.updatedAt ?? opts.createdAt ?? 0,
    deletedAt: opts.deletedAt ?? null,
    parentId: opts.parentId ?? null,
  };
}

/** Compact tree notation: `a(b,c(d)),e`. */
function fmt(nodes: DocTreeNode[]): string {
  return nodes.map((n) => n.doc.id + (n.children.length ? `(${fmt(n.children)})` : "")).join(",");
}

function depths(nodes: DocTreeNode[], out: Record<string, number> = {}): Record<string, number> {
  for (const n of nodes) {
    out[n.doc.id] = n.depth;
    depths(n.children, out);
  }
  return out;
}

function count(nodes: DocTreeNode[]): number {
  return nodes.reduce((s, n) => s + 1 + count(n.children), 0);
}

/** Deterministic permutations of an array (rotations + reverse), to check order independence. */
function orderings<T>(xs: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i++) {
    const rot = [...xs.slice(i), ...xs.slice(0, i)];
    out.push(rot, [...rot].reverse());
  }
  return out;
}

describe("buildDocTree", () => {
  it("returns flat docs as roots sorted by updatedAt desc, then createdAt desc", () => {
    const docs = [
      doc("a", { createdAt: 1, updatedAt: 10 }),
      doc("b", { createdAt: 2, updatedAt: 30 }),
      doc("c", { createdAt: 3, updatedAt: 10 }),
      doc("d", { createdAt: 4, updatedAt: 20 }),
    ];
    const tree = buildDocTree(docs);
    expect(fmt(tree)).toBe("b,d,c,a");
    expect(tree.every((n) => n.depth === 0 && n.children.length === 0)).toBe(true);
    expect(buildDocTree([])).toEqual([]);
  });

  it("nests multiple levels with depths and sorts siblings at every level", () => {
    const docs = [
      doc("p", { updatedAt: 1 }),
      doc("q", { updatedAt: 5 }),
      doc("p1", { parentId: "p", updatedAt: 2 }),
      doc("p2", { parentId: "p", updatedAt: 9 }),
      doc("p2a", { parentId: "p2", updatedAt: 1, createdAt: 1 }),
      doc("p2b", { parentId: "p2", updatedAt: 1, createdAt: 3 }),
      doc("p2b1", { parentId: "p2b", updatedAt: 0 }),
    ];
    const tree = buildDocTree(docs);
    expect(fmt(tree)).toBe("q,p(p2(p2b(p2b1),p2a),p1)");
    expect(depths(tree)).toEqual({ q: 0, p: 0, p2: 1, p1: 1, p2b: 2, p2a: 2, p2b1: 3 });
    expect(tree[1].children[0].children[0].doc).toBe(docs[5]);
  });

  it("ignores trashed entries passed in `docs`", () => {
    expect(fmt(buildDocTree([doc("a"), doc("b", { deletedAt: 5 }), doc("c", { parentId: "b" })]))).toBe("a,c");
  });

  it("walks past a trashed intermediate parent and restores the nesting when it comes back", () => {
    const all = [
      doc("g", { updatedAt: 1 }),
      doc("p", { parentId: "g", deletedAt: 100 }),
      doc("c", { parentId: "p" }),
      doc("t", { deletedAt: 100 }),
      doc("u", { parentId: "t" }),
    ];
    const active = all.filter((d) => d.deletedAt === null);
    const tree = buildDocTree(active, all);
    expect(fmt(tree)).toBe("g(c),u"); // c → grandparent g; u → root (its only ancestor is trashed)
    expect(depths(tree)).toEqual({ g: 0, c: 1, u: 0 });

    const restored = all.map((d) => (d.id === "p" ? { ...d, deletedAt: null } : d));
    const active2 = restored.filter((d) => d.deletedAt === null);
    expect(fmt(buildDocTree(active2, restored))).toBe("g(p(c)),u");
  });

  it("treats a dangling or missing parentId as root", () => {
    const docs = [doc("a", { parentId: "purged", updatedAt: 2 }), doc("b", { parentId: "a" })];
    expect(fmt(buildDocTree(docs))).toBe("a(b)");
    // Without allDocs, a trashed parent isn't known at all: also root.
    expect(fmt(buildDocTree([doc("x", { parentId: "trashed" })]))).toBe("x");
  });

  it("breaks a 2-node cycle at the smallest id", () => {
    const docs = [doc("b", { parentId: "a" }), doc("a", { parentId: "b" })];
    for (const order of orderings(docs)) expect(fmt(buildDocTree(order))).toBe("a(b)");
  });

  it("breaks a 3-node cycle with a tail deterministically, losing no docs", () => {
    // a → b → c → a (child → parent), plus d hanging off a.
    const docs = [
      doc("a", { parentId: "b", updatedAt: 1 }),
      doc("b", { parentId: "c", updatedAt: 1 }),
      doc("c", { parentId: "a", updatedAt: 2 }),
      doc("d", { parentId: "a", updatedAt: 1 }),
      doc("e", { updatedAt: 0 }),
    ];
    for (const order of orderings(docs)) {
      const tree = buildDocTree(order);
      expect(fmt(tree)).toBe("a(c(b),d),e");
      expect(count(tree)).toBe(docs.length);
      expect(depths(tree)).toEqual({ a: 0, c: 1, b: 2, d: 1, e: 0 });
    }
  });

  it("handles self-parenting and cycles routed through trashed docs", () => {
    const all = [
      doc("s", { parentId: "s" }),
      doc("a", { parentId: "t" }),
      doc("t", { parentId: "a", deletedAt: 1 }), // a → (trashed t) → a
      doc("x", { parentId: "t1" }),
      doc("t1", { parentId: "t2", deletedAt: 1 }),
      doc("t2", { parentId: "t1", deletedAt: 1 }), // trashed-only cycle above x
    ];
    const active = all.filter((d) => d.deletedAt === null);
    const tree = buildDocTree(active, all);
    expect(fmt(tree).split(",").sort()).toEqual(["a", "s", "x"]);
    expect(count(tree)).toBe(3);
  });

  it("breaks independent cycles separately", () => {
    const docs = [
      doc("m", { parentId: "n" }),
      doc("n", { parentId: "m" }),
      doc("y", { parentId: "z", updatedAt: 1 }),
      doc("z", { parentId: "y", updatedAt: 1 }),
    ];
    expect(fmt(buildDocTree(docs))).toBe("y(z),m(n)");
  });
});

describe("effectiveParentId / ancestorIds / ancestorPath", () => {
  const all = [
    doc("root", { title: "Projects" }),
    doc("mid", { title: "Foxpad", parentId: "root" }),
    doc("gone", { title: "Old", parentId: "mid", deletedAt: 1 }),
    doc("leaf", { title: "Spec", parentId: "gone" }),
    doc("c1", { title: "C1", parentId: "c2" }),
    doc("c2", { title: "C2", parentId: "c1" }),
    doc("tail", { title: "Tail", parentId: "c2" }),
  ];
  const active = all.filter((d) => d.deletedAt === null);

  it("resolves the effective parent", () => {
    expect(effectiveParentId("root", active, all)).toBeNull();
    expect(effectiveParentId("mid", active, all)).toBe("root");
    expect(effectiveParentId("leaf", active, all)).toBe("mid"); // skips trashed "gone"
    expect(effectiveParentId("leaf", active)).toBeNull(); // "gone" unknown → dangling → root
    expect(effectiveParentId("c1", active, all)).toBeNull(); // smallest id in the cycle
    expect(effectiveParentId("c2", active, all)).toBe("c1");
    expect(effectiveParentId("gone", active, all)).toBeNull(); // trashed: not a node
    expect(effectiveParentId("nope", active, all)).toBeNull();
  });

  it("lists ancestor ids and titles from root to the immediate parent", () => {
    expect(ancestorIds("root", active, all)).toEqual([]);
    expect(ancestorIds("leaf", active, all)).toEqual(["root", "mid"]);
    expect(ancestorPath("leaf", active, all)).toEqual(["Projects", "Foxpad"]);
    expect(ancestorPath("mid", active, all)).toEqual(["Projects"]);
    expect(ancestorIds("tail", active, all)).toEqual(["c1", "c2"]);
    expect(ancestorPath("tail", active, all)).toEqual(["C1", "C2"]);
    expect(ancestorIds("c1", active, all)).toEqual([]);
    expect(ancestorPath("nope", active, all)).toEqual([]);
  });

  it("agrees with buildDocTree", () => {
    const walk = (nodes: DocTreeNode[], path: string[]): void => {
      for (const n of nodes) {
        expect(ancestorIds(n.doc.id, active, all)).toEqual(path);
        expect(effectiveParentId(n.doc.id, active, all)).toBe(path.length ? path[path.length - 1] : null);
        walk(n.children, [...path, n.doc.id]);
      }
    };
    const tree = buildDocTree(active, all);
    expect(count(tree)).toBe(active.length);
    walk(tree, []);
  });
});
