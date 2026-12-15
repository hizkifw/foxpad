/**
 * Minimal promise wrapper over raw IndexedDB for Foxpad.
 * DB "foxpad-v1" v1 — stores: meta (out-of-line key "meta"), docs (keyPath docId), outbox (autoIncrement id, index docId).
 */

export interface MetaRecord {
  vaultKey?: string; // b64url; generated on first launch
  lastSeenSeq: number; // highest server seq applied
  syncedOnce?: boolean; // true after first full push of local state to the relay
  theme?: "system" | "light" | "dark";
  font?: "sans" | "serif" | "system";
  vimMode?: boolean;
  autoPunctuation?: boolean;
  /** Show the word/character count indicator (device-local; undefined ⇒ on). */
  wordCount?: boolean;
  activeDocId?: string;
  sidebarCollapsed?: boolean;
  /** Doc ids collapsed in the sidebar tree (device-local UI preference). */
  collapsedDocIds?: string[];
  /** Vault key used before the last pairing (Settings → Sync can switch back to it). */
  previousVaultKey?: string;
  /** Doc id of the Welcome doc created on first run (dropped on pairing if never edited). */
  welcomeDocId?: string;
  /** Docs with relay rows this device skipped (undecryptable/invalid); never compacted by this device. */
  taintedDocs?: string[];
  /**
   * Whether this device talks to the sync relay at all. Off until the user starts pairing (Show link, or accepting
   * a device link). Undefined on records written before this flag existed: see `syncEnabledOf`.
   */
  syncEnabled?: boolean;
  /**
   * Docs purged on this device (or by a tab of it) whose relay rows haven't been confirmed deleted yet: the sync
   * client sends `purge` for each on its next connection and removes the id on `purged`.
   */
  pendingPurges?: string[];
  /**
   * Recently purged doc ids (any device; capped at PURGED_DOCS_CAP, oldest dropped). Remote updates for these are
   * ignored (and answered with another purge); leftover local state for them is swept at startup.
   */
  purgedDocs?: string[];
}

/** Max entries kept in MetaRecord.purgedDocs. */
export const PURGED_DOCS_CAP = 500;

/**
 * Effective sync switch. Records from before `syncEnabled` existed count as enabled if the device has synced before
 * (`migrated` tells the leader to persist that).
 */
export function syncEnabledOf(meta: MetaRecord): { enabled: boolean; migrated: boolean } {
  if (meta.syncEnabled !== undefined) return { enabled: meta.syncEnabled, migrated: false };
  const before = hasSyncedBefore(meta);
  return { enabled: before, migrated: before };
}

/** This device has exchanged data with the relay for its current vault at some point. */
export function hasSyncedBefore(meta: MetaRecord): boolean {
  return !!meta.syncedOnce || (meta.lastSeenSeq ?? 0) > 0;
}

export interface OutboxRecord {
  id: number;
  docId: string;
  update: Uint8Array;
}

export interface DocStateRecord {
  docId: string;
  state: Uint8Array;
  updatedAt: number;
}

export interface BootSnapshot {
  meta: MetaRecord;
  catalogState: Uint8Array | undefined;
  catalogOutbox: OutboxRecord[];
  activeDocId?: string;
  activeState?: Uint8Array;
  activeOutbox?: OutboxRecord[];
}

export const DB_NAME = "foxpad-v1";
const DB_VERSION = 1;
const META_KEY = "meta";

type StoreName = "meta" | "docs" | "outbox";

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/** Copy into a plain ArrayBuffer-backed Uint8Array (structured clone of subarrays/Buffers is fine, but be explicit). */
function plainBytes(u: Uint8Array): Uint8Array {
  return u.constructor === Uint8Array && u.byteOffset === 0 && u.byteLength === u.buffer.byteLength
    ? u
    : new Uint8Array(u);
}

export class FoxpadDB {
  private closed = false;
  private beforeOutboxDelete: (() => Promise<void>) | null = null;

  private constructor(private readonly idb: IDBDatabase) {
    idb.onversionchange = () => this.close();
  }

  static open(name: string = DB_NAME): Promise<FoxpadDB> {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(name, DB_VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
        if (!db.objectStoreNames.contains("docs")) db.createObjectStore("docs", { keyPath: "docId" });
        if (!db.objectStoreNames.contains("outbox")) {
          const s = db.createObjectStore("outbox", { keyPath: "id", autoIncrement: true });
          s.createIndex("docId", "docId", { unique: false });
        }
      };
      r.onsuccess = () => resolve(new FoxpadDB(r.result));
      r.onerror = () => reject(r.error);
      r.onblocked = () => reject(new Error("IndexedDB open blocked by another connection"));
    });
  }

  /**
   * Hook awaited before any outbox record is deleted. Vault registers its state flush here so that an
   * outbox record (which doubles as the crash-safety log) is never removed before the compacted doc
   * state containing it has been written to the `docs` store.
   */
  setBeforeOutboxDelete(fn: (() => Promise<void>) | null): void {
    this.beforeOutboxDelete = fn;
  }

  private async runBeforeOutboxDelete(): Promise<void> {
    if (this.beforeOutboxDelete) await this.beforeOutboxDelete();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private tx(stores: StoreName | StoreName[], mode: IDBTransactionMode): IDBTransaction {
    if (this.closed) throw new Error("FoxpadDB is closed");
    return this.idb.transaction(stores, mode);
  }

  async getMeta(): Promise<MetaRecord> {
    const tx = this.tx("meta", "readonly");
    const rec = (await req(tx.objectStore("meta").get(META_KEY))) as MetaRecord | undefined;
    return { lastSeenSeq: 0, ...(rec ?? {}) };
  }

  /**
   * Reads meta, catalog state+outbox, and (optionally) the last active doc's state+outbox in a single
   * readonly multi-store transaction to avoid a serial IDB waterfall during app boot.
   */
  async readBootSnapshot(hintActiveDocId?: string): Promise<BootSnapshot> {
    const tx = this.tx(["meta", "docs", "outbox"], "readonly");
    const metaStore = tx.objectStore("meta");
    const docsStore = tx.objectStore("docs");
    const outboxIdx = tx.objectStore("outbox").index("docId");
    const metaP = req(metaStore.get(META_KEY)) as Promise<MetaRecord | undefined>;
    const catStateP = req(docsStore.get("catalog")) as Promise<DocStateRecord | undefined>;
    const catOutboxP = req(outboxIdx.getAll("catalog")) as Promise<OutboxRecord[]>;
    const docStateP = hintActiveDocId
      ? (req(docsStore.get(hintActiveDocId)) as Promise<DocStateRecord | undefined>)
      : Promise.resolve(undefined);
    const docOutboxP = hintActiveDocId
      ? (req(outboxIdx.getAll(hintActiveDocId)) as Promise<OutboxRecord[]>)
      : Promise.resolve(undefined);
    const [rec, catState, catOutbox, docState, docOutbox] = await Promise.all([
      metaP,
      catStateP,
      catOutboxP,
      docStateP,
      docOutboxP,
    ]);
    return {
      meta: { lastSeenSeq: 0, ...(rec ?? {}) },
      catalogState: catState?.state,
      catalogOutbox: catOutbox ?? [],
      ...(hintActiveDocId
        ? { activeDocId: hintActiveDocId, activeState: docState?.state, activeOutbox: docOutbox ?? [] }
        : {}),
    };
  }

  /** Read-modify-write in a single transaction. Keys set to undefined are removed. */
  async setMeta(patch: Partial<MetaRecord>): Promise<MetaRecord> {
    const tx = this.tx("meta", "readwrite");
    const store = tx.objectStore("meta");
    const cur = ((await req(store.get(META_KEY))) as MetaRecord | undefined) ?? { lastSeenSeq: 0 };
    const next: MetaRecord = { ...cur, ...patch };
    for (const k of Object.keys(next) as (keyof MetaRecord)[]) {
      if (next[k] === undefined) delete next[k];
    }
    if (typeof next.lastSeenSeq !== "number") next.lastSeenSeq = 0;
    store.put(next, META_KEY);
    await txDone(tx);
    return next;
  }

  /**
   * Atomic read-modify-write: `fn` gets the current record and returns a patch (same rules as setMeta), all in one
   * transaction, so concurrent list updates (pendingPurges, purgedDocs) don't lose each other's entries.
   */
  async updateMeta(fn: (cur: MetaRecord) => Partial<MetaRecord>): Promise<MetaRecord> {
    const tx = this.tx("meta", "readwrite");
    const store = tx.objectStore("meta");
    const cur = ((await req(store.get(META_KEY))) as MetaRecord | undefined) ?? { lastSeenSeq: 0 };
    const next: MetaRecord = { ...cur, ...fn({ ...cur, lastSeenSeq: cur.lastSeenSeq ?? 0 }) };
    for (const k of Object.keys(next) as (keyof MetaRecord)[]) {
      if (next[k] === undefined) delete next[k];
    }
    if (typeof next.lastSeenSeq !== "number") next.lastSeenSeq = 0;
    store.put(next, META_KEY);
    await txDone(tx);
    return next;
  }

  /**
   * Atomic first-launch key creation: stores `candidate` only if no vaultKey exists yet (read + write in one
   * readwrite transaction) and returns whichever key ends up stored. Two tabs racing on first launch agree.
   */
  async ensureVaultKey(candidate: string): Promise<string> {
    const tx = this.tx("meta", "readwrite");
    const store = tx.objectStore("meta");
    const cur = ((await req(store.get(META_KEY))) as MetaRecord | undefined) ?? { lastSeenSeq: 0 };
    let key = cur.vaultKey;
    if (!key) {
      key = candidate;
      store.put({ ...cur, lastSeenSeq: typeof cur.lastSeenSeq === "number" ? cur.lastSeenSeq : 0, vaultKey: key }, META_KEY);
    }
    await txDone(tx);
    return key;
  }

  async getDocState(docId: string): Promise<Uint8Array | undefined> {
    const tx = this.tx("docs", "readonly");
    const rec = (await req(tx.objectStore("docs").get(docId))) as DocStateRecord | undefined;
    return rec?.state;
  }

  async putDocState(docId: string, state: Uint8Array): Promise<void> {
    const tx = this.tx("docs", "readwrite");
    const rec: DocStateRecord = { docId, state: plainBytes(state), updatedAt: Date.now() };
    tx.objectStore("docs").put(rec);
    await txDone(tx);
  }

  async deleteDocState(docId: string): Promise<void> {
    const tx = this.tx("docs", "readwrite");
    tx.objectStore("docs").delete(docId);
    await txDone(tx);
  }

  async listDocStateIds(): Promise<string[]> {
    const tx = this.tx("docs", "readonly");
    const keys = await req(tx.objectStore("docs").getAllKeys());
    return keys.map(String);
  }

  async addOutbox(docId: string, update: Uint8Array): Promise<number> {
    const tx = this.tx("outbox", "readwrite");
    const id = await req(tx.objectStore("outbox").add({ docId, update: plainBytes(update) }));
    await txDone(tx);
    return id as number;
  }

  /** Outbox records in insertion order. */
  async listOutbox(limit?: number): Promise<OutboxRecord[]> {
    const tx = this.tx("outbox", "readonly");
    return (await req(tx.objectStore("outbox").getAll(null, limit))) as OutboxRecord[];
  }

  /** Outbox records for one doc, in insertion order. */
  async listOutboxForDoc(docId: string): Promise<OutboxRecord[]> {
    const tx = this.tx("outbox", "readonly");
    return (await req(tx.objectStore("outbox").index("docId").getAll(docId))) as OutboxRecord[];
  }

  async deleteOutbox(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    await this.runBeforeOutboxDelete();
    const tx = this.tx("outbox", "readwrite");
    const store = tx.objectStore("outbox");
    for (const id of ids) store.delete(id);
    await txDone(tx);
  }

  /** Drops every outbox record of one doc (used when a doc is purged entirely; no state flush needed). */
  async deleteOutboxForDoc(docId: string): Promise<void> {
    const tx = this.tx("outbox", "readwrite");
    const idx = tx.objectStore("outbox").index("docId");
    const keys = await req(idx.getAllKeys(docId));
    const store = tx.objectStore("outbox");
    for (const k of keys) store.delete(k);
    await txDone(tx);
  }

  /** Drops outbox records for `docId` with `id <= maxId` (caller must already have persisted state containing them). */
  async deleteOutboxForDocUpTo(docId: string, maxId: number): Promise<void> {
    const tx = this.tx("outbox", "readwrite");
    const idx = tx.objectStore("outbox").index("docId");
    const keys = (await req(idx.getAllKeys(docId))) as number[];
    const store = tx.objectStore("outbox");
    for (const k of keys) if (k <= maxId) store.delete(k);
    await txDone(tx);
  }

  async clearOutbox(): Promise<void> {
    await this.runBeforeOutboxDelete();
    const tx = this.tx("outbox", "readwrite");
    tx.objectStore("outbox").clear();
    await txDone(tx);
  }

  async clearAll(): Promise<void> {
    const tx = this.tx(["meta", "docs", "outbox"], "readwrite");
    tx.objectStore("meta").clear();
    tx.objectStore("docs").clear();
    tx.objectStore("outbox").clear();
    await txDone(tx);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.idb.close();
  }
}
