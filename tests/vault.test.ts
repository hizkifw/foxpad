import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { FoxpadDB } from "../src/client/storage/idb";
import { CATALOG_ID, REMOTE_ORIGIN, Vault, type TabLink, type VaultOptions, type VaultWire } from "../src/client/storage/vault";

let n = 0;
const open: { vaults: Vault[]; dbs: FoxpadDB[] } = { vaults: [], dbs: [] };

async function freshDb(name = `test-${++n}-${Math.random()}`): Promise<FoxpadDB> {
  const db = await FoxpadDB.open(name);
  open.dbs.push(db);
  return db;
}

async function openVault(db: FoxpadDB, opts?: VaultOptions): Promise<Vault> {
  const v = await Vault.open(db, opts);
  open.vaults.push(v);
  return v;
}

afterEach(async () => {
  for (const v of open.vaults.splice(0)) await v.close({ discard: true });
  for (const db of open.dbs.splice(0)) db.close();
});

function appendParagraph(ydoc: Y.Doc, text: string): void {
  const frag = ydoc.getXmlFragment("prosemirror");
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  frag.insert(frag.length, [p]);
}

/** Simulates a second tab: a new connection + Vault on the same database name. */
async function reopen(dbName: string): Promise<{ db: FoxpadDB; vault: Vault }> {
  const db = await freshDb(dbName);
  return { db, vault: await openVault(db) };
}

describe("FoxpadDB", () => {
  it("meta defaults and patching", async () => {
    const db = await freshDb();
    expect(await db.getMeta()).toEqual({ lastSeenSeq: 0 });
    await db.setMeta({ vaultKey: "abc", lastSeenSeq: 5 });
    expect(await db.setMeta({ theme: "dark" })).toEqual({ vaultKey: "abc", lastSeenSeq: 5, theme: "dark" });
    await db.setMeta({ theme: undefined });
    expect(await db.getMeta()).toEqual({ vaultKey: "abc", lastSeenSeq: 5 });
  });

  it("ensureVaultKey is atomic: racing first launches agree on one key", async () => {
    const name = `race-${Math.random()}`;
    const db1 = await freshDb(name);
    const db2 = await freshDb(name);
    await db1.setMeta({ theme: "dark" });
    const [k1, k2] = await Promise.all([db1.ensureVaultKey("key-from-tab-1"), db2.ensureVaultKey("key-from-tab-2")]);
    expect(k1).toBe(k2);
    expect(["key-from-tab-1", "key-from-tab-2"]).toContain(k1);
    expect(await db1.getMeta()).toEqual({ lastSeenSeq: 0, theme: "dark", vaultKey: k1 });
    // Existing key is never overwritten.
    expect(await db2.ensureVaultKey("another")).toBe(k1);
  });

  it("deleteOutboxForDoc only drops that doc's records", async () => {
    const db = await freshDb();
    await db.addOutbox("d1", new Uint8Array([1]));
    await db.addOutbox("d2", new Uint8Array([2]));
    await db.addOutbox("d1", new Uint8Array([3]));
    await db.deleteOutboxForDoc("d1");
    expect((await db.listOutbox()).map((r) => r.docId)).toEqual(["d2"]);
  });

  it("outbox ordering, limits and deletion", async () => {
    const db = await freshDb();
    const a = await db.addOutbox("d1", new Uint8Array([1]));
    const b = await db.addOutbox("d2", new Uint8Array([2]));
    await db.addOutbox("d1", new Uint8Array([3]));
    const all = await db.listOutbox();
    expect(all.map((r) => r.docId)).toEqual(["d1", "d2", "d1"]);
    expect(all[2].update).toEqual(new Uint8Array([3]));
    expect(await db.listOutbox(1)).toHaveLength(1);
    expect((await db.listOutboxForDoc("d1")).map((r) => r.update[0])).toEqual([1, 3]);
    await db.deleteOutbox([a, b]);
    expect(await db.listOutbox()).toHaveLength(1);
    await db.clearOutbox();
    expect(await db.listOutbox()).toHaveLength(0);
  });
});

describe("Vault", () => {
  it("persists catalog and content across reopen", async () => {
    const name = `persist-${Math.random()}`;
    const db = await freshDb(name);
    const v = await openVault(db);
    const id = await v.createDoc({ title: "Notes" });
    const id2 = await v.createDoc();
    expect(v.getMeta(id2)?.title).toBe("Untitled");
    expect(v.getMeta(id)).toMatchObject({ id, title: "Notes", deletedAt: null });
    const ydoc = await v.openDoc(id);
    expect(await v.openDoc(id)).toBe(ydoc);
    appendParagraph(ydoc, "hello");
    appendParagraph(ydoc, "world");
    v.updateMeta(id, { publishedSlug: "slug1", publishKind: "public" });
    v.deleteDoc(id2);
    await v.flush();
    expect(await v.getDocText(id)).toBe("hello\nworld");

    const { vault: v2 } = await reopen(name);
    expect(v2.listDocs().map((d) => d.id)).toEqual([id]);
    expect(v2.listDocs({ includeDeleted: true })).toHaveLength(2);
    expect(v2.getMeta(id)).toMatchObject({ title: "Notes", publishedSlug: "slug1", publishKind: "public" });
    expect(v2.getMeta(id2)?.deletedAt).toBeTypeOf("number");
    expect(await v2.getDocText(id)).toBe("hello\nworld");
    const y2 = await v2.openDoc(id);
    expect(y2.getXmlFragment("prosemirror").length).toBe(2);
    expect(v2.allDocIds().sort()).toEqual([CATALOG_ID, id, id2].sort());
    v2.restoreDoc(id2);
    expect(v2.listDocs()).toHaveLength(2);
  });

  it("writes local updates to the outbox but not remote ones", async () => {
    const db = await freshDb();
    const v = await openVault(db);
    const seen: string[] = [];
    v.onLocalUpdate((docId) => seen.push(docId));
    const id = await v.createDoc({ title: "A" });
    const ydoc = await v.openDoc(id);
    appendParagraph(ydoc, "local");
    await v.flush();
    const outbox = await db.listOutbox();
    expect(outbox.map((r) => r.docId)).toEqual([CATALOG_ID, id]); // createDoc, edit (updatedAt bump is throttled)
    expect(seen).toEqual(outbox.map((r) => r.docId));

    // a remote update to the loaded doc
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
    const before = Y.encodeStateVector(other);
    appendParagraph(other, "remote");
    await v.applyRemoteUpdate(id, Y.encodeStateAsUpdate(other, before));
    await v.flush();
    expect(await db.listOutbox()).toHaveLength(outbox.length);
    expect(seen).toHaveLength(outbox.length);
    expect(await v.getDocText(id)).toBe("local\nremote");
    // remote state was persisted immediately
    const tmp = new Y.Doc();
    Y.applyUpdate(tmp, (await db.getDocState(id))!);
    expect(tmp.getXmlFragment("prosemirror").length).toBe(2);
  });

  it("applyRemoteUpdate to an unloaded doc is visible on open", async () => {
    const db = await freshDb();
    const v = await openVault(db);
    const src = new Y.Doc();
    appendParagraph(src, "from afar");
    await v.applyRemoteUpdate("remote-doc", Y.encodeStateAsUpdate(src));
    const src2 = new Y.Doc();
    Y.applyUpdate(src2, Y.encodeStateAsUpdate(src));
    const sv = Y.encodeStateVector(src2);
    appendParagraph(src2, "second");
    await v.applyRemoteUpdate("remote-doc", Y.encodeStateAsUpdate(src2, sv));
    expect(await db.listOutbox()).toHaveLength(0);
    expect(await v.getDocText("remote-doc")).toBe("from afar\nsecond");
    const ydoc = await v.openDoc("remote-doc");
    expect(ydoc.getXmlFragment("prosemirror").length).toBe(2);
    expect(await v.encodeDocState("remote-doc")).toEqual(Y.encodeStateAsUpdate(ydoc));
  });

  it("remote catalog updates fire onCatalogChange", async () => {
    const a = await openVault(await freshDb());
    const b = await openVault(await freshDb());
    let changes = 0;
    b.onCatalogChange(() => changes++);
    const id = await a.createDoc({ title: "Shared" });
    await b.applyRemoteUpdate(CATALOG_ID, await a.encodeDocState(CATALOG_ID));
    expect(changes).toBeGreaterThan(0);
    expect(b.getMeta(id)?.title).toBe("Shared");
  });

  it("two vaults converge through update exchange", async () => {
    const a = await openVault(await freshDb());
    const b = await openVault(await freshDb());
    const pipe = (from: Vault, to: Vault) =>
      from.onLocalUpdate((docId, u) => void to.applyRemoteUpdate(docId, u));
    pipe(a, b);
    pipe(b, a);

    const id = await a.createDoc({ title: "Doc" });
    const ya = await a.openDoc(id);
    appendParagraph(ya, "from A");
    await a.flush();
    await b.flush();
    expect(b.getMeta(id)?.title).toBe("Doc");
    const yb = await b.openDoc(id);
    appendParagraph(yb, "from B");
    b.updateMeta(id, { title: "Renamed by B" });
    a.updateMeta(id, { shareKey: "k" }); // concurrent edit of a different field merges
    await Promise.all([a.flush(), b.flush()]);
    await Promise.all([a.flush(), b.flush()]);

    expect(await a.getDocText(id)).toBe(await b.getDocText(id));
    expect((await a.getDocText(id)).split("\n").sort()).toEqual(["from A", "from B"]);
    for (const v of [a, b]) expect(v.getMeta(id)).toMatchObject({ title: "Renamed by B", shareKey: "k" });
    expect(await a.encodeDocState(id)).toBeTruthy();
    expect(Y.encodeStateVector(ya)).toEqual(Y.encodeStateVector(yb));
  });

  it("merges outbox updates on load when the state write never happened", async () => {
    const name = `crash-${Math.random()}`;
    const db = await freshDb(name);
    const v = await openVault(db, { saveDelayMs: 60_000 });
    const id = await v.createDoc({ title: "Crashy" });
    const ydoc = await v.openDoc(id);
    appendParagraph(ydoc, "unsaved");
    await v.outboxIdle();
    // "crash": no state was ever written to the docs store
    expect(await db.listDocStateIds()).toEqual([]);
    await v.close({ discard: true });

    const { db: db2, vault: v2 } = await reopen(name);
    expect(v2.getMeta(id)?.title).toBe("Crashy");
    expect(await v2.getDocText(id)).toBe("unsaved");
    await v2.openDoc(id);
    await v2.flush(); // compacts outbox-only changes into state
    expect((await db2.listDocStateIds()).sort()).toEqual([CATALOG_ID, id].sort());
  });

  it("deleting outbox records flushes pending state first", async () => {
    const name = `prune-${Math.random()}`;
    const db = await freshDb(name);
    const v = await openVault(db, { saveDelayMs: 60_000 });
    const id = await v.createDoc();
    appendParagraph(await v.openDoc(id), "kept");
    await v.outboxIdle();
    await db.deleteOutbox((await db.listOutbox()).map((r) => r.id));
    await v.close({ discard: true });
    const { vault: v2 } = await reopen(name);
    expect(await v2.getDocText(id)).toBe("kept");
  });

  it("a failed state flush aborts outbox deletion (records kept) and reports the error", async () => {
    const db = await freshDb();
    const v = await openVault(db, { saveDelayMs: 60_000 });
    const errors: string[] = [];
    v.onError((kind) => errors.push(kind));
    const id = await v.createDoc();
    appendParagraph(await v.openDoc(id), "unsaved");
    await v.outboxIdle();
    const ids = (await db.listOutbox()).map((r) => r.id);
    expect(ids.length).toBeGreaterThan(0);

    const realPut = db.putDocState.bind(db);
    db.putDocState = async () => {
      throw new Error("QuotaExceededError");
    };
    await expect(db.deleteOutbox(ids)).rejects.toThrow("QuotaExceededError");
    await expect(db.clearOutbox()).rejects.toThrow("QuotaExceededError");
    expect((await db.listOutbox()).map((r) => r.id)).toEqual(ids);
    expect(errors).toContain("save");

    // A closed doc whose final save failed is retried by the next flush, then pruning works.
    v.closeDoc(id);
    await new Promise((r) => setTimeout(r, 10));
    await expect(db.deleteOutbox(ids)).rejects.toThrow();
    db.putDocState = realPut;
    await db.deleteOutbox(ids);
    expect(await db.listOutbox()).toHaveLength(0);
    expect(await v.getDocText(id)).toBe("unsaved");
  });

  it("a failed outbox write resets syncedOnce and reports the error", async () => {
    const db = await freshDb();
    await db.setMeta({ syncedOnce: true });
    const v = await openVault(db);
    const errors: string[] = [];
    const local: string[] = [];
    v.onError((kind) => errors.push(kind));
    v.onLocalUpdate((docId) => local.push(docId));
    db.addOutbox = async () => {
      throw new Error("disk full");
    };
    await v.createDoc({ title: "x" });
    await v.outboxIdle();
    expect(errors).toEqual(["outbox"]);
    expect(local).toEqual([]);
    expect((await db.getMeta()).syncedOnce).toBe(false);
  });

  it("purgeDoc removes catalog entry, state and outbox records", async () => {
    const name = `purge-${Math.random()}`;
    const db = await freshDb(name);
    const v = await openVault(db);
    const keep = await v.createDoc({ title: "keep" });
    const gone = await v.createDoc({ title: "gone" });
    appendParagraph(await v.openDoc(gone), "bye");
    await v.flush();
    await v.purgeDoc(gone);
    expect(v.getMeta(gone)).toBeUndefined();
    expect(v.allDocIds()).not.toContain(gone);
    expect(await db.getDocState(gone)).toBeUndefined();
    expect((await db.listOutbox()).some((r) => r.docId === gone)).toBe(false);
    await v.close();
    const { vault: v2 } = await reopen(name);
    expect(v2.listDocs().map((d) => d.id)).toEqual([keep]);
  });

  it("purgeDoc records the purge in meta (pendingPurges + purgedDocs) and fires onDocPurged", async () => {
    const db = await freshDb();
    const v = await openVault(db);
    const id = await v.createDoc({ title: "gone" });
    const ydoc = await v.openDoc(id);
    appendParagraph(ydoc, "content");
    const seen: [string, boolean][] = [];
    v.onDocPurged((docId, local) => seen.push([docId, local]));
    await v.purgeDoc(id);
    expect(seen).toEqual([[id, true]]);
    expect(v.isPurged(id)).toBe(true);
    const meta = await db.getMeta();
    expect(meta.pendingPurges).toEqual([id]);
    expect(meta.purgedDocs).toEqual([id]);
    // A detached copy is handed out for a purged id; nothing is persisted or queued for sync.
    const local: string[] = [];
    v.onLocalUpdate((docId) => local.push(docId));
    appendParagraph(await v.openDoc(id), "late");
    await v.flush();
    expect(local).toEqual([]);
    expect(await db.getDocState(id)).toBeUndefined();
  });

  it("another device's catalog key deletion purges the doc's local state there (state, outbox, memory)", async () => {
    const a = await openVault(await freshDb());
    const dbB = await freshDb();
    const b = await openVault(dbB);
    const pipe = (from: Vault, to: Vault) => from.onLocalUpdate((docId, u) => void to.applyRemoteUpdate(docId, u));
    pipe(a, b);
    const keep = await a.createDoc({ title: "keep" });
    const gone = await a.createDoc({ title: "gone" });
    appendParagraph(await a.openDoc(gone), "shared text");
    await a.flush();
    await b.flush();
    const yb = await b.openDoc(gone);
    expect(await b.getDocText(gone)).toBe("shared text");
    appendParagraph(yb, "B's unsynced edit");
    await b.outboxIdle();
    expect((await dbB.listOutbox()).some((r) => r.docId === gone)).toBe(true);
    const seen: [string, boolean][] = [];
    b.onDocPurged((docId, local) => seen.push([docId, local]));

    await a.purgeDoc(gone);
    await a.flush();
    await b.flush();
    await b.purgeSettled(gone);
    expect(seen).toEqual([[gone, false]]);
    expect(b.getMeta(gone)).toBeUndefined();
    expect(b.getMeta(keep)?.title).toBe("keep");
    expect(await dbB.getDocState(gone)).toBeUndefined();
    expect((await dbB.listOutbox()).some((r) => r.docId === gone)).toBe(false);
    const metaB = await dbB.getMeta();
    expect(metaB.purgedDocs).toEqual([gone]);
    expect(metaB.pendingPurges).toBeUndefined(); // only the purging device cleans the relay
    // Late (stale) updates for the purged doc are ignored.
    await b.applyRemoteUpdate(gone, await a.encodeDocState(keep));
    expect(await dbB.getDocState(gone)).toBeUndefined();
  });

  it("content arriving before its catalog entry is NOT deleted", async () => {
    const a = await openVault(await freshDb());
    const dbB = await freshDb();
    const b = await openVault(dbB);
    const id = await a.createDoc({ title: "Early" });
    appendParagraph(await a.openDoc(id), "content first");
    await a.flush();
    // Content first: B has no catalog entry for it yet.
    await b.applyRemoteUpdate(id, await a.encodeDocState(id));
    expect(b.getMeta(id)).toBeUndefined();
    let purges = 0;
    b.onDocPurged(() => purges++);
    // Unrelated catalog traffic (other docs created) must not purge it.
    const other = await a.createDoc({ title: "Other" });
    await b.applyRemoteUpdate(CATALOG_ID, await a.encodeDocState(CATALOG_ID));
    expect(b.getMeta(other)?.title).toBe("Other");
    expect(purges).toBe(0);
    expect(await dbB.getDocState(id)).toBeDefined();
    expect(b.getMeta(id)?.title).toBe("Early");
    expect(await b.getDocText(id)).toBe("content first");
  });

  it("a catalog snapshot with an already-deleted key doesn't purge content that arrived before it", async () => {
    // B gets a doc's content, then a catalog state in which that doc was created AND purged (never seen by B as a
    // key): no "delete" event fires, the content stays (an invisible orphan; documented limitation).
    const a = await openVault(await freshDb());
    const dbB = await freshDb();
    const b = await openVault(dbB);
    const id = await a.createDoc({ title: "Short-lived" });
    appendParagraph(await a.openDoc(id), "x");
    await a.flush();
    await b.applyRemoteUpdate(id, await a.encodeDocState(id));
    await a.purgeDoc(id);
    await b.applyRemoteUpdate(CATALOG_ID, await a.encodeDocState(CATALOG_ID));
    expect(b.getMeta(id)).toBeUndefined();
    expect(b.isPurged(id)).toBe(false);
    expect(await dbB.getDocState(id)).toBeDefined();
  });

  it("startup sweep removes stored state left behind by an interrupted purge", async () => {
    const name = `sweep-${Math.random()}`;
    const db = await freshDb(name);
    const v = await openVault(db);
    const id = await v.createDoc({ title: "x" });
    appendParagraph(await v.openDoc(id), "y");
    await v.purgeDoc(id);
    await v.close();
    // Simulate a crash after the meta write but before the state deletion.
    await db.putDocState(id, new Uint8Array([0, 0]));
    const { db: db2 } = await reopen(name);
    expect(await db2.getDocState(id)).toBeUndefined();
  });

  it("createDoc with markdown uses the injected initializer", async () => {
    const db = await freshDb();
    await expect((await openVault(db)).createDoc({ markdown: "# x" })).rejects.toThrow();
    const v = await openVault(await freshDb(), {
      initDocFromMarkdown: (ydoc, md) => appendParagraph(ydoc, md.replace(/^# /, "")),
    });
    const id = await v.createDoc({ title: "Imported", markdown: "# Heading" });
    expect(await v.getDocText(id)).toBe("Heading");
  });

  it("closeDoc persists and drops the doc", async () => {
    const db = await freshDb();
    const v = await openVault(db, { saveDelayMs: 60_000 });
    const id = await v.createDoc();
    const y1 = await v.openDoc(id);
    appendParagraph(y1, "closing");
    v.closeDoc(id);
    const y2 = await v.openDoc(id);
    expect(y2).not.toBe(y1);
    expect(await v.getDocText(id)).toBe("closing");
    expect(await db.getDocState(id)).toBeInstanceOf(Uint8Array);
  });

  it("clearAll wipes everything", async () => {
    const name = `clear-${Math.random()}`;
    const db = await freshDb(name);
    const v = await openVault(db);
    const id = await v.createDoc();
    appendParagraph(await v.openDoc(id), "gone");
    await db.setMeta({ vaultKey: "k", lastSeenSeq: 9 });
    await v.close({ discard: true });
    await db.clearAll();
    expect(await db.getMeta()).toEqual({ lastSeenSeq: 0 });
    expect(await db.listOutbox()).toEqual([]);
    expect(await db.listDocStateIds()).toEqual([]);
    const { vault: v2 } = await reopen(name);
    expect(v2.listDocs({ includeDeleted: true })).toEqual([]);
    expect(await v2.getDocText(id)).toBe("");
  });

  it("local content edits bump catalog updatedAt (throttled)", async () => {
    const v = await openVault(await freshDb(), { metaBumpIntervalMs: 30 });
    const id = await v.createDoc();
    const created = v.getMeta(id)!.updatedAt;
    const ydoc = await v.openDoc(id);
    await new Promise((r) => setTimeout(r, 40));
    appendParagraph(ydoc, "a");
    const first = v.getMeta(id)!.updatedAt;
    expect(first).toBeGreaterThan(created);
    appendParagraph(ydoc, "b"); // within the window: deferred to a trailing bump
    expect(v.getMeta(id)!.updatedAt).toBe(first);
    await new Promise((r) => setTimeout(r, 60));
    expect(v.getMeta(id)!.updatedAt).toBeGreaterThan(first);
  });

  it("REMOTE_ORIGIN is exported as a symbol", () => {
    expect(typeof REMOTE_ORIGIN).toBe("symbol");
  });
});

/* ---------------- nesting (parentId) ---------------- */

describe("Vault doc hierarchy", () => {
  it("parentId defaults to null, persists across reopen, and legacy entries without the key read as root", async () => {
    const name = `tree-persist-${Math.random()}`;
    const v = await openVault(await freshDb(name));
    const root = await v.createDoc({ title: "Root" });
    const child = await v.createDoc({ title: "Child", parentId: root });
    expect(v.getMeta(root)?.parentId).toBeNull();
    expect(v.getMeta(child)?.parentId).toBe(root);
    // A catalog entry written before nesting existed (no parentId key).
    v.catalog.transact(() => {
      const m = new Y.Map<unknown>();
      m.set("id", "legacy");
      m.set("title", "Legacy");
      m.set("createdAt", 1);
      m.set("updatedAt", 1);
      m.set("deletedAt", null);
      v.catalog.getMap("docs").set("legacy", m);
    });
    expect(v.getMeta("legacy")?.parentId).toBeNull();
    await v.flush();
    const { vault: v2 } = await reopen(name);
    expect(v2.getMeta(root)?.parentId).toBeNull();
    expect(v2.getMeta(child)?.parentId).toBe(root);
    expect(v2.getMeta("legacy")).toMatchObject({ title: "Legacy", parentId: null });
  });

  it("createDoc({ parentId }) only nests under an existing, non-trashed parent", async () => {
    const v = await openVault(await freshDb());
    const parent = await v.createDoc({ title: "Parent" });
    const trashed = await v.createDoc({ title: "Trashed" });
    v.deleteDoc(trashed);
    expect(v.getMeta(await v.createDoc({ parentId: parent }))?.parentId).toBe(parent);
    expect(v.getMeta(await v.createDoc({ parentId: trashed }))?.parentId).toBeNull();
    expect(v.getMeta(await v.createDoc({ parentId: "missing" }))?.parentId).toBeNull();
    expect(v.getMeta(await v.createDoc({ parentId: "" }))?.parentId).toBeNull();
    expect(v.getMeta(await v.createDoc({ parentId: null }))?.parentId).toBeNull();
  });

  it("moveDoc nests, un-nests, no-ops, and rejects invalid targets and cycles without touching updatedAt", async () => {
    const v = await openVault(await freshDb());
    const a = await v.createDoc({ title: "A" });
    const b = await v.createDoc({ title: "B" });
    const c = await v.createDoc({ title: "C" });
    const gone = await v.createDoc({ title: "Gone" });
    v.deleteDoc(gone);
    const before = v.getMeta(b)!.updatedAt;

    expect(v.moveDoc(b, a)).toBe(true);
    expect(v.getMeta(b)?.parentId).toBe(a);
    expect(v.getMeta(b)?.updatedAt).toBe(before);
    expect(v.moveDoc(b, a)).toBe(true); // already there
    expect(v.getMeta(b)?.parentId).toBe(a);

    expect(v.moveDoc(c, b)).toBe(true); // A > B > C
    expect(v.moveDoc(a, a)).toBe(false); // self
    expect(v.moveDoc(a, b)).toBe(false); // direct child
    expect(v.moveDoc(a, c)).toBe(false); // grandchild
    expect(v.moveDoc(a, gone)).toBe(false); // trashed target
    expect(v.moveDoc(a, "missing")).toBe(false); // missing target
    expect(v.moveDoc("missing", a)).toBe(false); // missing doc
    expect(v.moveDoc(gone, a)).toBe(false); // trashed doc
    expect(v.getMeta(a)?.parentId).toBeNull();
    expect(v.getMeta(gone)?.parentId).toBeNull();

    expect(v.moveDoc(c, null)).toBe(true);
    expect(v.getMeta(c)?.parentId).toBeNull();
    expect(v.moveDoc(b, "")).toBe(true); // "" = root
    expect(v.getMeta(b)?.parentId).toBeNull();
    expect(v.getMeta(b)?.updatedAt).toBe(before);
  });

  it("isAncestor follows parent links and terminates on a CRDT-injected cycle", async () => {
    const v = await openVault(await freshDb());
    const a = await v.createDoc({ title: "A" });
    const b = await v.createDoc({ title: "B", parentId: a });
    const c = await v.createDoc({ title: "C", parentId: b });
    const other = await v.createDoc({ title: "Other" });
    expect(v.isAncestor(a, c)).toBe(true);
    expect(v.isAncestor(b, c)).toBe(true);
    expect(v.isAncestor(c, a)).toBe(false);
    expect(v.isAncestor(a, a)).toBe(false);
    expect(v.isAncestor(other, c)).toBe(false);
    expect(v.isAncestor(a, "missing")).toBe(false);

    // Concurrent moves can produce A > B > C > A; updateMeta bypasses moveDoc's guard.
    v.updateMeta(a, { parentId: c });
    expect(v.isAncestor(a, c)).toBe(true);
    expect(v.isAncestor(c, a)).toBe(true);
    expect(v.isAncestor(other, a)).toBe(false);
    expect(v.isAncestor(a, a)).toBe(false);
    expect(v.moveDoc(a, b)).toBe(false);
  });

  it("purgeDoc reparents direct children to the nearest live ancestor (or root)", async () => {
    const v = await openVault(await freshDb());
    const top = await v.createDoc({ title: "Top" });
    const mid = await v.createDoc({ title: "Mid", parentId: top });
    const leaf1 = await v.createDoc({ title: "Leaf1", parentId: mid });
    const leaf2 = await v.createDoc({ title: "Leaf2", parentId: mid });
    const deep = await v.createDoc({ title: "Deep", parentId: leaf1 });

    await v.purgeDoc(mid);
    expect(v.getMeta(leaf1)?.parentId).toBe(top);
    expect(v.getMeta(leaf2)?.parentId).toBe(top);
    expect(v.getMeta(deep)?.parentId).toBe(leaf1); // grandchildren keep their parent

    // Trashed ancestors are skipped: purging Leaf1 under trashed Top sends Deep to the root.
    v.deleteDoc(top);
    await v.purgeDoc(leaf1);
    expect(v.getMeta(deep)?.parentId).toBeNull();
    expect(v.getMeta(leaf2)?.parentId).toBe(top); // trashing never rewrites links

    // Trashed children of a purged doc are reparented too (so a restore doesn't point at a purged id).
    const p = await v.createDoc({ title: "P" });
    const q = await v.createDoc({ title: "Q", parentId: p });
    v.deleteDoc(q);
    await v.purgeDoc(p);
    expect(v.getMeta(q)?.parentId).toBeNull();
  });

  it("purgeDoc doesn't loop on a CRDT-injected cycle", async () => {
    const v = await openVault(await freshDb());
    const a = await v.createDoc({ title: "A" });
    const b = await v.createDoc({ title: "B", parentId: a });
    const c = await v.createDoc({ title: "C", parentId: b });
    v.updateMeta(a, { parentId: c });
    v.deleteDoc(a);
    v.deleteDoc(c);
    await v.purgeDoc(b); // ancestors: A (trashed) > C (trashed) > B (itself): no live ancestor
    expect(v.getMeta(c)?.parentId).toBeNull();
    expect(v.getMeta(a)?.parentId).toBe(c);
  });

  it("parentId moves sync between vaults through Yjs updates (incl. concurrent moves forming a cycle)", async () => {
    const a = await openVault(await freshDb());
    const b = await openVault(await freshDb());
    const pipe = (from: Vault, to: Vault) => from.onLocalUpdate((docId, u) => void to.applyRemoteUpdate(docId, u));
    const unpipes = [pipe(a, b), pipe(b, a)];
    const settle = async () => {
      for (let i = 0; i < 2; i++) await Promise.all([a.flush(), b.flush()]);
    };

    const p = await a.createDoc({ title: "P" });
    const x = await a.createDoc({ title: "X" });
    await settle();
    expect(b.moveDoc(x, p)).toBe(true);
    await settle();
    expect(a.getMeta(x)?.parentId).toBe(p);
    expect(a.moveDoc(x, null)).toBe(true);
    await settle();
    expect(b.getMeta(x)?.parentId).toBeNull();

    // Offline: A moves X under P while B moves P under X. Each is valid locally.
    unpipes.forEach((u) => u());
    expect(a.moveDoc(x, p)).toBe(true);
    expect(b.moveDoc(p, x)).toBe(true);
    Y.applyUpdate(b.catalog, Y.encodeStateAsUpdate(a.catalog), REMOTE_ORIGIN);
    Y.applyUpdate(a.catalog, Y.encodeStateAsUpdate(b.catalog), REMOTE_ORIGIN);
    for (const v of [a, b]) {
      expect(v.getMeta(x)?.parentId).toBe(p);
      expect(v.getMeta(p)?.parentId).toBe(x);
      expect(v.isAncestor(x, p)).toBe(true);
      expect(v.isAncestor(p, x)).toBe(true);
    }
    // Untangling the cycle is still possible.
    expect(a.moveDoc(p, null)).toBe(true);
    Y.applyUpdate(b.catalog, Y.encodeStateAsUpdate(a.catalog), REMOTE_ORIGIN);
    expect(b.getMeta(p)?.parentId).toBeNull();
    expect(b.getMeta(x)?.parentId).toBe(p);
  });
});

/* ---------------- multiple tabs: one leader writes, followers relay ---------------- */

describe("Vault leader/follower tabs", () => {
  const channels: BroadcastChannel[] = [];
  afterEach(() => {
    for (const c of channels.splice(0)) c.close();
  });

  /** A tab's link on a real (Node) BroadcastChannel; `log` records what this tab posted. */
  function link(name: string, log: VaultWire[] = []): TabLink {
    const ch = new BroadcastChannel(name);
    channels.push(ch);
    return {
      post: (m) => {
        log.push(m);
        ch.postMessage(m);
      },
      subscribe(cb) {
        const h = (e: Event) => cb((e as MessageEvent<VaultWire>).data);
        ch.addEventListener("message", h);
        return () => ch.removeEventListener("message", h);
      },
    };
  }

  /** Two "tabs" on one database: a leader and a follower (each with its own connection, as in a browser). */
  async function tabs(opts: VaultOptions = {}) {
    const dbName = `tabs-${Math.random()}`;
    const chName = `ch-${Math.random()}`;
    const leaderDb = await freshDb(dbName);
    const leader = await openVault(leaderDb, { ...opts, role: "leader", tabs: link(chName) });
    const followerDb = await freshDb(dbName);
    const writes: string[] = [];
    for (const m of ["putDocState", "addOutbox", "deleteOutbox", "setMeta", "clearAll", "deleteDocState"] as const) {
      const orig = (followerDb[m] as (...a: unknown[]) => Promise<unknown>).bind(followerDb);
      (followerDb as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => {
        writes.push(m);
        return orig(...a);
      };
    }
    const sent: VaultWire[] = [];
    const follower = await openVault(followerDb, { ...opts, role: "follower", tabs: link(chName, sent), tabTimeoutMs: 300 });
    return { dbName, chName, leaderDb, leader, followerDb, follower, writes, sent };
  }

  const until = async (cond: () => boolean | Promise<boolean>, what: string) => {
    const end = Date.now() + 3000;
    while (!(await cond())) {
      if (Date.now() > end) throw new Error(`timeout: ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  it("a follower's edits reach the leader, which persists them; the follower never writes to IndexedDB", async () => {
    const t = await tabs();
    const id = await t.follower.createDoc({ title: "From follower" });
    appendParagraph(await t.follower.openDoc(id), "typed in tab 2");
    await until(() => t.leader.getMeta(id)?.title === "From follower", "catalog relayed");
    await until(async () => (await t.leader.getDocText(id)) === "typed in tab 2", "content relayed");
    await t.leader.flush();
    expect((await t.leaderDb.listOutbox()).some((r) => r.docId === id)).toBe(true); // → sync
    expect(t.writes).toEqual([]);
    // A fresh tab (reload) reads it back from storage.
    const { vault: again } = await reopen(t.dbName);
    expect(await again.getDocText(id)).toBe("typed in tab 2");
  });

  it("leader edits (incl. unsaved ones) show up in an open follower doc and when the follower opens a doc", async () => {
    const t = await tabs({ saveDelayMs: 60_000 });
    const id = await t.leader.createDoc({ title: "Shared" });
    const ld = await t.leader.openDoc(id);
    appendParagraph(ld, "one");
    await until(() => !!t.follower.getMeta(id), "catalog on follower");
    // Not saved to the docs store yet (long save delay): the follower gets it from the leader on open.
    const fd = await t.follower.openDoc(id);
    expect(fragmentTextOf(fd)).toBe("one");
    appendParagraph(ld, "two");
    await until(() => fragmentTextOf(fd) === "one\ntwo", "live relay to follower");
    appendParagraph(fd, "three");
    await until(() => fragmentTextOf(ld) === "one\ntwo\nthree", "live relay to leader");
    expect(t.writes).toEqual([]);
  });

  it("promotion: when the leader dies, the follower takes over and persists what only it had", async () => {
    const t = await tabs({ saveDelayMs: 60_000 });
    const id = await t.follower.createDoc({ title: "Survivor" });
    const fd = await t.follower.openDoc(id);
    appendParagraph(fd, "before");
    await until(async () => (await t.leader.getDocText(id)) === "before", "relayed");
    // Leader crashes without saving anything; the follower keeps editing meanwhile.
    await t.leader.close({ discard: true });
    appendParagraph(fd, "while leaderless");
    await t.follower.promote();
    expect(t.follower.role).toBe("leader");
    appendParagraph(fd, "as leader");
    await t.follower.flush();
    const { vault: again } = await reopen(t.dbName);
    expect(again.getMeta(id)?.title).toBe("Survivor");
    expect(await again.getDocText(id)).toBe("before\nwhile leaderless\nas leader");
    expect((await t.followerDb.listOutbox()).some((r) => r.docId === id)).toBe(true);
  });

  it("purges across tabs: a follower's purge is persisted by the leader; followers only drop the doc in memory", async () => {
    const t = await tabs();
    const a = await t.leader.createDoc({ title: "A" });
    const b = await t.leader.createDoc({ title: "B" });
    appendParagraph(await t.leader.openDoc(a), "aaa");
    appendParagraph(await t.leader.openDoc(b), "bbb");
    await t.leader.flush();
    await until(() => !!t.follower.getMeta(a) && !!t.follower.getMeta(b), "catalog on follower");
    const fa = await t.follower.openDoc(a);
    const followerSeen: [string, boolean][] = [];
    t.follower.onDocPurged((id, local) => followerSeen.push([id, local]));
    const leaderSeen: [string, boolean][] = [];
    t.leader.onDocPurged((id, local) => leaderSeen.push([id, local]));

    // Leader purges A: the follower drops its open copy without writing anything.
    await t.leader.purgeDoc(a);
    await until(() => followerSeen.length === 1, "follower saw the purge");
    expect(followerSeen).toEqual([[a, true]]);
    expect(t.follower.getMeta(a)).toBeUndefined();
    appendParagraph(fa, "edit on a destroyed doc goes nowhere");
    // Follower purges B: the leader cleans up storage and queues the relay purge.
    await t.follower.purgeDoc(b);
    await until(() => leaderSeen.some(([id]) => id === b), "leader saw the follower's purge");
    await t.leader.purgeSettled(b);
    expect(leaderSeen).toEqual([[a, true], [b, true]]);
    expect(await t.leaderDb.getDocState(a)).toBeUndefined();
    expect(await t.leaderDb.getDocState(b)).toBeUndefined();
    expect((await t.leaderDb.getMeta()).pendingPurges?.sort()).toEqual([a, b].sort());
    await t.leader.flush();
    expect((await t.leaderDb.listOutbox()).some((r) => r.docId === a || r.docId === b)).toBe(false);
    expect(t.writes).toEqual([]);
  });

  it("followers re-send their open docs to a newly promoted leader", async () => {
    const t = await tabs({ saveDelayMs: 60_000 });
    const id = await t.leader.createDoc({ title: "Doc" });
    const fd = await t.follower.openDoc(id);
    await t.leader.close({ discard: true }); // leader gone before it ever saved the catalog/doc
    appendParagraph(fd, "only in tab 2"); // posted to nobody
    // A third tab becomes the leader.
    const thirdDb = await freshDb(t.dbName);
    const third = await openVault(thirdDb, { role: "follower", tabs: link(t.chName), tabTimeoutMs: 100, saveDelayMs: 60_000 });
    await third.promote();
    await until(() => !!third.getMeta(id), "catalog re-sent");
    await until(async () => (await third.getDocText(id)) === "only in tab 2", "doc re-sent");
  });

  it("readBootSnapshot hydrates catalog and prefetched active doc without extra IDB reads", async () => {
    const name = `foxpad-boot-snap-${Math.random().toString(36).slice(2)}`;
    const db1 = await freshDb(name);
    const v1 = await openVault(db1);
    const id = await v1.createDoc({ title: "Cached Note" });
    appendParagraph(await v1.openDoc(id), "fast launch");
    await v1.flush();
    await db1.setMeta({ activeDocId: id, theme: "dark" });
    await v1.close();
    db1.close();

    const db2 = await freshDb(name);
    const snap = await db2.readBootSnapshot(id);
    expect(snap.meta.activeDocId).toBe(id);
    expect(snap.meta.theme).toBe("dark");
    expect(snap.catalogState).toBeInstanceOf(Uint8Array);
    expect(snap.activeState).toBeInstanceOf(Uint8Array);

    let extraReads = 0;
    const origGetDoc = db2.getDocState.bind(db2);
    db2.getDocState = async (docId) => {
      extraReads++;
      return origGetDoc(docId);
    };
    const v2 = await openVault(db2, {
      initialMeta: snap.meta,
      initialCatalog: { state: snap.catalogState, outbox: snap.catalogOutbox },
      prefetchedDoc: { docId: id, state: snap.activeState, outbox: snap.activeOutbox ?? [] },
      deferSweep: true,
    });
    const ydoc = await v2.openDoc(id);
    expect(v2.getMeta(id)?.title).toBe("Cached Note");
    expect(fragmentTextOf(ydoc)).toBe("fast launch");
    expect(extraReads).toBe(0);
  });

  it("setLocalOnly prunes outbox rows for a doc once its compacted state is saved", async () => {
    const db = await freshDb();
    const v = await openVault(db, { saveDelayMs: 10 });
    v.setLocalOnly(true);
    const id = await v.createDoc({ title: "Local" });
    appendParagraph(await v.openDoc(id), "hello");
    await v.flush();
    await until(async () => (await db.listOutboxForDoc(id)).length === 0, "local-only outbox pruned");
    expect(await db.getDocState(id)).toBeInstanceOf(Uint8Array);

    // Turning localOnly off keeps outbox records for sync.
    v.setLocalOnly(false);
    appendParagraph(await v.openDoc(id), "synced later");
    await v.flush();
    expect((await db.listOutboxForDoc(id)).length).toBeGreaterThan(0);
  });
});

function fragmentTextOf(ydoc: Y.Doc): string {
  return ydoc
    .getXmlFragment("prosemirror")
    .toArray()
    .map((n) => (n instanceof Y.XmlElement ? n.toArray().map((t) => (t instanceof Y.XmlText ? t.toString() : "")).join("") : ""))
    .join("\n");
}

