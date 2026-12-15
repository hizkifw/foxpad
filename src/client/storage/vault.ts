/**
 * Local-first vault: a catalog Y.Doc (doc metadata) plus lazily loaded per-document Y.Docs, persisted to IndexedDB.
 *
 * Persistence model
 * - Every local (non-REMOTE_ORIGIN) update is appended to the IDB `outbox` immediately (serialized queue). The outbox
 *   doubles as a crash-safety log: on load, doc state = `docs.state` merged with every outbox update for that doc.
 * - The compacted full state (Y.encodeStateAsUpdate) is written to `docs` debounced (~500ms), and on
 *   flush()/closeDoc()/pagehide.
 * - Remote updates are not added to the outbox; applyRemoteUpdate() resolves only once the new state is durably
 *   stored, so the sync client may persist lastSeenSeq right after awaiting it.
 * - Before the outbox is pruned (FoxpadDB.deleteOutbox / clearOutbox), pending doc states are flushed, so an outbox
 *   record is never removed before the state containing it is on disk. If any state write fails, the flush throws and
 *   the outbox deletion is aborted.
 * - Multiple tabs (see main.ts): exactly one tab is the "leader" (role "leader") and is the only one writing to
 *   IndexedDB. "follower" Vaults never write: they read stored state at load, send their local updates to the leader
 *   over a tab link (BroadcastChannel), ask the leader for a doc's current state when opening it, and apply what the
 *   leader broadcasts (every update the leader applies: its own edits, followers' edits, relay updates) with
 *   TAB_ORIGIN. A follower can be promoted when the leader goes away. "solo" (default) = single tab, no link.
 * - Storage failures are reported through onError() (the shell shows a toast). A failed outbox write also resets
 *   meta.syncedOnce so the next connection re-uploads full doc states (the lost record is contained in them).
 *
 * Purging ("Delete forever", "Empty trash", the untouched Welcome doc before a merge)
 * - purgeDoc(id) only deletes the doc's key from the catalog Y.Map. Everything else follows from observing that key
 *   deletion (Y.Map event action "delete"), whichever way it arrived: a local purge, another tab (TAB_ORIGIN) or
 *   another device (REMOTE_ORIGIN). A doc id merely missing from the catalog is never treated as purged: content can
 *   legitimately arrive before its catalog entry during sync.
 * - On a key deletion every tab drops the doc from memory and notifies onDocPurged() listeners (the shell closes the
 *   editor). The leader/solo tab then records the id in meta.purgedDocs (capped) and, for purges made on this device,
 *   in meta.pendingPurges (the sync client asks the relay to delete the doc's rows), and deletes the doc's stored
 *   state and outbox records. Followers never write; a follower's purge reaches the leader as a catalog update.
 * - Updates for a purged id are ignored afterwards (applyRemoteUpdate, follower edits), and leftover stored state of
 *   ids in meta.purgedDocs is swept at startup (crash between the catalog write and the state deletion).
 */
import * as Y from "yjs";
import { PURGED_DOCS_CAP, type FoxpadDB, type MetaRecord, type OutboxRecord } from "./idb";

export const CATALOG_ID = "catalog";
export const REMOTE_ORIGIN: unique symbol = Symbol("foxpad:remote");
/** Origin of updates received from another tab (a follower doesn't echo them; the leader persists them as local). */
export const TAB_ORIGIN: unique symbol = Symbol("foxpad:tab");

export type VaultRole = "solo" | "leader" | "follower";

/** Messages exchanged between the Vaults of different tabs. */
export type VaultWire =
  /** follower → leader: a local edit · leader → all: every update the leader applied */
  | { t: "upd"; docId: string; update: Uint8Array }
  /** follower → leader: send me the full state of docId */
  | { t: "need"; docId: string; reqId: string }
  | { t: "state"; docId: string; update: Uint8Array; reqId: string }
  /** a new leader took over: followers re-send the state of their open docs */
  | { t: "leader" };

export interface TabLink {
  post(msg: VaultWire): void;
  /** Receive messages posted by other tabs; returns an unsubscribe function. */
  subscribe(cb: (msg: VaultWire) => void): () => void;
}
export const FRAGMENT = "prosemirror";

export interface DocMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  /** Parent document id, or null for root-level documents. */
  parentId: string | null;
  publishedSlug?: string;
  publishKind?: "public" | "private";
  manageToken?: string;
  shareKey?: string;
}

export interface VaultOptions {
  /** Fills a fresh doc from markdown (e.g. markdownIntoYDoc from io/markdown-io). Required for createDoc({markdown}). */
  initDocFromMarkdown?: (ydoc: Y.Doc, markdown: string) => void | Promise<void>;
  /** Debounce for compacted state writes (default 500ms). */
  saveDelayMs?: number;
  /** Minimum interval between catalog updatedAt bumps per doc (default 5000ms). */
  metaBumpIntervalMs?: number;
  /** Multi-tab role (default "solo"). "leader"/"follower" need `tabs`. */
  role?: VaultRole;
  tabs?: TabLink;
  /** Follower: how long to wait for the leader's answer to a state request (default 1000ms). */
  tabTimeoutMs?: number;
  /** Optional pre-read boot data (avoids redundant IDB transactions on startup). */
  initialMeta?: MetaRecord;
  initialCatalog?: { state?: Uint8Array; outbox: OutboxRecord[] };
  prefetchedDoc?: { docId: string; state?: Uint8Array; outbox: OutboxRecord[] };
  /** Skip running sweepPurged() during Vault.open(); caller should invoke vault.sweepPurged() after first paint. */
  deferSweep?: boolean;
}

interface LoadedDoc {
  ydoc: Y.Doc;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  handler: (update: Uint8Array, origin: unknown) => void;
}

export type VaultErrorKind = "outbox" | "save";
/**
 * `local`: purged on this device (by this or another tab), as opposed to observed from another device. A follower
 * can't tell the two apart (the leader relays both) and reports true; that only matters if it is promoted, where an
 * extra (idempotent) relay purge is harmless.
 */
export type DocPurgedListener = (docId: string, local: boolean) => void;
export type VaultErrorListener = (kind: VaultErrorKind, error: unknown) => void;

const DEFAULT_TITLE = "Untitled";
const OPTIONAL_KEYS = ["publishedSlug", "publishKind", "manageToken", "shareKey"] as const;

export class Vault {
  readonly catalog: Y.Doc;
  private readonly docsMap: Y.Map<Y.Map<unknown>>;
  private readonly loaded = new Map<string, LoadedDoc>();
  private readonly loading = new Map<string, Promise<Y.Doc>>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private outboxQueue: Promise<void> = Promise.resolve();
  private readonly localListeners = new Set<(docId: string, update: Uint8Array) => void>();
  private readonly catalogListeners = new Set<() => void>();
  private readonly errorListeners = new Set<VaultErrorListener>();
  private readonly purgeListeners = new Set<DocPurgedListener>();
  /** Purged doc ids (meta.purgedDocs + every purge observed since open). */
  private readonly purged = new Set<string>();
  /** Purges made in this tab while it was a follower (persisted if it is promoted). */
  private readonly followerPurges = new Set<string>();
  /** Leader/solo: completion of the local cleanup of each purge. */
  private readonly purgeDone = new Map<string, Promise<void>>();
  /** Final states of closed docs whose save hasn't succeeded yet (retried by flush). */
  private readonly orphanStates = new Map<string, Uint8Array>();
  private readonly lastMetaBump = new Map<string, number>();
  private readonly metaBumpTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly saveDelay: number;
  private readonly bumpInterval: number;
  private closed = false;
  private _role: VaultRole;
  /** Tab updates that arrived while a doc was loading (applied once it is registered). */
  private readonly tabBuffer = new Map<string, Uint8Array[]>();
  private readonly stateWaiters = new Map<string, () => void>();
  /** One-shot pre-read doc data from readBootSnapshot(), consumed on first loadInto(). */
  private readonly prefetched = new Map<string, { state?: Uint8Array; outbox: OutboxRecord[] }>();
  /** Highest outbox id written per doc in this session (used to prune redundant local-only outbox rows after save). */
  private readonly lastOutboxId = new Map<string, number>();
  private localOnly = false;
  private reqCounter = 0;
  private unsubTabs: (() => void) | null = null;
  private readonly onPageHide = () => void this.flush().catch(logError);
  private readonly onVisibility = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") this.onPageHide();
  };

  private constructor(
    readonly db: FoxpadDB,
    private readonly opts: VaultOptions,
  ) {
    this.saveDelay = opts.saveDelayMs ?? 500;
    this.bumpInterval = opts.metaBumpIntervalMs ?? 5000;
    this._role = opts.role ?? "solo";
    this.catalog = new Y.Doc({ guid: CATALOG_ID });
    this.docsMap = this.catalog.getMap("docs");
  }

  static async open(db: FoxpadDB, opts: VaultOptions = {}): Promise<Vault> {
    const v = new Vault(db, opts);
    if (opts.tabs && v._role !== "solo") v.unsubTabs = opts.tabs.subscribe((m) => v.handleTabMessage(m));
    if (opts.initialCatalog) v.prefetched.set(CATALOG_ID, opts.initialCatalog);
    if (opts.prefetchedDoc) {
      v.prefetched.set(opts.prefetchedDoc.docId, {
        state: opts.prefetchedDoc.state,
        outbox: opts.prefetchedDoc.outbox,
      });
    }
    const meta = opts.initialMeta ?? (await db.getMeta());
    for (const id of meta.purgedDocs ?? []) v.purged.add(id);
    await v.loadInto(CATALOG_ID, v.catalog);
    v.docsMap.observe((ev, tr) => {
      for (const [key, change] of ev.changes.keys) {
        if (change.action === "delete") v.onDocKeyDeleted(key, tr.origin !== REMOTE_ORIGIN);
      }
    });
    v.docsMap.observeDeep(() => v.emitCatalogChange());
    if (v._role === "follower") await v.requestState(CATALOG_ID);
    else {
      v.attachPersistence();
      if (!opts.deferSweep) await v.sweepPurged().catch(logError);
    }
    return v;
  }

  /**
   * When true (device has sync off and has never synced), outbox rows already folded into a persisted doc
   * snapshot are pruned right after `putDocState` succeeds so startup doesn't replay stale outbox logs.
   */
  setLocalOnly(on: boolean): void {
    this.localOnly = on;
  }

  get role(): VaultRole {
    return this._role;
  }

  private attachPersistence(): void {
    this.db.setBeforeOutboxDelete(() => this.flushStates());
    if (typeof addEventListener === "function") {
      addEventListener("pagehide", this.onPageHide);
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisibility);
    }
  }

  /* ---------------- multi-tab ---------------- */

  /** Handles a message from another tab (wired automatically through `tabs.subscribe`). */
  handleTabMessage(msg: VaultWire): void {
    if (this.closed || !msg || typeof msg !== "object") return;
    switch (msg.t) {
      case "upd":
        if (this._role === "leader") void this.applyFromFollower(msg.docId, msg.update);
        else if (this._role === "follower") this.applyTabUpdate(msg.docId, msg.update);
        return;
      case "need":
        if (this._role !== "leader") return;
        void this.encodeDocState(msg.docId).then(
          (update) => this.opts.tabs?.post({ t: "state", docId: msg.docId, update, reqId: msg.reqId }),
          logError,
        );
        return;
      case "state":
        if (this._role !== "follower") return;
        this.applyTabUpdate(msg.docId, msg.update);
        this.stateWaiters.get(msg.reqId)?.();
        return;
      case "leader":
        if (this._role !== "follower") return;
        // The new leader may have missed edits sent while there was none: re-send everything open here.
        for (const [id, l] of this.loaded) this.opts.tabs?.post({ t: "upd", docId: id, update: Y.encodeStateAsUpdate(l.ydoc) });
        return;
    }
  }

  /**
   * Follower → leader (this tab got the vault lock). Re-reads stored state for every open doc and writes each open
   * doc's full in-memory state as a local update (outbox + state), which catches anything the previous leader
   * received but never persisted. Then tells followers to re-send their open docs.
   */
  async promote(): Promise<void> {
    if (this._role !== "follower" || this.closed) return;
    this._role = "leader";
    for (const w of this.stateWaiters.values()) w();
    this.attachPersistence();
    // Purges made here while following may never have reached the old leader.
    for (const id of this.followerPurges) void this.persistPurge(id, true);
    this.followerPurges.clear();
    await this.sweepPurged().catch(logError);
    for (const [id, l] of [...this.loaded]) {
      await this.run(id, async () => {
        await this.hydrate(id, l.ydoc);
        this.enqueueOutbox(id, Y.encodeStateAsUpdate(l.ydoc));
        l.dirty = true;
        this.scheduleSave(id);
      });
    }
    this.opts.tabs?.post({ t: "leader" });
  }

  /** Apply an update from another tab to a loaded (or loading) doc; other docs are read fresh when opened. */
  private applyTabUpdate(docId: string, update: Uint8Array): void {
    const l = this.loaded.get(docId);
    if (l) {
      try {
        Y.applyUpdate(l.ydoc, update, TAB_ORIGIN);
      } catch (e) {
        logError(e);
      }
    } else {
      this.tabBuffer.get(docId)?.push(update);
    }
  }

  /** Leader: a follower's local edit. Applied like a local edit (outbox, state, sync) and re-broadcast. */
  private async applyFromFollower(docId: string, update: Uint8Array): Promise<void> {
    if (this.purged.has(docId)) return;
    try {
      const ydoc = await this.openDoc(docId);
      if (this.closed) return;
      Y.applyUpdate(ydoc, update, TAB_ORIGIN);
    } catch (e) {
      logError(e);
    }
  }

  /** Follower: ask the leader for docId's full state; resolves when it was applied or after a timeout. */
  private requestState(docId: string): Promise<void> {
    const tabs = this.opts.tabs;
    if (!tabs || this._role !== "follower") return Promise.resolve();
    const reqId = `${Date.now().toString(36)}-${++this.reqCounter}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.stateWaiters.delete(reqId);
        resolve();
      };
      const timer = setTimeout(done, this.opts.tabTimeoutMs ?? 1000);
      this.stateWaiters.set(reqId, done);
      tabs.post({ t: "need", docId, reqId });
    });
  }

  /* ---------------- catalog ---------------- */

  listDocs(opts: { includeDeleted?: boolean } = {}): DocMeta[] {
    const out: DocMeta[] = [];
    this.docsMap.forEach((m, id) => {
      const meta = readMeta(id, m);
      if (meta && (opts.includeDeleted || meta.deletedAt === null)) out.push(meta);
    });
    return out.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
  }

  getMeta(id: string): DocMeta | undefined {
    return readMeta(id, this.docsMap.get(id));
  }

  /**
   * Creates a doc. `parentId` nests it under an existing, non-trashed doc; a missing or trashed parent falls back to
   * the root (null).
   */
  async createDoc(init: { title?: string; markdown?: string; parentId?: string | null } = {}): Promise<string> {
    this.assertOpen();
    if (init.markdown !== undefined && !this.opts.initDocFromMarkdown) {
      throw new Error("Vault.createDoc({markdown}) requires Vault.open(db, { initDocFromMarkdown })");
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    let parentId: string | null = null;
    if (typeof init.parentId === "string" && init.parentId) {
      const parent = this.getMeta(init.parentId);
      if (parent && parent.deletedAt === null) parentId = init.parentId;
    }
    this.lastMetaBump.set(id, now);
    this.catalog.transact(() => {
      const m = new Y.Map<unknown>();
      m.set("id", id);
      m.set("title", init.title?.trim() || DEFAULT_TITLE);
      m.set("createdAt", now);
      m.set("updatedAt", now);
      m.set("deletedAt", null);
      m.set("parentId", parentId);
      this.docsMap.set(id, m);
    });
    if (init.markdown !== undefined && init.markdown !== "") {
      const ydoc = await this.openDoc(id);
      await this.opts.initDocFromMarkdown!(ydoc, init.markdown);
    }
    return id;
  }

  updateMeta(id: string, patch: Partial<Omit<DocMeta, "id">>): void {
    this.assertOpen();
    const m = this.docsMap.get(id);
    if (!(m instanceof Y.Map)) return;
    this.catalog.transact(() => {
      for (const [k, v] of Object.entries(patch)) {
        if (k === "id") continue;
        if (v === undefined) {
          if (m.has(k)) m.delete(k);
        } else if (m.get(k) !== v) {
          m.set(k, v);
        }
      }
    });
  }

  deleteDoc(id: string): void {
    this.updateMeta(id, { deletedAt: Date.now() });
  }

  restoreDoc(id: string): void {
    this.updateMeta(id, { deletedAt: null, updatedAt: Date.now() });
  }

  /**
   * True if `ancestorId` is a strict ancestor of `docId` through stored `parentId` links (trashed docs included).
   * Guarded against cycles that concurrent moves on different devices can create in the CRDT.
   */
  isAncestor(ancestorId: string, docId: string): boolean {
    const visited = new Set<string>([docId]);
    let cur = this.getMeta(docId)?.parentId ?? null;
    while (cur !== null && !visited.has(cur)) {
      if (cur === ancestorId) return true;
      visited.add(cur);
      cur = this.getMeta(cur)?.parentId ?? null;
    }
    return false;
  }

  /**
   * Moves a live doc under `parentId` (null = root). Returns false (and changes nothing) if the doc or target is
   * missing or trashed, or if the move would make a doc its own ancestor. Doesn't touch updatedAt.
   */
  moveDoc(id: string, parentId: string | null): boolean {
    this.assertOpen();
    const meta = this.getMeta(id);
    if (!meta || meta.deletedAt !== null) return false;
    const nextParent = parentId || null;
    if (nextParent !== null) {
      if (nextParent === id) return false;
      const target = this.getMeta(nextParent);
      if (!target || target.deletedAt !== null) return false;
      if (this.isAncestor(id, nextParent)) return false;
    }
    if (meta.parentId === nextParent) return true;
    this.updateMeta(id, { parentId: nextParent });
    return true;
  }

  allDocIds(): string[] {
    return [CATALOG_ID, ...this.docsMap.keys()];
  }

  onCatalogChange(cb: () => void): () => void {
    this.catalogListeners.add(cb);
    return () => this.catalogListeners.delete(cb);
  }

  /** Storage write failures (outbox append or doc state save). */
  onError(cb: VaultErrorListener): () => void {
    this.errorListeners.add(cb);
    return () => this.errorListeners.delete(cb);
  }

  /**
   * Permanently removes a doc ("Delete forever"): deletes its catalog key, which propagates to other tabs and devices
   * through the catalog CRDT; every tab/device then drops the doc (see header). Leader/solo: resolves once the stored
   * state and outbox records are gone. Follower: resolves right away (the leader does the storage work).
   * Also used to drop the untouched first-run Welcome doc before merging into another vault.
   * Direct children of the purged doc are reparented (in the same transaction) to its nearest live ancestor, or root.
   */
  async purgeDoc(id: string): Promise<void> {
    this.assertOpen();
    if (id === CATALOG_ID) return;
    if (this.docsMap.has(id)) {
      this.catalog.transact(() => {
        const liveParent = this.nearestLiveAncestor(id);
        this.docsMap.forEach((childMap, childId) => {
          if (childId !== id && childMap instanceof Y.Map && childMap.get("parentId") === id) {
            childMap.set("parentId", liveParent);
          }
        });
        this.docsMap.delete(id);
      });
    } else if (!this.purged.has(id)) {
      this.onDocKeyDeleted(id, true); // no catalog entry: still clean up local state
    }
    await this.purgeDone.get(id);
  }

  /** Closest strict ancestor of `id` that isn't trashed (null if none), skipping cycles. */
  private nearestLiveAncestor(id: string): string | null {
    const visited = new Set<string>([id]);
    let cur = this.getMeta(id)?.parentId ?? null;
    while (cur !== null && !visited.has(cur)) {
      visited.add(cur);
      const meta = this.getMeta(cur);
      if (!meta) return null;
      if (meta.deletedAt === null) return cur;
      cur = meta.parentId;
    }
    return null;
  }

  /** True if `id` was purged (by any device, as far as this device knows). */
  isPurged(id: string): boolean {
    return this.purged.has(id);
  }

  /** Resolves when this tab's local cleanup of a purge (meta + storage) has finished. */
  purgeSettled(id: string): Promise<void> {
    return this.purgeDone.get(id) ?? Promise.resolve();
  }

  /** Fires (synchronously, in every tab) when a doc is purged, before its Y.Doc is destroyed. */
  onDocPurged(cb: DocPurgedListener): () => void {
    this.purgeListeners.add(cb);
    return () => this.purgeListeners.delete(cb);
  }

  /** A catalog key was deleted (or purgeDoc was called for an id without one). */
  private onDocKeyDeleted(id: string, local: boolean): void {
    if (id === CATALOG_ID || this.closed) return;
    this.purged.add(id);
    const l = this.detachLoaded(id);
    this.orphanStates.delete(id);
    this.tabBuffer.delete(id);
    const t = this.metaBumpTimers.get(id);
    if (t) clearTimeout(t);
    this.metaBumpTimers.delete(id);
    this.lastMetaBump.delete(id);
    for (const cb of [...this.purgeListeners]) {
      try {
        cb(id, local);
      } catch (e) {
        logError(e);
      }
    }
    l?.ydoc.destroy();
    if (this._role === "follower") {
      if (local) this.followerPurges.add(id);
      return;
    }
    void this.persistPurge(id, local);
  }

  /** Unregisters a loaded doc without saving it (the Y.Doc itself stays usable until destroyed). */
  private detachLoaded(id: string): LoadedDoc | undefined {
    const l = this.loaded.get(id);
    if (!l) return undefined;
    this.loaded.delete(id);
    if (l.timer) clearTimeout(l.timer);
    l.ydoc.off("update", l.handler);
    return l;
  }

  /** Leader/solo: record the purge in meta, then delete the doc's stored state and outbox records. */
  private persistPurge(id: string, local: boolean): Promise<void> {
    const done = this.run(id, async () => {
      await this.db.updateMeta((cur) => ({
        purgedDocs: [...(cur.purgedDocs ?? []).filter((x) => x !== id), id].slice(-PURGED_DOCS_CAP),
        ...(local ? { pendingPurges: [...new Set([...(cur.pendingPurges ?? []), id])] } : {}),
      }));
      // An outbox write for this doc may still be queued.
      await this.outboxQueue;
      await this.db.deleteDocState(id);
      await this.db.deleteOutboxForDoc(id);
    }).catch((e) => this.reportError("save", e));
    this.purgeDone.set(id, done);
    void done.then(() => {
      if (this.purgeDone.get(id) === done) this.purgeDone.delete(id);
    });
    return done;
  }

  /** Leader/solo: delete stored state left behind by an interrupted purge. */
  async sweepPurged(): Promise<void> {
    if (this.closed || this._role === "follower" || this.purged.size === 0) return;
    for (const id of await this.db.listDocStateIds()) {
      if (id === CATALOG_ID || !this.purged.has(id) || this.docsMap.has(id) || this.loaded.has(id)) continue;
      await this.run(id, async () => {
        await this.db.deleteDocState(id);
        await this.db.deleteOutboxForDoc(id);
      });
    }
  }

  onLocalUpdate(cb: (docId: string, update: Uint8Array) => void): () => void {
    this.localListeners.add(cb);
    return () => this.localListeners.delete(cb);
  }

  /* ---------------- documents ---------------- */

  openDoc(id: string): Promise<Y.Doc> {
    this.assertOpen();
    if (id === CATALOG_ID) return Promise.resolve(this.catalog);
    const l = this.loaded.get(id);
    if (l) return Promise.resolve(l.ydoc);
    const pending = this.loading.get(id);
    if (pending) return pending;
    const p = this.run(id, async () => {
      const existing = this.loaded.get(id);
      if (existing) return existing.ydoc;
      const ydoc = new Y.Doc({ guid: id });
      // A purged doc is never registered (it would be persisted and synced again): hand out a detached copy.
      if (this.purged.has(id)) return ydoc;
      await this.loadInto(id, ydoc);
      await this.requestState(id);
      if (this.purged.has(id)) this.detachLoaded(id); // purged while loading
      return ydoc;
    }).finally(() => this.loading.delete(id));
    this.loading.set(id, p);
    return p;
  }

  closeDoc(id: string): void {
    if (id === CATALOG_ID) return;
    const l = this.loaded.get(id);
    if (!l) return;
    this.loaded.delete(id);
    if (l.timer) clearTimeout(l.timer);
    l.ydoc.off("update", l.handler);
    if (l.dirty) {
      const state = Y.encodeStateAsUpdate(l.ydoc);
      const prev = this.orphanStates.get(id);
      this.orphanStates.set(id, prev ? Y.mergeUpdates([prev, state]) : state);
      void this.run(id, () => this.saveOrphan(id)).catch((e) => this.reportError("save", e));
    }
    l.ydoc.destroy();
  }

  /**
   * Writes a closed doc's final state, merged with whatever is stored at write time (a remote update queued before
   * this save may already have been merged into the stored state via the unloaded path). Must run in the doc's chain.
   */
  private async saveOrphan(id: string): Promise<void> {
    const state = this.orphanStates.get(id);
    if (!state) return;
    const stored = await this.db.getDocState(id);
    await this.db.putDocState(id, stored ? Y.mergeUpdates([stored, state]) : state);
    if (this.orphanStates.get(id) === state) this.orphanStates.delete(id);
  }

  async applyRemoteUpdate(docId: string, update: Uint8Array): Promise<void> {
    this.assertOpen();
    if (this.purged.has(docId)) return; // stale rows of a purged doc: never resurrect its local state
    this.prefetched.delete(docId);
    await this.run(docId, async () => {
      if (this.purged.has(docId)) return;
      const l = this.loaded.get(docId);
      if (l) {
        Y.applyUpdate(l.ydoc, update, REMOTE_ORIGIN);
        await this.persistLoaded(docId);
        return;
      }
      // Unloaded: merge into stored state without instantiating the doc. Pending outbox updates for this doc stay
      // in the outbox and are merged on the next load.
      const stored = await this.db.getDocState(docId);
      const next = stored ? Y.mergeUpdates([stored, update]) : update;
      await this.db.putDocState(docId, next);
      if (this._role === "leader") this.opts.tabs?.post({ t: "upd", docId, update });
    });
  }

  async encodeDocState(docId: string): Promise<Uint8Array> {
    const l = this.loaded.get(docId);
    if (l) return Y.encodeStateAsUpdate(l.ydoc);
    return this.run(docId, async () => {
      const loadedNow = this.loaded.get(docId);
      if (loadedNow) return Y.encodeStateAsUpdate(loadedNow.ydoc);
      const tmp = await this.readStoredDoc(docId);
      const out = Y.encodeStateAsUpdate(tmp);
      tmp.destroy();
      return out;
    });
  }

  async getDocText(id: string): Promise<string> {
    const l = this.loaded.get(id);
    if (l) return fragmentText(l.ydoc.getXmlFragment(FRAGMENT));
    return this.run(id, async () => {
      const loadedNow = this.loaded.get(id);
      if (loadedNow) return fragmentText(loadedNow.ydoc.getXmlFragment(FRAGMENT));
      const tmp = await this.readStoredDoc(id);
      const text = fragmentText(tmp.getXmlFragment(FRAGMENT));
      tmp.destroy();
      return text;
    });
  }

  /** Persists every pending doc state and waits for queued outbox writes. */
  async flush(): Promise<void> {
    await this.outboxQueue;
    await this.flushStates();
  }

  /** Waits until every outbox write enqueued so far has completed (and its onLocalUpdate listeners have run). */
  outboxIdle(): Promise<void> {
    return this.outboxQueue;
  }

  /**
   * Detach from IndexedDB and drop all in-memory docs. With `discard: true` pending state is not saved
   * (use before FoxpadDB.clearAll() for "Replace local vault"). The Vault is unusable afterwards.
   */
  async close(opts: { discard?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    if (!opts.discard) await this.flush().catch(logError);
    this.closed = true;
    this.unsubTabs?.();
    this.unsubTabs = null;
    for (const w of [...this.stateWaiters.values()]) w();
    for (const t of this.metaBumpTimers.values()) clearTimeout(t);
    this.metaBumpTimers.clear();
    for (const [, l] of this.loaded) {
      if (l.timer) clearTimeout(l.timer);
      l.ydoc.off("update", l.handler);
      if (l.ydoc !== this.catalog) l.ydoc.destroy();
    }
    this.loaded.clear();
    this.localListeners.clear();
    this.catalogListeners.clear();
    this.errorListeners.clear();
    this.purgeListeners.clear();
    await Promise.allSettled([this.outboxQueue, ...this.chains.values()]);
    this.db.setBeforeOutboxDelete(null);
    if (typeof removeEventListener === "function") {
      removeEventListener("pagehide", this.onPageHide);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onVisibility);
    }
    this.catalog.destroy();
  }

  /* ---------------- internals ---------------- */

  private assertOpen(): void {
    if (this.closed) throw new Error("Vault is closed");
  }

  /** Serialize async operations per docId. */
  private run<T>(docId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(docId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.chains.set(docId, tail);
    void tail.then(() => {
      if (this.chains.get(docId) === tail) this.chains.delete(docId);
    });
    return next;
  }

  /** Applies stored state + outbox updates for docId to `ydoc`; returns the number of outbox records merged. */
  private async hydrate(docId: string, ydoc: Y.Doc): Promise<number> {
    const pre = this.prefetched.get(docId);
    let state: Uint8Array | undefined;
    let outbox: OutboxRecord[];
    if (pre) {
      this.prefetched.delete(docId);
      state = pre.state;
      outbox = pre.outbox;
    } else {
      [state, outbox] = await Promise.all([this.db.getDocState(docId), this.db.listOutboxForDoc(docId)]);
    }
    const orphan = this.orphanStates.get(docId);
    ydoc.transact(() => {
      if (state) Y.applyUpdate(ydoc, state, REMOTE_ORIGIN);
      if (orphan) Y.applyUpdate(ydoc, orphan, REMOTE_ORIGIN);
      for (const rec of outbox) Y.applyUpdate(ydoc, rec.update, REMOTE_ORIGIN);
    }, REMOTE_ORIGIN);
    return outbox.length + (orphan ? 1 : 0);
  }

  /** Stored doc in a fresh, untracked Y.Doc (caller destroys it). */
  private async readStoredDoc(docId: string): Promise<Y.Doc> {
    const ydoc = new Y.Doc({ guid: docId });
    await this.hydrate(docId, ydoc);
    return ydoc;
  }

  private async loadInto(docId: string, ydoc: Y.Doc): Promise<void> {
    if (this.opts.tabs && !this.tabBuffer.has(docId)) this.tabBuffer.set(docId, []);
    let outboxCount: number;
    try {
      outboxCount = await this.hydrate(docId, ydoc);
    } catch (e) {
      this.tabBuffer.delete(docId);
      throw e;
    }
    const buffered = this.tabBuffer.get(docId);
    this.tabBuffer.delete(docId);
    if (buffered?.length) ydoc.transact(() => buffered.forEach((u) => Y.applyUpdate(ydoc, u, TAB_ORIGIN)), TAB_ORIGIN);
    const entry: LoadedDoc = {
      ydoc,
      // compact outbox-only changes into the stored state (never in a follower: it doesn't write)
      dirty: outboxCount > 0 && this._role !== "follower",
      timer: null,
      handler: (update, origin) => this.onDocUpdate(docId, update, origin),
    };
    ydoc.on("update", entry.handler);
    this.loaded.set(docId, entry);
    if (entry.dirty) this.scheduleSave(docId);
  }

  private onDocUpdate(docId: string, update: Uint8Array, origin: unknown): void {
    if (this.closed) return;
    if (this._role === "follower") {
      // No local persistence: local edits go to the leader, which stores, syncs and re-broadcasts them.
      if (origin === REMOTE_ORIGIN || origin === TAB_ORIGIN) return;
      this.opts.tabs?.post({ t: "upd", docId, update });
      if (docId !== CATALOG_ID) this.bumpUpdatedAt(docId);
      return;
    }
    const l = this.loaded.get(docId);
    if (l) {
      l.dirty = true;
      this.scheduleSave(docId);
    }
    if (this._role === "leader") this.opts.tabs?.post({ t: "upd", docId, update });
    if (origin === REMOTE_ORIGIN) return;
    this.enqueueOutbox(docId, update);
    // A follower's edit already carries its own catalog bump.
    if (docId !== CATALOG_ID && origin !== TAB_ORIGIN) this.bumpUpdatedAt(docId);
  }

  private enqueueOutbox(docId: string, update: Uint8Array): void {
    this.outboxQueue = this.outboxQueue
      .then(async () => {
        const id = await this.db.addOutbox(docId, update);
        this.lastOutboxId.set(docId, id);
      })
      .then(
        () => true,
        async (e: unknown) => {
          // The update is in memory (and in the next state save) but not in the outbox: force a full re-upload on
          // the next connection so it still reaches the relay.
          await this.db.setMeta({ syncedOnce: false }).catch(logError);
          this.reportError("outbox", e);
          return false;
        },
      )
      .then((ok) => {
        if (!ok) return;
        for (const cb of [...this.localListeners]) {
          try {
            cb(docId, update);
          } catch (e) {
            logError(e);
          }
        }
      });
  }

  private reportError(kind: VaultErrorKind, e: unknown): void {
    logError(e);
    for (const cb of [...this.errorListeners]) {
      try {
        cb(kind, e);
      } catch (err) {
        logError(err);
      }
    }
  }

  private emitCatalogChange(): void {
    for (const cb of [...this.catalogListeners]) {
      try {
        cb();
      } catch (e) {
        logError(e);
      }
    }
  }

  /** Throttled (leading + trailing) catalog updatedAt bump for local content edits. */
  private bumpUpdatedAt(docId: string): void {
    if (!this.docsMap.has(docId)) return;
    const now = Date.now();
    const last = this.lastMetaBump.get(docId) ?? 0;
    if (now - last >= this.bumpInterval) {
      this.lastMetaBump.set(docId, now);
      this.updateMeta(docId, { updatedAt: now });
      return;
    }
    if (this.metaBumpTimers.has(docId)) return;
    const t = setTimeout(
      () => {
        this.metaBumpTimers.delete(docId);
        if (this.closed) return;
        const ts = Date.now();
        this.lastMetaBump.set(docId, ts);
        this.updateMeta(docId, { updatedAt: ts });
      },
      this.bumpInterval - (now - last),
    );
    this.metaBumpTimers.set(docId, t);
  }

  private scheduleSave(docId: string): void {
    const l = this.loaded.get(docId);
    if (!l) return;
    if (l.timer) clearTimeout(l.timer);
    l.timer = setTimeout(() => {
      l.timer = null;
      void this.run(docId, () => this.persistLoaded(docId)).catch((e) => this.reportError("save", e));
    }, this.saveDelay);
  }

  /** Must run inside the doc's chain. */
  private async persistLoaded(docId: string): Promise<void> {
    const l = this.loaded.get(docId);
    if (!l || !l.dirty || this._role === "follower") return;
    if (l.timer) {
      clearTimeout(l.timer);
      l.timer = null;
    }
    l.dirty = false;
    const upToId = this.localOnly ? this.lastOutboxId.get(docId) : undefined;
    try {
      await this.db.putDocState(docId, Y.encodeStateAsUpdate(l.ydoc));
    } catch (e) {
      l.dirty = true;
      throw e;
    }
    if (this.localOnly && upToId !== undefined && !this.closed) {
      void this.db.deleteOutboxForDocUpTo(docId, upToId).catch(logError);
    }
  }

  /**
   * Save all dirty loaded docs and pending final states of closed docs (does not wait on the outbox queue).
   * Rejects if any state could not be written, so callers (outbox pruning) can abort.
   */
  private async flushStates(): Promise<void> {
    const ids = [...this.loaded.keys()];
    const results = await Promise.allSettled([
      ...ids.map((id) => this.run(id, () => this.persistLoaded(id))),
      ...[...this.orphanStates.keys()].map((id) => this.run(id, () => this.saveOrphan(id))),
    ]);
    // Let any other queued per-doc work (e.g. remote merges) settle too.
    await Promise.allSettled([...this.chains.values()]);
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) {
      this.reportError("save", failed.reason);
      throw failed.reason;
    }
  }
}

function readMeta(id: string, m: unknown): DocMeta | undefined {
  if (!(m instanceof Y.Map)) return undefined;
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const createdAt = num(m.get("createdAt"), 0);
  const title = m.get("title");
  const deletedAt = m.get("deletedAt");
  // Docs created before nesting existed have no parentId key: they read as root docs.
  const rawParent = m.get("parentId");
  const meta: DocMeta = {
    id,
    title: typeof title === "string" && title.trim() ? title : DEFAULT_TITLE,
    createdAt,
    updatedAt: num(m.get("updatedAt"), createdAt),
    deletedAt: typeof deletedAt === "number" ? deletedAt : null,
    parentId: typeof rawParent === "string" && rawParent ? rawParent : null,
  };
  for (const k of OPTIONAL_KEYS) {
    const v = m.get(k);
    if (typeof v === "string") (meta as unknown as Record<string, unknown>)[k] = v;
  }
  return meta;
}

/** Plain text of a y-prosemirror XmlFragment: one line per textblock, hard_break → newline. */
export function fragmentText(frag: Y.XmlFragment): string {
  const lines: string[] = [];
  const walk = (node: Y.XmlFragment | Y.XmlElement) => {
    let buf: string | null = null;
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText) {
        buf = (buf ?? "") + xmlTextString(child);
      } else if (child instanceof Y.XmlElement) {
        if (child.nodeName === "hard_break") {
          buf = (buf ?? "") + "\n";
        } else {
          if (buf !== null) {
            lines.push(buf);
            buf = null;
          }
          walk(child);
        }
      }
    }
    if (buf !== null) lines.push(buf);
  };
  walk(frag);
  return lines.join("\n");
}

function xmlTextString(t: Y.XmlText): string {
  let s = "";
  for (const op of t.toDelta() as { insert?: unknown }[]) {
    if (typeof op.insert === "string") s += op.insert;
  }
  return s;
}

function logError(e: unknown): void {
  console.error("[foxpad/vault]", e);
}
