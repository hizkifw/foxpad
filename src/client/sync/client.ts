/**
 * Foxpad sync client: keeps a local Vault in sync with the zero-knowledge relay (VaultSyncDO).
 *
 * Lifecycle of one connection ("session"):
 *   open → auth → auth_ok → pull{afterSeq: lastSeenSeq} → updates… → pull_done
 *   → (first time only) full-state push of every doc, then prune the outbox
 *   → live: outbox records are pushed (coalesced per doc), acks delete them; broadcasts are applied.
 * Every server frame is handled through one sequential promise queue per session, so updates are applied (and
 * lastSeenSeq advanced) strictly in arrival order. Stale sessions (closed sockets) are ignored by identity.
 *
 * lastSeenSeq rule (never persist a seq beyond what has been applied+saved):
 * - Catch-up phase: the server streams pull rows in ascending seq order, contiguous over everything > afterSeq.
 *   Broadcasts of rows pushed by other clients may also arrive between auth_ok and the server processing our pull;
 *   those always have seq > auth_ok.headSeq (and are repeated by the pull). So during catch-up we only advance to
 *   an applied row's seq if it is <= auth_ok.headSeq (it is then certainly a pull row, and every row below it has
 *   been applied); at pull_done we advance to pull_done.headSeq.
 * - Live phase (after pull_done): the DO handles frames serially, so every new row is either broadcast to us or
 *   acked to us, in seq order on our socket. Since frames are processed sequentially, when we handle row/ack N all
 *   rows < N have been applied, so lastSeenSeq = max(seen) is safe.
 *
 * Decrypt-failure policy: an update whose envelope fails AES-GCM authentication (or that decrypts to something that
 * isn't a valid Yjs update) is logged and SKIPPED, and lastSeenSeq still advances past it. Decryption is
 * deterministic for the same bytes and key, so retrying can never succeed; not advancing would re-download the
 * poisoned row on every connect forever. (Such a row can only come from a tampering/buggy server or a buggy client.)
 * The doc is then marked "tainted" (persisted in meta.taintedDocs) and this device never compacts it: a compaction
 * would make the relay delete a row this device never stored.
 * Failures to *apply* a valid update (IndexedDB errors) are never skipped: the session is dropped and the pull
 * retried; after MAX_APPLY_ATTEMPTS for the same seq, sync pauses in status "error" and retries with the long
 * (auth-failure) backoff until the row applies.
 *
 * Outbox pruning failures (e.g. the vault couldn't flush doc state first): acked records are kept, skipped by later
 * flushes in this session (no re-push loop) and their deletion is retried with backoff.
 *
 * Coalescing: pending outbox records of the same doc are merged with Y.mergeUpdates into one push; the clientMsgId
 * maps to the list of outbox ids, which are deleted on ack.
 *
 * Purges: when a doc is purged on this device (Vault.onDocPurged, local) the client sends `purge{docId}` if a session
 * is authenticated; ids pending in meta.pendingPurges (written by the Vault, so they survive sync being off or the
 * device being offline) are sent right after auth_ok, before the pull, and removed from meta on `purged`. Pushes for
 * purged docs are dropped (treated as acked), and relay rows for a purged doc (pushed by a device that was offline
 * when it was purged) are not applied but answered with another purge.
 */
import * as Y from "yjs";
import {
  CLOSE_UPDATE_REQUIRED,
  COMPACT_THRESHOLD,
  PROTOCOL_VERSION,
  type ClientMsg,
  type ServerMsg,
  type ServerVersionInfo,
} from "../../shared/protocol";
import { fromBase64Url, toBase64Url } from "../../shared/base64";
import { decryptUpdate, encryptUpdate, type VaultKeys } from "../crypto/e2ee";
import type { OutboxRecord } from "../storage/idb";
import type { Vault } from "../storage/vault";

export type SyncStatus = "local" | "connecting" | "syncing" | "synced" | "offline" | "error";

export interface SyncClientOptions {
  vault: Vault;
  keys: VaultKeys;
  /** ws(s)://host/api/sync/:vaultId */
  url: string;
  /** Interval between keep-alive pings (default 45s). */
  pingIntervalMs?: number;
  /** Socket is considered dead if a ping goes unanswered for this long (default 30s). */
  deadAfterMs?: number;
  /** Trailing debounce before pushing local edits, so typing coalesces into one push (default 2s). */
  flushDebounceMs?: number;
  /** Max wait before flushing during continuous typing (default 10s). */
  flushMaxWaitMs?: number;
  /** Reconnect backoff base / cap (default 1s / 60s). */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Backoff after an auth failure (default 60s doubling up to 15min). */
  authBackoffBaseMs?: number;
  authBackoffMaxMs?: number;
  /** Protocol version sent in `auth` (defaults to PROTOCOL_VERSION). */
  protocolVersion?: number;
  /** Client build id sent in `auth` (optional). */
  appBuild?: string;
  /** Called with server version metadata on `auth_ok` or `update_required` rejection. */
  onVersion?: (info: ServerVersionInfo) => void;
}

/** Max decoded payload accepted by the relay. */
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
/** Plaintext budget for one coalesced push (leaves room for the envelope). */
const MAX_COALESCED_BYTES = 1024 * 1024;
const MAX_IDS_PER_PUSH = 1000;
/** Max pushes awaiting ack. */
const PUSH_WINDOW = 32;
/** Client-side token bucket, below the server's 1000 burst / 100 per second. */
const RATE_BURST = 300;
const RATE_PER_SEC = 60;
const CONNECT_TIMEOUT_MS = 20_000;
const MAX_APPLY_ATTEMPTS = 3;
const DEFAULT_FLUSH_DEBOUNCE_MS = 2_000;
const DEFAULT_FLUSH_MAX_WAIT_MS = 10_000;
const PING_FRAME = '{"t":"ping"}';
const CLOSE_AUTH_FAILED = 4001;
const DELETE_RETRY_BASE_MS = 2000;
const DELETE_RETRY_MAX_MS = 60_000;

type Decrypted = { ok: true; bytes: Uint8Array } | { ok: false; error: unknown };

interface InFlight {
  docId: string;
  settle: (ok: boolean) => void;
  ids: number[];
}

interface Session {
  id: number;
  ws: WebSocket;
  dead: boolean;
  phase: "open" | "catchup" | "live";
  createdAt: number;
  lastRecvAt: number;
  lastPingAt: number;
  /** Timestamp of the oldest unanswered keep-alive ping, or null once any frame arrives. */
  awaitingPongSince: number | null;
  /** auth_ok.headSeq */
  authHead: number;
  afterSeq: number;
  /** syncedOnce for this session: false until the initial full push has been sent+acked (or skipped). */
  fullPushDone: boolean;
  queue: Promise<void>;
  inflight: Map<string, InFlight>;
  msgCounter: number;
  slotWaiters: Array<() => void>;
  /** Outbox ids pushed (or being pushed) and not yet deleted. */
  sentIds: Set<number>;
  /** Outbox ids rejected by the server in this session (retried next session). */
  failedIds: Set<number>;
  /** Outbox ids acked by the relay whose local deletion failed (deletion retried; never re-pushed this session). */
  ackedIds: Set<number>;
  deleteRetryTimer: ReturnType<typeof setTimeout> | null;
  deleteRetries: number;
  /** A local storage failure lost an outbox record: run (another) full push once the current one is done. */
  needFullPush: boolean;
  fullPushRunning: boolean;
  flushing: boolean;
  flushAgain: boolean;
  flushTimer: ReturnType<typeof setTimeout> | null;
  /** Timestamp of the first edit in the current debounce window (for max-wait capping). */
  flushFirstAt: number | null;
  unsent: boolean;
  compacting: Set<string>;
  /** Order in which compacts were sent; server `error` frames for compact carry no id, so match FIFO. */
  compactOrder: string[];
  docRows: Map<string, number>;
  /** Highest seq applied (or acked) per doc in this session. */
  docMaxSeq: Map<string, number>;
  /** Purges sent and not yet answered. */
  purging: Set<string>;
  /** meta.pendingPurges at connect time (sent after auth_ok). */
  pendingPurges: string[];
  tokens: number;
  tokensAt: number;
}

const hasWindow = () => typeof window !== "undefined" && typeof window.addEventListener === "function";
const hasDocument = () => typeof document !== "undefined" && typeof document.addEventListener === "function";
const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

export class SyncClient {
  private readonly vault: Vault;
  private readonly keys: VaultKeys;
  private readonly url: string;
  private readonly pingIntervalMs: number;
  private readonly deadAfterMs: number;
  private readonly flushDebounceMs: number;
  private readonly flushMaxWaitMs: number;
  private readonly backoffBase: number;
  private readonly backoffMax: number;
  private readonly authBackoffBase: number;
  private readonly authBackoffMax: number;
  private readonly protocolVersion: number;
  private readonly appBuild?: string;
  private readonly onVersion?: (info: ServerVersionInfo) => void;

  private _status: SyncStatus = "local";
  private readonly listeners = new Set<(s: SyncStatus) => void>();
  private running = false;
  private runId = 0;
  private session: Session | null = null;
  private sessionCounter = 0;
  private connecting = false;
  private attempts = 0;
  private authFailed = false;
  private authAttempts = 0;
  private updateRequired = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private unsubLocal: (() => void) | null = null;
  /** Set when a local update was signalled and not yet observed by a flush. */
  private localDirty = false;

  /** Highest seq whose effect is applied and durably stored locally (this run). */
  private committedSeq = 0;
  private persistedSeq = 0;
  private persisting = false;
  private readonly applyFailures = new Map<number, number>();
  /** Sync paused after repeated local apply failures (status "error"; long backoff). */
  private applyStuck = false;
  /** Docs with skipped relay rows: never compacted by this device (see header). */
  private tainted = new Set<string>();
  private unsubVaultError: (() => void) | null = null;
  private unsubPurge: (() => void) | null = null;

  constructor(opts: SyncClientOptions) {
    this.vault = opts.vault;
    this.keys = opts.keys;
    this.url = opts.url;
    this.pingIntervalMs = opts.pingIntervalMs ?? 45_000;
    this.deadAfterMs = opts.deadAfterMs ?? 30_000;
    this.flushDebounceMs = opts.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS;
    this.flushMaxWaitMs = Math.max(this.flushDebounceMs, opts.flushMaxWaitMs ?? DEFAULT_FLUSH_MAX_WAIT_MS);
    this.backoffBase = opts.backoffBaseMs ?? 1_000;
    this.backoffMax = opts.backoffMaxMs ?? 60_000;
    this.authBackoffBase = opts.authBackoffBaseMs ?? 60_000;
    this.authBackoffMax = opts.authBackoffMaxMs ?? 15 * 60_000;
    this.protocolVersion = opts.protocolVersion ?? PROTOCOL_VERSION;
    this.appBuild = opts.appBuild;
    this.onVersion = opts.onVersion;
  }

  get status(): SyncStatus {
    return this._status;
  }

  onStatus(cb: (s: SyncStatus) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.runId++;
    this.attempts = 0;
    this.authFailed = false;
    this.authAttempts = 0;
    this.updateRequired = false;
    this.committedSeq = 0;
    this.persistedSeq = 0;
    this.applyStuck = false;
    this.unsubLocal = this.vault.onLocalUpdate(() => this.onLocalUpdate());
    this.unsubVaultError = this.vault.onError((kind) => {
      if (kind === "outbox") this.onOutboxLost();
    });
    this.unsubPurge = this.vault.onDocPurged((docId, local) => {
      const s = this.session;
      if (local && s && s.phase !== "open") this.sendPurge(s, docId);
    });
    if (hasWindow()) {
      window.addEventListener("online", this.onOnline);
      window.addEventListener("offline", this.onOffline);
      window.addEventListener("pagehide", this.onPageHide);
    }
    if (hasDocument()) document.addEventListener("visibilitychange", this.onVisibility);
    this.watchdog = setInterval(() => this.tick(), Math.min(10_000, this.pingIntervalMs, this.deadAfterMs));
    this.updateStatus();
    void this.connect();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.runId++;
    this.unsubLocal?.();
    this.unsubLocal = null;
    this.unsubVaultError?.();
    this.unsubVaultError = null;
    this.unsubPurge?.();
    this.unsubPurge = null;
    if (hasWindow()) {
      window.removeEventListener("online", this.onOnline);
      window.removeEventListener("offline", this.onOffline);
      window.removeEventListener("pagehide", this.onPageHide);
    }
    if (hasDocument()) document.removeEventListener("visibilitychange", this.onVisibility);
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    this.clearReconnect();
    if (this.session) this.killSession(this.session, 1000, "stopped");
    this.session = null;
    this.updateStatus();
  }

  /* ---------------- status ---------------- */

  /** Set when the relay rejects a push with quota_exceeded; cleared by the next accepted push. */
  private quotaExceeded = false;

  private computeStatus(): SyncStatus {
    if (!this.running) return "local";
    const s = this.session;
    if (this.applyStuck || this.quotaExceeded || this.updateRequired) return "error";
    if (!s) {
      if (this.authFailed) return "error";
      if (isOffline()) return "offline";
      return this.attempts === 0 ? "connecting" : "offline";
    }
    if (s.phase === "open") {
      if (this.authFailed) return "error";
      return this.attempts === 0 ? "connecting" : "offline";
    }
    if (s.phase === "catchup" || !s.fullPushDone) return "syncing";
    if (this.localDirty || s.unsent || s.sentIds.size > 0 || s.inflight.size > 0 || s.failedIds.size > 0 || s.purging.size > 0) {
      return "syncing";
    }
    return "synced";
  }

  private updateStatus(): void {
    const next = this.computeStatus();
    if (next === this._status) return;
    this._status = next;
    for (const cb of [...this.listeners]) {
      try {
        cb(next);
      } catch (e) {
        logError(e);
      }
    }
  }

  /* ---------------- connection management ---------------- */

  private readonly onOnline = () => {
    if (!this.running || this.updateRequired) return;
    this.attempts = 0;
    if (!this.session) {
      this.clearReconnect();
      void this.connect();
    }
  };

  private readonly onOffline = () => {
    if (!this.running) return;
    if (this.session) this.dropSession(this.session, "offline");
    this.updateStatus();
  };

  /** Immediately pushes any debounced local edits if currently connected in live mode. */
  flushNow(): void {
    const s = this.session;
    if (s && !s.dead && s.phase === "live" && s.fullPushDone && (this.localDirty || s.flushTimer !== null)) {
      this.triggerImmediateFlush(s);
    }
  }

  private readonly onPageHide = () => {
    if (!this.running) return;
    this.flushNow();
  };

  private readonly onVisibility = () => {
    if (!this.running || !hasDocument()) return;
    const s = this.session;
    if (document.visibilityState === "hidden") {
      this.flushNow();
      return;
    }
    if (document.visibilityState !== "visible") return;
    if (!s) {
      if (this.authFailed || this.applyStuck || this.updateRequired) return;
      this.clearReconnect();
      void this.connect();
    } else if (s.ws.readyState === WebSocket.OPEN) {
      // Probe liveness after a possibly long background suspension (skip if we heard from the server recently).
      const now = Date.now();
      if (now - s.lastRecvAt >= this.pingIntervalMs) {
        s.lastPingAt = now;
        if (s.awaitingPongSince === null) s.awaitingPongSince = now;
        this.rawSend(s, PING_FRAME);
      }
    }
  };

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private scheduleReconnect(): void {
    if (!this.running || this.session) return;
    this.clearReconnect();
    if (this.updateRequired) {
      this.updateStatus();
      return;
    }
    let delay: number;
    if (this.authFailed || this.applyStuck) {
      delay = Math.min(this.authBackoffMax, this.authBackoffBase * 2 ** Math.min(this.authAttempts, 20));
      this.authAttempts++;
    } else {
      delay = Math.min(this.backoffMax, this.backoffBase * 2 ** Math.min(this.attempts, 20));
    }
    this.attempts++;
    delay = delay / 2 + Math.random() * (delay / 2); // jitter in [delay/2, delay)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.updateStatus();
  }

  private async connect(): Promise<void> {
    if (!this.running || this.session || this.connecting) return;
    if (isOffline()) {
      this.scheduleReconnect();
      return;
    }
    this.connecting = true;
    const runId = this.runId;
    let afterSeq: number;
    let syncedOnce: boolean;
    let pendingPurges: string[];
    try {
      const meta = await this.vault.db.getMeta();
      afterSeq = Math.max(meta.lastSeenSeq || 0, this.committedSeq);
      syncedOnce = !!meta.syncedOnce;
      pendingPurges = meta.pendingPurges ?? [];
      for (const id of meta.taintedDocs ?? []) this.tainted.add(id);
    } catch (e) {
      logError(e);
      this.connecting = false;
      if (this.runId === runId) this.scheduleReconnect();
      return;
    }
    this.connecting = false;
    if (!this.running || this.runId !== runId || this.session) return;
    this.committedSeq = Math.max(this.committedSeq, afterSeq);
    this.persistedSeq = Math.max(this.persistedSeq, afterSeq);

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      logError(e);
      this.scheduleReconnect();
      return;
    }
    const now = Date.now();
    const s: Session = {
      id: ++this.sessionCounter,
      ws,
      dead: false,
      phase: "open",
      createdAt: now,
      lastRecvAt: now,
      lastPingAt: now,
      awaitingPongSince: null,
      authHead: 0,
      afterSeq,
      fullPushDone: syncedOnce,
      queue: Promise.resolve(),
      inflight: new Map(),
      msgCounter: 0,
      slotWaiters: [],
      sentIds: new Set(),
      failedIds: new Set(),
      ackedIds: new Set(),
      deleteRetryTimer: null,
      deleteRetries: 0,
      needFullPush: false,
      fullPushRunning: false,
      flushing: false,
      flushAgain: false,
      flushTimer: null,
      flushFirstAt: null,
      unsent: false,
      compacting: new Set(),
      compactOrder: [],
      docRows: new Map(),
      docMaxSeq: new Map(),
      purging: new Set(),
      pendingPurges,
      tokens: RATE_BURST,
      tokensAt: now,
    };
    this.session = s;
    this.updateStatus();

    ws.addEventListener("open", () => {
      if (s.dead) return;
      this.send(s, {
        t: "auth",
        authToken: this.keys.authToken,
        protocolVersion: this.protocolVersion,
        ...(this.appBuild ? { appBuild: this.appBuild } : {}),
      });
    });
    ws.addEventListener("message", (ev: MessageEvent) => this.onMessage(s, ev.data));
    ws.addEventListener("close", (ev: CloseEvent) => {
      if (s.dead) return;
      if (ev.code === CLOSE_AUTH_FAILED) this.authFailed = true;
      if (ev.code === CLOSE_UPDATE_REQUIRED) {
        const already = this.updateRequired;
        this.updateRequired = true;
        if (!already) this.onVersion?.({ updateRequired: true });
      }
      this.dropSession(s, `closed ${ev.code}`);
    });
    ws.addEventListener("error", () => {
      if (s.dead) return;
      this.dropSession(s, "socket error");
    });
  }

  /** Session ended unexpectedly (or by network state): mark dead and schedule a reconnect. */
  private dropSession(s: Session, reason: string): void {
    if (s.dead) return;
    this.killSession(s, 1000, reason);
    if (this.session === s) this.session = null;
    this.scheduleReconnect();
    this.updateStatus();
  }

  private killSession(s: Session, code: number, reason: string): void {
    if (s.dead) return;
    s.dead = true;
    if (s.flushTimer) clearTimeout(s.flushTimer);
    s.flushTimer = null;
    s.flushFirstAt = null;
    if (s.deleteRetryTimer) clearTimeout(s.deleteRetryTimer);
    s.deleteRetryTimer = null;
    for (const f of s.inflight.values()) f.settle(false);
    s.inflight.clear();
    this.wakeSlots(s);
    try {
      if (s.ws.readyState === WebSocket.OPEN || s.ws.readyState === WebSocket.CONNECTING) s.ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  private tick(): void {
    const s = this.session;
    if (!s || s.dead) return;
    const now = Date.now();
    if (s.phase === "open" && now - s.createdAt > CONNECT_TIMEOUT_MS) {
      this.dropSession(s, "connect timeout");
      return;
    }
    if (s.ws.readyState !== WebSocket.OPEN) return;
    // Only treat the socket as dead if an actual ping went unanswered: background tab timer throttling
    // (e.g. Chrome's 60s intensive throttling) delays tick() without the WebSocket itself being dead.
    if (s.awaitingPongSince !== null && now - s.awaitingPongSince > this.deadAfterMs) {
      console.warn("[foxpad/sync] ping timed out; reconnecting");
      this.dropSession(s, "dead socket");
      return;
    }
    if (now - s.lastPingAt >= this.pingIntervalMs) {
      s.lastPingAt = now;
      if (s.awaitingPongSince === null) s.awaitingPongSince = now;
      this.rawSend(s, PING_FRAME); // exact frame → answered by the runtime's auto-response
    }
  }

  /* ---------------- sending ---------------- */

  private rawSend(s: Session, frame: string): boolean {
    if (s.dead || s.ws.readyState !== WebSocket.OPEN) return false;
    try {
      s.ws.send(frame);
      return true;
    } catch (e) {
      logError(e);
      return false;
    }
  }

  private send(s: Session, msg: ClientMsg): boolean {
    this.refill(s);
    s.tokens -= 1;
    return this.rawSend(s, JSON.stringify(msg));
  }

  private refill(s: Session): void {
    const now = Date.now();
    s.tokens = Math.min(RATE_BURST, s.tokens + ((now - s.tokensAt) / 1000) * RATE_PER_SEC);
    s.tokensAt = now;
  }

  /** Waits for a rate-limit token. */
  private async takeToken(s: Session): Promise<void> {
    for (;;) {
      if (s.dead) return;
      this.refill(s);
      if (s.tokens >= 1) return;
      await sleep(Math.ceil(((1 - s.tokens) / RATE_PER_SEC) * 1000));
    }
  }

  private async slot(s: Session): Promise<void> {
    while (!s.dead && s.inflight.size >= PUSH_WINDOW) {
      await new Promise<void>((r) => s.slotWaiters.push(r));
    }
  }

  private wakeSlots(s: Session): void {
    const w = s.slotWaiters;
    s.slotWaiters = [];
    w.forEach((f) => f());
  }

  /**
   * Encrypts and pushes one update. Resolves (after sending) to `acked`, the ack outcome:
   * true = acked, false = rejected / session died / too large.
   */
  private async push(
    s: Session,
    docId: string,
    plaintext: Uint8Array,
    ids: number[],
  ): Promise<{ acked: Promise<boolean> }> {
    // Never re-upload a purged doc; its outbox records are being deleted anyway.
    if (this.vault.isPurged(docId)) return { acked: Promise.resolve(true) };
    const env = await encryptUpdate(this.keys, docId, plaintext);
    if (env.byteLength > MAX_PAYLOAD_BYTES) {
      console.error(`[foxpad/sync] update for ${docId} too large to sync (${env.byteLength} bytes)`);
      return { acked: Promise.resolve(false) };
    }
    const payload = toBase64Url(env);
    await this.slot(s);
    await this.takeToken(s);
    if (s.dead) return { acked: Promise.resolve(false) };
    if (this.vault.isPurged(docId)) return { acked: Promise.resolve(true) }; // purged while encrypting
    const clientMsgId = `${s.id}.${++s.msgCounter}`;
    const acked = new Promise<boolean>((resolve) => {
      s.inflight.set(clientMsgId, { docId, ids, settle: resolve });
    });
    if (!this.send(s, { t: "push", clientMsgId, docId, payload })) {
      s.inflight.get(clientMsgId)?.settle(false);
      s.inflight.delete(clientMsgId);
    }
    return { acked };
  }

  /* ---------------- receiving ---------------- */

  private onMessage(s: Session, data: unknown): void {
    if (s.dead) return;
    s.lastRecvAt = Date.now();
    s.awaitingPongSince = null;
    if (typeof data !== "string") return;
    let msg: ServerMsg;
    try {
      msg = JSON.parse(data) as ServerMsg;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || msg.t === "pong") return;
    // Start decryption eagerly (in parallel); results are consumed in order by the queue.
    let dec: Promise<Decrypted> | null = null;
    if (msg.t === "update") {
      const m = msg;
      dec = (async () => decryptUpdate(this.keys, m.docId, fromBase64Url(m.payload)))().then(
        (bytes): Decrypted => ({ ok: true, bytes }),
        (error: unknown): Decrypted => ({ ok: false, error }),
      );
    }
    s.queue = s.queue
      .then(() => (s.dead ? undefined : this.handle(s, msg, dec)))
      .catch((e) => {
        logError(e);
        this.dropSession(s, "handler error");
      });
  }

  private async handle(s: Session, msg: ServerMsg, dec: Promise<Decrypted> | null): Promise<void> {
    switch (msg.t) {
      case "auth_ok":
        this.authFailed = false;
        this.authAttempts = 0;
        s.authHead = msg.headSeq;
        s.phase = "catchup";
        this.onVersion?.({
          protocolVersion: msg.protocolVersion,
          minProtocolVersion: msg.minProtocolVersion,
          appBuild: msg.appBuild,
        });
        // Before the pull, so the relay doesn't stream rows it's about to delete.
        for (const docId of s.pendingPurges) this.sendPurge(s, docId);
        this.updateStatus();
        // If already caught up and no purges are pending, skip the empty pull round-trip: the DO marks this
        // socket authenticated synchronously with sending auth_ok, so any newer writes are broadcast live.
        if (s.pendingPurges.length === 0 && msg.headSeq === s.afterSeq) {
          await this.handlePullDone(s, msg.headSeq);
          return;
        }
        this.send(s, { t: "pull", afterSeq: s.afterSeq });
        return;
      case "auth_err":
        if (msg.code === "update_required") {
          console.warn("[foxpad/sync] client update required (min protocol:", msg.minProtocolVersion, ")");
          this.updateRequired = true;
          this.onVersion?.({
            minProtocolVersion: msg.minProtocolVersion,
            appBuild: msg.appBuild,
            updateRequired: true,
          });
          this.dropSession(s, "update required");
          return;
        }
        console.error("[foxpad/sync] auth failed:", msg.reason);
        this.authFailed = true;
        this.dropSession(s, "auth failed");
        return;
      case "update":
        await this.handleUpdate(s, msg, dec!);
        return;
      case "pull_done":
        await this.handlePullDone(s, msg.headSeq);
        return;
      case "ack":
        this.handleAck(s, msg);
        return;
      case "compacted":
        s.compacting.delete(msg.docId);
        removeFirst(s.compactOrder, msg.docId);
        s.docRows.set(msg.docId, msg.docRows);
        return;
      case "purged":
        await this.handlePurged(s, msg.docId);
        return;
      case "error":
        this.handleError(s, msg);
        return;
    }
  }

  private async handleUpdate(s: Session, msg: Extract<ServerMsg, { t: "update" }>, dec: Promise<Decrypted>) {
    const r = await dec;
    if (s.dead) return;
    const invalid = !r.ok ? r.error : invalidUpdate(r.bytes);
    if (this.vault.isPurged(msg.docId)) {
      // A row of a doc purged earlier (pushed late by a device that was offline): don't apply it, delete it again.
      this.sendPurge(s, msg.docId);
    } else if (invalid !== null) {
      console.error(`[foxpad/sync] skipping undecryptable/invalid update seq=${msg.seq} doc=${msg.docId}`, invalid);
      // Persist the taint before lastSeenSeq can move past this row.
      await this.taint(msg.docId);
    } else if (r.ok) {
      try {
        await this.vault.applyRemoteUpdate(msg.docId, r.bytes);
        this.applyFailures.delete(msg.seq);
        if (this.applyStuck) {
          this.applyStuck = false;
          this.updateStatus();
        }
      } catch (e) {
        const n = (this.applyFailures.get(msg.seq) ?? 0) + 1;
        this.applyFailures.set(msg.seq, n);
        if (n >= MAX_APPLY_ATTEMPTS) {
          // Never skip a valid row (compaction could then delete it): pause with a long backoff instead.
          console.error(`[foxpad/sync] can't store update seq=${msg.seq} doc=${msg.docId}; pausing sync`, e);
          this.applyStuck = true;
        }
        throw e; // drop the session; the row is pulled again on reconnect
      }
    }
    if (s.dead) return;
    s.docRows.set(msg.docId, msg.docRows);
    s.docMaxSeq.set(msg.docId, Math.max(s.docMaxSeq.get(msg.docId) ?? 0, msg.seq));
    if (s.phase === "live" || msg.seq <= s.authHead) this.commit(msg.seq);
    this.maybeCompact(s, msg.docId);
  }

  /* ---------------- purges ---------------- */

  /** Asks the relay to delete every row of docId (at most one request in flight per doc and session). */
  private sendPurge(s: Session, docId: string): void {
    if (s.dead || s.purging.has(docId)) return;
    s.purging.add(docId);
    if (!this.send(s, { t: "purge", docId })) s.purging.delete(docId);
    this.updateStatus();
  }

  private async handlePurged(s: Session, docId: string): Promise<void> {
    s.purging.delete(docId);
    s.docRows.delete(docId);
    this.updateStatus();
    await this.vault.purgeSettled(docId); // the Vault adds the id to pendingPurges; remove it only after that
    await this.forgetPendingPurge(docId);
  }

  private async forgetPendingPurge(docId: string): Promise<void> {
    try {
      await this.vault.db.updateMeta((cur) => {
        const list = cur.pendingPurges ?? [];
        if (!list.includes(docId)) return {};
        const rest = list.filter((x) => x !== docId);
        return { pendingPurges: rest.length ? rest : undefined };
      });
    } catch (e) {
      logError(e); // sent again on the next connection; purging is idempotent
    }
  }

  private async handlePullDone(s: Session, headSeq: number): Promise<void> {
    if (headSeq < s.afterSeq) {
      // The relay has fewer rows than we have seen: its storage was reset. Re-seed it with our full state.
      console.warn(`[foxpad/sync] relay head ${headSeq} < lastSeenSeq ${s.afterSeq}; re-uploading local state`);
      this.committedSeq = headSeq;
      this.persistedSeq = -1;
      s.fullPushDone = false;
      await this.vault.db.setMeta({ syncedOnce: false });
      void this.persistSeq();
    }
    this.commit(headSeq);
    s.phase = "live";
    this.attempts = 0;
    this.updateStatus();
    for (const docId of s.docRows.keys()) this.maybeCompact(s, docId);
    if (!s.fullPushDone || s.needFullPush) {
      s.fullPushDone = false;
      void this.fullPush(s).catch((e) => {
        logError(e);
        this.dropSession(s, "full push failed");
      });
    } else {
      this.scheduleFlush(s, 0);
    }
  }

  private async taint(docId: string): Promise<void> {
    if (this.tainted.has(docId)) return;
    this.tainted.add(docId);
    const meta = await this.vault.db.getMeta();
    const list = new Set(meta.taintedDocs ?? []);
    list.add(docId);
    await this.vault.db.setMeta({ taintedDocs: [...list] });
  }

  /** Doc ids this device will never compact (skipped rows). */
  get taintedDocs(): ReadonlySet<string> {
    return this.tainted;
  }

  private handleAck(s: Session, msg: Extract<ServerMsg, { t: "ack" }>): void {
    if (this.quotaExceeded) {
      this.quotaExceeded = false;
      this.updateStatus();
    }
    const f = s.inflight.get(msg.clientMsgId);
    if (!f) return;
    s.inflight.delete(msg.clientMsgId);
    this.wakeSlots(s);
    // Live mode only (we push after pull_done): all rows < msg.seq were already handled (see header comment).
    this.commit(msg.seq);
    s.docRows.set(f.docId, msg.docRows);
    s.docMaxSeq.set(f.docId, Math.max(s.docMaxSeq.get(f.docId) ?? 0, msg.seq));
    f.settle(true);
    this.maybeCompact(s, f.docId);
  }

  private handleError(s: Session, msg: Extract<ServerMsg, { t: "error" }>): void {
    if (msg.op === "purge") {
      console.error(`[foxpad/sync] purge of ${msg.docId ?? "?"} rejected: ${msg.message}`);
      if (msg.docId) {
        s.purging.delete(msg.docId);
        // Retrying a rejected purge can't succeed (invalid id / the catalog).
        void this.forgetPendingPurge(msg.docId);
      }
      this.updateStatus();
      return;
    }
    if (msg.clientMsgId) {
      const f = s.inflight.get(msg.clientMsgId);
      if (!f) return;
      console.error(`[foxpad/sync] push rejected for ${f.docId}: ${msg.message}`);
      if (msg.message === "quota_exceeded" && !this.quotaExceeded) {
        // Server storage quota for this vault is full: surface it instead of looking "syncing" forever.
        this.quotaExceeded = true;
        this.updateStatus();
      }
      s.inflight.delete(msg.clientMsgId);
      this.wakeSlots(s);
      f.settle(false);
      return;
    }
    // Compact errors carry no id; compacts are answered in order.
    const docId = s.compactOrder.shift();
    if (docId !== undefined) {
      s.compacting.delete(docId);
      console.warn(`[foxpad/sync] compact of ${docId} failed: ${msg.message}`);
    } else {
      console.error("[foxpad/sync] server error:", msg.message);
    }
  }

  /* ---------------- lastSeenSeq persistence ---------------- */

  private commit(seq: number): void {
    if (seq <= this.committedSeq) return;
    this.committedSeq = seq;
    void this.persistSeq();
  }

  /** Writes committedSeq to IDB; writes made while one is in flight are coalesced into the next. */
  private async persistSeq(): Promise<void> {
    if (this.persisting) return;
    this.persisting = true;
    try {
      while (this.persistedSeq !== this.committedSeq) {
        const target = this.committedSeq;
        await this.vault.db.setMeta({ lastSeenSeq: target });
        this.persistedSeq = target;
      }
    } catch (e) {
      logError(e);
    } finally {
      this.persisting = false;
    }
  }

  /* ---------------- pushing local state ---------------- */

  /** First sync of this vault on this device: upload the full state of every doc, then prune the outbox. */
  private async fullPush(s: Session): Promise<void> {
    s.fullPushRunning = true;
    try {
      do {
        s.needFullPush = false;
        await this.fullPushOnce(s);
      } while (s.needFullPush && !s.dead);
    } finally {
      s.fullPushRunning = false;
    }
    if (s.dead) return;
    s.fullPushDone = true;
    this.updateStatus();
    this.scheduleFlush(s, 0);
  }

  /** A local outbox write failed: the update only lives in doc state now, so re-upload full states. */
  private onOutboxLost(): void {
    const s = this.session;
    if (!s || s.dead) return;
    s.needFullPush = true;
    if (s.phase !== "live" || s.fullPushRunning) return; // picked up by the running/pending full push
    s.fullPushDone = false;
    this.updateStatus();
    void this.fullPush(s).catch((e) => {
      logError(e);
      this.dropSession(s, "full push failed");
    });
  }

  private async fullPushOnce(s: Session): Promise<void> {
    await this.vault.outboxIdle();
    if (s.dead) return;
    // Every outbox record with id <= maxId is contained in the states encoded below (records are written after the
    // update is applied to the doc). Records written later (edits during the upload) are kept and flushed normally.
    const before = await this.vault.db.listOutbox();
    const maxId = before.reduce((m, r) => Math.max(m, r.id), 0);
    const acks: Promise<boolean>[] = [];
    for (const docId of this.vault.allDocIds()) {
      if (s.dead) return;
      const state = await this.vault.encodeDocState(docId);
      if (state.byteLength <= 2) continue; // empty doc
      acks.push((await this.push(s, docId, state, [])).acked);
    }
    const ok = (await Promise.all(acks)).every(Boolean);
    if (s.dead) return;
    if (ok) {
      // The relay has everything now; pruning the (redundant) outbox records may still fail locally.
      if (!s.needFullPush) await this.vault.db.setMeta({ syncedOnce: true });
      const ids = (await this.vault.db.listOutbox()).filter((r) => r.id <= maxId).map((r) => r.id);
      try {
        await this.vault.db.deleteOutbox(ids);
      } catch (e) {
        logError(e);
        for (const id of ids) s.ackedIds.add(id);
        this.scheduleDeleteRetry(s);
      }
    } else {
      console.error("[foxpad/sync] initial upload incomplete; will retry on next connection");
    }
  }

  /** Retries deleting acked-but-undeleted outbox records with exponential backoff. */
  private scheduleDeleteRetry(s: Session): void {
    if (s.dead || s.deleteRetryTimer || s.ackedIds.size === 0) return;
    const delay = Math.min(DELETE_RETRY_MAX_MS, DELETE_RETRY_BASE_MS * 2 ** Math.min(s.deleteRetries, 10));
    s.deleteRetries++;
    s.deleteRetryTimer = setTimeout(() => {
      s.deleteRetryTimer = null;
      if (s.dead) return;
      const ids = [...s.ackedIds];
      void this.vault.db.deleteOutbox(ids).then(
        () => {
          for (const id of ids) s.ackedIds.delete(id);
          s.deleteRetries = 0;
          this.updateStatus();
          this.scheduleDeleteRetry(s);
        },
        (e) => {
          logError(e);
          this.scheduleDeleteRetry(s);
        },
      );
    }, delay);
  }

  private onLocalUpdate(): void {
    const s = this.session;
    this.localDirty = true;
    this.updateStatus();
    if (s && s.phase === "live" && s.fullPushDone) this.scheduleDebouncedFlush(s);
  }

  private scheduleDebouncedFlush(s: Session): void {
    if (s.dead) return;
    const now = Date.now();
    if (s.flushFirstAt === null) s.flushFirstAt = now;
    const maxRemaining = Math.max(0, this.flushMaxWaitMs - (now - s.flushFirstAt));
    const delay = Math.min(this.flushDebounceMs, maxRemaining);
    if (s.flushTimer) clearTimeout(s.flushTimer);
    s.flushTimer = setTimeout(() => {
      s.flushTimer = null;
      s.flushFirstAt = null;
      void this.flush(s).catch((e) => {
        logError(e);
        this.dropSession(s, "flush failed");
      });
    }, delay);
  }

  private scheduleFlush(s: Session, delay: number): void {
    if (s.dead || s.flushTimer) return;
    s.flushTimer = setTimeout(() => {
      s.flushTimer = null;
      s.flushFirstAt = null;
      void this.flush(s).catch((e) => {
        logError(e);
        this.dropSession(s, "flush failed");
      });
    }, delay);
  }

  private triggerImmediateFlush(s: Session): void {
    if (s.dead) return;
    if (s.flushTimer) {
      clearTimeout(s.flushTimer);
      s.flushTimer = null;
    }
    s.flushFirstAt = null;
    if (s.flushing) {
      s.flushAgain = true;
      return;
    }
    void this.flush(s).catch((e) => {
      logError(e);
      this.dropSession(s, "flush failed");
    });
  }

  private async flush(s: Session): Promise<void> {
    if (s.dead || s.phase !== "live" || !s.fullPushDone) return;
    if (s.flushing) {
      s.flushAgain = true;
      return;
    }
    s.flushing = true;
    try {
      do {
        s.flushAgain = false;
        await this.vault.outboxIdle();
        if (s.dead) return;
        // Every edit whose onLocalUpdate fired before listOutbox() is already in IDB; clear dirty & any
        // pending timer that only covered those edits so new edits during push get a fresh debounce window.
        if (this.session === s) this.localDirty = false;
        if (s.flushTimer) {
          clearTimeout(s.flushTimer);
          s.flushTimer = null;
        }
        s.flushFirstAt = null;
        const recs = (await this.vault.db.listOutbox()).filter(
          (r) => !s.sentIds.has(r.id) && !s.failedIds.has(r.id) && !s.ackedIds.has(r.id),
        );
        s.unsent = recs.length > 0;
        this.updateStatus();
        if (recs.length === 0) break;
        for (const group of groupRecords(recs)) {
          if (s.dead) return;
          const ids = group.map((r) => r.id);
          for (const id of ids) s.sentIds.add(id);
          const update = group.length === 1 ? group[0].update : Y.mergeUpdates(group.map((r) => r.update));
          const { acked } = await this.push(s, group[0].docId, update, ids);
          void acked.then((ok) => this.afterPush(s, ids, ok));
        }
        s.unsent = false;
        this.updateStatus();
      } while (s.flushAgain && !s.dead);
    } finally {
      s.flushing = false;
    }
  }

  private async afterPush(s: Session, ids: number[], ok: boolean): Promise<void> {
    if (ok) {
      try {
        await this.vault.db.deleteOutbox(ids);
      } catch (e) {
        // Keep the records (they're the crash-safety log until doc state is saved) but don't re-push them.
        logError(e);
        for (const id of ids) s.ackedIds.add(id);
        this.scheduleDeleteRetry(s);
      }
    } else if (!s.dead) {
      for (const id of ids) s.failedIds.add(id);
    }
    for (const id of ids) s.sentIds.delete(id);
    this.updateStatus();
  }

  /* ---------------- compaction ---------------- */

  private maybeCompact(s: Session, docId: string): void {
    if (s.dead || s.phase !== "live") return;
    if ((s.docRows.get(docId) ?? 0) <= COMPACT_THRESHOLD || s.compacting.has(docId)) return;
    // This device skipped a row of this doc: a snapshot from here would make the relay delete it.
    if (this.tainted.has(docId) || this.vault.isPurged(docId)) return;
    // Every row of docId with seq <= upToSeq has been applied (live mode, in-order processing), and the encoded state
    // below is taken after that, so the snapshot covers everything it replaces.
    const upToSeq = s.docMaxSeq.get(docId);
    if (!upToSeq) return;
    s.compacting.add(docId);
    void (async () => {
      const state = await this.vault.encodeDocState(docId);
      const env = await encryptUpdate(this.keys, docId, state);
      if (env.byteLength > MAX_PAYLOAD_BYTES) {
        console.error(`[foxpad/sync] snapshot of ${docId} too large to compact`);
        return; // keep `compacting` set: don't retry in this session
      }
      await this.takeToken(s);
      if (s.dead) return;
      s.compactOrder.push(docId);
      if (!this.send(s, { t: "compact", docId, upToSeq, payload: toBase64Url(env) })) {
        removeFirst(s.compactOrder, docId);
        s.compacting.delete(docId);
      }
    })().catch((e) => {
      logError(e);
      s.compacting.delete(docId);
    });
  }
}

/** Groups consecutive-by-doc outbox records (first-appearance order) into size-bounded batches. */
function groupRecords(recs: OutboxRecord[]): OutboxRecord[][] {
  const byDoc = new Map<string, OutboxRecord[][]>();
  const order: OutboxRecord[][] = [];
  const sizes = new Map<OutboxRecord[], number>();
  for (const r of recs) {
    let batches = byDoc.get(r.docId);
    if (!batches) byDoc.set(r.docId, (batches = []));
    let cur = batches[batches.length - 1];
    const size = sizes.get(cur!) ?? 0;
    if (!cur || size + r.update.byteLength > MAX_COALESCED_BYTES || cur.length >= MAX_IDS_PER_PUSH) {
      cur = [];
      batches.push(cur);
      order.push(cur);
    }
    cur.push(r);
    sizes.set(cur, (sizes.get(cur) ?? 0) + r.update.byteLength);
  }
  return order;
}

/** null if `bytes` is a structurally valid Yjs update, else the parse error. */
function invalidUpdate(bytes: Uint8Array): unknown {
  try {
    Y.decodeUpdate(bytes);
    return null;
  } catch (e) {
    return e ?? new Error("invalid update");
  }
}

function removeFirst<T>(arr: T[], v: T): void {
  const i = arr.indexOf(v);
  if (i >= 0) arr.splice(i, 1);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function logError(e: unknown): void {
  console.error("[foxpad/sync]", e);
}
