# Foxpad module contracts

Every module must export exactly these names/signatures (extra exports are fine). Agents working in parallel
code against these contracts, not against each other's internals. Shared wire types live in
`src/shared/protocol.ts`; base64url helpers in `src/shared/base64.ts`.

Conventions: vanilla TS, no UI frameworks, Web Crypto only, ES modules, strict TS. Do not run `npm install`
unless your brief says so (report needed deps instead). Don't edit files owned by another agent.

## Editor — `src/client/editor/*` + `src/client/io/markdown-io.ts`

```ts
// schema.ts
export const schema: Schema; // nodes: doc, paragraph, text, heading(level 1-6), blockquote, code_block(language),
// horizontal_rule, hard_break, bullet_list, ordered_list(order), list_item, task_list, task_item(checked),
// table, table_row, table_header, table_cell (prosemirror-tables tableNodes); marks: strong, em, strike, code, link(href,title)

// markdown.ts
export function parseMarkdown(md: string): PMNode;          // markdown-it (GFM tables, strikethrough, task lists)
export function serializeMarkdown(doc: PMNode): string;     // GFM output; round-trip stable

// index.ts
export interface EditorHandle { view: EditorView; destroy(): void; focus(): void }
/** Binds a ProseMirror view to ydoc.getXmlFragment("prosemirror") via y-prosemirror (ySyncPlugin + yUndoPlugin). */
export function createEditor(mount: HTMLElement, ydoc: Y.Doc, opts?: { onChange?: () => void }): EditorHandle;

// toolbar.ts
/** Renders the minimal formatting toolbar into `mount`, tracking `view` state. Includes link popover & table controls. */
export function createToolbar(mount: HTMLElement, getView: () => EditorView | null): { update(): void; destroy(): void };

// io/markdown-io.ts
export const FRAGMENT_NAME = "prosemirror";
export function yDocToMarkdown(ydoc: Y.Doc): string;
export function markdownIntoYDoc(md: string, ydoc: Y.Doc): void;        // replaces fragment contents
export function titleFromMarkdown(md: string, fallbackName?: string): string; // first heading/line
export function downloadMarkdown(filename: string, md: string): void;
export function pickMarkdownFiles(): Promise<File[]>;                    // file picker (.md,.markdown,.txt)
/** Window-level drag & drop of .md files; returns uninstall fn. */
export function installMarkdownDrop(target: HTMLElement, onFiles: (files: File[]) => void): () => void;
```

## Crypto — `src/client/crypto/e2ee.ts`

```ts
export function generateVaultKey(): Uint8Array;                         // 32 random bytes
export interface VaultKeys { vaultId: string; authToken: string; encKey: CryptoKey }
/** HKDF-SHA-256, salt utf8("foxpad-v1"); info "vault-id"(16B b64url) / "auth-token"(32B b64url) / "enc-key"(AES-256-GCM, non-extractable). */
export function deriveVaultKeys(vaultKey: Uint8Array): Promise<VaultKeys>;
/** Envelope [0x01][iv 12B][ct+tag]; AAD utf8(`${vaultId}:${docId}`). */
export function encryptUpdate(keys: VaultKeys, docId: string, plaintext: Uint8Array): Promise<Uint8Array>;
export function decryptUpdate(keys: VaultKeys, docId: string, envelope: Uint8Array): Promise<Uint8Array>; // throws on tamper
export function buildPairingUrl(origin: string, vaultKey: Uint8Array): string;   // `${origin}/#pair=<b64url>`
export function parsePairingHash(hash: string): Uint8Array | null;               // accepts "#pair=..." ; validates 32 bytes
export function sha256Base64Url(input: string | Uint8Array): Promise<string>;
// Generic helpers (used by publishing)
export function generateAesKey(): Promise<{ key: CryptoKey; raw: Uint8Array }>;
export function importAesKey(raw: Uint8Array): Promise<CryptoKey>;
export function sealEnvelope(key: CryptoKey, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
export function openEnvelope(key: CryptoKey, envelope: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
export function randomToken(bytes?: number): string;                             // b64url, default 32 bytes
```

## Storage — `src/client/storage/idb.ts`, `src/client/storage/vault.ts`

```ts
// idb.ts  (database "foxpad-v1"; stores: meta (single record key "meta"), docs (keyPath docId), outbox (autoIncrement id, index docId))
export interface MetaRecord {
  vaultKey?: string;            // b64url; generated on first launch
  lastSeenSeq: number;          // highest server seq applied
  syncedOnce?: boolean;         // true after first full push of local state to the relay
  theme?: "system" | "light" | "dark";
  font?: "sans" | "serif" | "system";
  activeDocId?: string;
  sidebarCollapsed?: boolean;
}
export interface OutboxRecord { id: number; docId: string; update: Uint8Array }
export class FoxpadDB {
  static open(name?: string): Promise<FoxpadDB>;
  getMeta(): Promise<MetaRecord>;
  setMeta(patch: Partial<MetaRecord>): Promise<MetaRecord>;
  getDocState(docId: string): Promise<Uint8Array | undefined>;
  putDocState(docId: string, state: Uint8Array): Promise<void>;
  deleteDocState(docId: string): Promise<void>;
  listDocStateIds(): Promise<string[]>;
  addOutbox(docId: string, update: Uint8Array): Promise<number>;
  listOutbox(limit?: number): Promise<OutboxRecord[]>;
  deleteOutbox(ids: number[]): Promise<void>;
  clearOutbox(): Promise<void>;
  clearAll(): Promise<void>;    // wipes docs + outbox + meta (used by "Replace local vault")
  close(): void;
}

// vault.ts
export const CATALOG_ID = "catalog";
export const REMOTE_ORIGIN: unique symbol;   // Yjs transaction origin for updates applied from sync
export interface DocMeta {
  id: string; title: string; createdAt: number; updatedAt: number; deletedAt: number | null;
  publishedSlug?: string; publishKind?: "public" | "private"; manageToken?: string; shareKey?: string;
}
export class Vault {
  static open(db: FoxpadDB): Promise<Vault>;   // loads catalog Y.Doc from IDB
  readonly db: FoxpadDB;
  readonly catalog: Y.Doc;                       // Y.Map "docs": docId -> Y.Map of DocMeta fields
  listDocs(opts?: { includeDeleted?: boolean }): DocMeta[];   // sorted updatedAt desc
  getMeta(id: string): DocMeta | undefined;
  createDoc(init?: { title?: string; markdown?: string }): Promise<string>; // uuid v4
  updateMeta(id: string, patch: Partial<Omit<DocMeta, "id">>): void;
  deleteDoc(id: string): void;                   // soft delete (deletedAt)
  restoreDoc(id: string): void;
  openDoc(id: string): Promise<Y.Doc>;           // lazy load + cache; persists updates to IDB (debounced compaction of state)
  closeDoc(id: string): void;                    // flush + drop from memory
  allDocIds(): string[];                         // catalog + every doc id incl. deleted
  /** Fires for every update NOT originating from REMOTE_ORIGIN (local edits), docId "catalog" included. Updates are also written to the IDB outbox by Vault itself. */
  onLocalUpdate(cb: (docId: string, update: Uint8Array) => void): () => void;
  /** Apply an update received from sync (origin REMOTE_ORIGIN). Works for unloaded docs (merges into stored state). Does NOT add to outbox. */
  applyRemoteUpdate(docId: string, update: Uint8Array): Promise<void>;
  /** Full state as update (Y.encodeStateAsUpdate) for loaded or stored docs. */
  encodeDocState(docId: string): Promise<Uint8Array>;
  onCatalogChange(cb: () => void): () => void;
  /** Plain text of a doc (for search) */
  getDocText(id: string): Promise<string>;
  flush(): Promise<void>;                        // persist all pending state
}
```

## Sync client — `src/client/sync/client.ts`

```ts
export type SyncStatus = "local" | "connecting" | "syncing" | "synced" | "offline" | "error";
export class SyncClient {
  constructor(opts: { vault: Vault; keys: VaultKeys; url: string /* ws(s)://host/api/sync/:vaultId */ });
  start(): void; stop(): void;
  readonly status: SyncStatus;
  onStatus(cb: (s: SyncStatus) => void): () => void;
}
```
Behaviour: connect → `auth` → `pull{afterSeq: meta.lastSeenSeq}` → apply decrypted updates via `vault.applyRemoteUpdate` and persist lastSeenSeq → on `pull_done`: if `!meta.syncedOnce` push full state of every doc (catalog included), clear outbox, set syncedOnce; then flush outbox (each record → push; delete on ack) → live mode: new local updates go to outbox (Vault does it) and are pushed. Reconnect with exponential backoff + jitter, `online`/`offline` events, ping every 30s. Compaction: when `docRows > COMPACT_THRESHOLD` for a doc (from ack/update), send `compact{docId, upToSeq: highest seq applied for that doc, payload: encrypt(encodeDocState)}` (at most one in flight per doc).

## Worker — `src/worker/*`

- `index.ts`: default export `{ fetch }`, re-exports `VaultSyncDO`. Routes: `GET /api/sync/:vaultId` (WS upgrade → `env.VAULT_SYNC.idFromName(vaultId)`), `/api/publish*`, `/api/share/:slug`, `/p/:slug`, `/s/:slug`; everything else → `env.ASSETS.fetch`.
- `vault-sync-do.ts`: `export class VaultSyncDO extends DurableObject` — SQLite schema from the plan, WebSocket Hibernation API (`ctx.acceptWebSocket`, `webSocketMessage`, attachments to remember authed state), protocol from `src/shared/protocol.ts`. Max payload size limit (e.g. 2 MiB). Compaction reuses seq = upToSeq for the snapshot row in one transaction.
- `publish.ts`: KV key `pub:<slug>` → `{ kind, title?, html?, ciphertext?, manageHash, createdAt, updatedAt }`. `/p/:slug` serves rendered HTML with strict CSP (`default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`). `/s/:slug` serves the static viewer page (built asset `viewer.html`, entry `src/client/viewer.ts`) which fetches `/api/share/:slug` and decrypts with the `#key` fragment.
- Env: `interface Env { ASSETS: Fetcher; VAULT_SYNC: DurableObjectNamespace<VaultSyncDO>; PUBLISHED: KVNamespace }`.

## Additions after review (multi-tab + pairing hardening)

- `FoxpadDB.ensureVaultKey(gen: () => string): Promise<string>` — atomic set-if-absent; `deleteOutboxForDoc(docId)`.
- `MetaRecord` adds: `previousVaultKey?`, `welcomeDocId?`, `taintedDocs?: string[]` (docs with skipped rows — never compacted).
- `Vault.onError(cb)` (storage write failures → toast), `Vault.purgeDoc(id)` (hard delete, used for an untouched Welcome doc before pairing).
- `handlePairingOnBoot(db, hash)` — the `#pair=` hash is captured and stripped synchronously at the top of `main.ts`; the dialog always confirms and shows the vault fingerprint (also shown in Settings → Sync).
- Single-writer tabs: `navigator.locks` lock `foxpad-vault` held for the tab's lifetime; BroadcastChannel `foxpad` carries `takeover` / `vault-changed` (`src/client/tabs.ts`).

## Local-only by default (opt-in sync)

- `MetaRecord.syncEnabled?: boolean`; `syncEnabledOf(meta)` / `hasSyncedBefore(meta)` in `idb.ts`. Undefined + device
  synced before (`syncedOnce` or `lastSeenSeq > 0`) ⇒ enabled, persisted by the leader (migration). Otherwise off.
- No WebSocket to `/api/sync` until sync is on. It turns on via Settings → Sync “Show link” (set before the QR is
  shown), via accepting a `#pair=` link (`applyVaultChange` writes `syncEnabled: true` with the new key; switch-back too),
  or via “Turn sync back on”. “Stop syncing on this device” sets it false and stops `SyncClient`; key, docs,
  `lastSeenSeq` and outbox are kept, so a restart resumes exactly where it stopped.
- `AppContext.setSyncEnabled?(on)`: the leader persists the flag and starts/stops its `SyncClient` at runtime; a follower
  sends `{ t: "meta", patch: { syncEnabled } }` and replays the request if it is promoted before a leader handled it.
  Status `"local"` (relayed to followers as usual) means sync is off; `<html data-sync>` carries the exact status.
- A local-only device that never synced drops its (redundant) outbox at leader boot; the first sync full-pushes anyway.
- Pairing only keeps `previousVaultKey` (switch back) if the current vault ever reached the relay.

## Permanent delete (trash: “Delete forever”, “Empty trash”)

- Protocol: `ClientMsg {t:"purge", docId}` → DO deletes every row of docId in one transaction, gives bytes/rows back
  to the quota and replies `ServerMsg {t:"purged", docId, removedRows}` (idempotent; authed only; not broadcast).
  `"catalog"` / invalid ids → `error{op:"purge", docId?, message}`. `headSeq` never decreases (meta `seq_floor`).
- `Vault.purgeDoc(id)` (any role) deletes the doc's catalog key. Every tab/device reacts to an observed catalog key
  deletion (Y.Map action `"delete"`, never to a merely missing key): drops the doc from memory, fires
  `onDocPurged(cb(id, local))` (shell closes the editor); leader/solo also writes `meta.purgedDocs` (capped,
  `PURGED_DOCS_CAP`), `meta.pendingPurges` (purges made on this device) and deletes stored state + outbox records.
  `isPurged(id)`, `purgeSettled(id)`. Updates for purged ids are ignored; leftover state is swept at startup.
- `FoxpadDB.updateMeta(fn)` — atomic read-modify-write (used for the purge lists).
- `SyncClient` sends `meta.pendingPurges` right after `auth_ok` (before the pull) and local purges live; removes the
  id on `purged`. Pushes for purged docs are dropped; relay rows for a purged doc are not applied and are answered with
  another purge (an offline device's late edits to a purged doc are orphan rows until then: known limitation).
- Shell: `purgeDoc(id)` / `emptyTrash()` confirm (danger, Cancel focused), unpublish published docs first (best
  effort: on failure the doc is still purged and a toast says the public link may still be live), then purge.
  Palette: “Empty trash…”.

## Unified device linking (desktop + installed iPhone PWAs)

- `settings.ts`: `linkDevice(app, hash, onLinking?)` is the single confirmation flow (askPairing → `changeVault` in the
  leader → every tab reloads), used by the boot-time `#pair=` link, Paste link and Scan QR code. Own key ⇒
  "Already linked to this vault.". `openLinkDialog(app, { tab })` opens the unified Link a device dialog (from
  Settings → Sync & devices → "Link a device…", palette "Link a device…", and the first-run hint).
- `ui/pairing-input.ts`: `parsePairingInput(text)` — full device link from any origin, `#pair=…`, or the raw key.
- Lazy chunks, loaded on first use only: `ui/link-device.ts` (unified 2-tab dialog: "Show QR & link" + "Scan or paste"),
  `ui/qr-scan.ts` (inline camera scanner; native `BarcodeDetector` or `qr/decode.js`, itself a separate chunk). All are
  precached by the SW. No worker/wasm/blob:.
- `ui/link-hint.ts`: `#fp-link-hint` shown only while sync is off, never synced, and the vault is empty or holds only
  the untouched Welcome doc.

## Nested docs (doc tree) and top-bar polish

- `DocMeta.parentId: string | null` (stored in the catalog; docs created before nesting have no key and read as
  root). `Vault.createDoc({ title?, markdown?, parentId? })` — a missing or trashed parent falls back to root.
  `Vault.moveDoc(id, parentId | null): boolean` — false (no change) if the doc/target is missing or trashed, or the
  move would make a doc its own ancestor; doesn't touch `updatedAt`. `Vault.isAncestor(ancestorId, docId)` follows
  stored links (trashed docs included, cycle-safe). Trashing a doc never rewrites links: its active children show
  under the nearest active ancestor and restoring it restores the nesting. `purgeDoc(id)` reparents direct children
  to the purged doc's nearest live ancestor (or root) in the same catalog transaction.
- `ui/doc-tree.ts` (pure, no DOM): `buildDocTree(docs, allDocs?) → DocTreeNode[]` (`{ doc, children, depth }`,
  siblings in `listDocs` order), `effectiveParentId(id, docs, allDocs?)`, `ancestorPath(id, …) → titles`,
  `ancestorIds(id, …) → ids` (root first, excluding `id`). Pass `listDocs()` as `docs` and
  `listDocs({ includeDeleted: true })` as `allDocs`. Dangling parents resolve to root; CRDT cycles among active docs
  are broken by promoting the member with the smallest id, so every device converges to the same tree.
- `MetaRecord.collapsedDocIds?: string[]` — device-local collapsed tree nodes. The shell owns it:
  `Shell.isDocCollapsed(id)`, `Shell.setDocCollapsed(id, collapsed)`; purged ids are pruned; opening a doc,
  creating a sub-note or moving a doc into a parent expands the ancestors involved.
- Shell: `newDoc(parentId?)`, `moveDoc(id, parentId | null): boolean` (toasts the result), `openMoveDialog(id)`
  (`ui/move-dialog.ts`: filterable destination list). `deleteDoc` keeps sub-notes (they move up a level visually)
  and says so in the toast; Undo restores the doc and with it the subtree. Palette: “New sub-note”, “Move document…”.
- Sidebar: `ul.fp-doclist[role=tree] > li.fp-tree-item > div.fp-doc` (+ `ul.fp-tree-children`), indented with
  `--fp-depth`, chevron `.fp-doc-toggle[data-expanded]`, row actions `.fp-doc-actions` (`.fp-doc-add`,
  `.fp-doc-more`; hidden with opacity only, never `display: none`), drag & drop onto rows or `.fp-sb-root-drop`.
  Import is a compact icon button (`.fp-sb-import`) next to New document (`.fp-sb-new-row`); there is no sidebar footer.
- Editor breadcrumbs: `nav#fp-breadcrumbs.fp-breadcrumbs` above the title, ancestor buttons (`.fp-breadcrumb-btn`)
  for nested docs only; hidden in print.
- Top bar: `#fp-status` is gone. Right side holds `button#fp-share-btn.fp-share-btn` (shown while a doc is open,
  opens the publish dialog; `data-published="public" | "private"` adds a status dot and a descriptive label).
  The exact sync status lives on `document.documentElement.dataset.sync`.
- `ui/sync-toast.ts`: `installSyncErrorToast(sync, { toast, openSettings, offlineDelayMs?, isOnline? }) → cleanup`.
  Persistent toast (id `sync-error`) while sync is on and failing: `"error"` at once (variant `error`), `"offline"`
  after a 3 s grace period (variant `warn`); cleared on `"synced"` / `"local"`. A user dismissal holds until the
  failure escalates or sync recovers and fails again. Toasts gained `persistent`, `variant` (`fp-toast-warn` /
  `fp-toast-error`) and `onDismiss` (`ToastOptions`), and return a `ToastHandle`.

## Auto punctuation (opt-in typography)

- `MetaRecord.autoPunctuation?: boolean` — device-local, default `false` (undefined ⇒ off); kept across vault resets
  like `vimMode`. Settings → Editor toggle `#fp-auto-punctuation`; palette “Toggle auto punctuation”
  (`Shell.toggleAutoPunctuation()`, toasts the new state); `AppContext.setAutoPunctuation(on)` applies it to the open
  editor and persists it.
- `EditorOptions.autoPunctuation?: boolean` (passed to `createEditor`) and `EditorHandle.setAutoPunctuation(enabled)`
  (runtime toggle, no editor rebuild).
- `src/client/editor/auto-punctuation.ts`: the input rules — curly quotes/apostrophes, `--` → en dash, `---` → em dash,
  `...` → ellipsis, arrows and symbols. Never inside code blocks or inline code; Backspace right after a replacement
  undoes it.

## Bottom status bar + word count indicator

- `src/client/ui/status-bar.ts`: `createStatusBar(mount) → StatusBar` with `add({ key, el, align?, visible? })`,
  `get(key)`, `remove(key)`, `visible`. Indicators register an element and toggle it via
  `indicator.setVisible(on)`; the bar (`#fp-statusbar.fp-statusbar`) shows itself while any registered indicator is
  visible and hides itself otherwise. Indicators stack in `.fp-statusbar-start` (default) or `.fp-statusbar-end`
  (`align: "end"`); their elements get `.fp-statusbar-item`. Hidden in print.
- `MetaRecord.wordCount?: boolean` — device-local, default off (undefined or false ⇒ hidden); kept across vault resets
  like `vimMode`. Settings → Editor toggle `#fp-word-count`; palette “Toggle word count”
  (`Shell.toggleWordCount()`, toasts the new state); `AppContext.setWordCount(on)` updates the open document and persists it.
- `src/client/editor/word-count.ts`: `countText(text)`, `docPlainText(doc)`, `countDoc(doc)` and `formatWordCount(count)`
  count whitespace-separated words and characters (including spaces, excluding line breaks) for the document body.
- Shell: the word count indicator (`#fp-word-count-indicator.fp-word-count`, end-aligned) is hidden when disabled or no
  document is open, and updates on every editor change and document switch. The Vim indicator (`#fp-vim-status`,
  start-aligned) uses the same bar.
