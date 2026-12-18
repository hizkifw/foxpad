import { DurableObject } from "cloudflare:workers";
import { CLOSE_UPDATE_REQUIRED, PROTOCOL_VERSION, type ClientMsg, type ServerMsg } from "../shared/protocol";
import { fromBase64Url, toBase64Url } from "../shared/base64";
import type { Env } from "./env";
import { sha256Hex, timingSafeEqualStr } from "./http";
import { getAppBuild, isClientVersionTooOld, minProtocolVersion } from "./version";

/**
 * One Durable Object per vault. Zero-knowledge relay: stores opaque E2EE envelopes in SQLite and
 * fans them out to the vault's other connected sockets. Never decrypts or parses payloads beyond
 * a cheap envelope shape check (version byte + minimum length).
 */

/** Max decoded payload size (bytes). */
export const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
/** Envelope = [0x01][12-byte IV][ciphertext][16-byte tag]  => at least 29 bytes. */
const MIN_ENVELOPE_BYTES = 1 + 12 + 16;
const ENVELOPE_VERSION = 0x01;
/** Max JSON frame size (base64url expansion of the max payload plus JSON overhead). */
const MAX_FRAME_CHARS = Math.ceil((MAX_PAYLOAD_BYTES * 4) / 3) + 1024;
/** Max frame size accepted before the socket is authenticated. */
const MAX_UNAUTHED_FRAME_CHARS = 4096;
/** Rows read from SQLite per pull batch. */
const PULL_BATCH_ROWS = 64;
/** Unauthenticated sockets are closed after this long (env AUTH_TIMEOUT_MS may override). */
const AUTH_TIMEOUT_MS = 15_000;
/** Concurrent authenticated sockets per vault (only the vault owner's devices can occupy these). */
export const MAX_AUTHED_SOCKETS = 64;
/**
 * Concurrent unauthenticated sockets per vault. Anyone who knows a vaultId can open these, so when the cap
 * is hit the OLDEST pending socket is evicted instead of refusing the newcomer: a flood can never lock the
 * owner out, it can at most delay an owner's handshake (which retries with backoff).
 */
export const MAX_UNAUTHED_SOCKETS = 16;
/**
 * Per-vault storage quota (sum of stored payload bytes / number of stored rows). Pushes that would exceed
 * either limit are rejected with `error{message:"quota_exceeded", clientMsgId}`. Compaction stays allowed
 * over quota as long as it does not grow storage, so a full vault can always shrink itself back.
 * Env VAULT_QUOTA_BYTES / VAULT_QUOTA_ROWS may override (tests).
 */
export const VAULT_QUOTA_BYTES = 200 * 1024 * 1024;
export const VAULT_QUOTA_ROWS = 200_000;
export const QUOTA_EXCEEDED = "quota_exceeded";
/** Per-socket rate limit: token bucket. */
const RATE_BUCKET = 1000;
const RATE_REFILL_PER_SEC = 100;

const DOC_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const B64URL_RE = /^[A-Za-z0-9_-]*$/;
const AUTH_HASH_KEY = "auth_hash";
/** meta key holding running storage totals ("<bytes>:<rows>", kept in step with `updates` inside the same transaction). */
const USAGE_KEY = "usage";
/** Legacy split usage keys (still read on existing vaults for backwards compatibility). */
const USAGE_BYTES_KEY = "usage_bytes";
const USAGE_ROWS_KEY = "usage_rows";
/**
 * Highest seq ever assigned, recorded when a purge deletes rows. `headSeq` is max(MAX(seq), this): a purge that
 * removes the newest rows must not make the head go backwards (clients would take that for a storage reset).
 */
const SEQ_FLOOR_KEY = "seq_floor";
/** Doc id of the vault catalog; never purgeable. */
const CATALOG_DOC_ID = "catalog";

/** WebSocket close codes used by the server. */
export const CLOSE_AUTH_FAILED = 4001;
export const CLOSE_AUTH_TIMEOUT = 4002;
export const CLOSE_RATE_LIMITED = 4008;
export const CLOSE_TOO_MANY = 4009;
export { CLOSE_UPDATE_REQUIRED };

interface Attachment {
  authed: boolean;
  connectedAt: number;
}

interface RateState {
  tokens: number;
  last: number;
}

type ValidPayload = { ok: true; bytes: Uint8Array } | { ok: false; message: string };

export class VaultSyncDO extends DurableObject<Env> {
  private sql: SqlStorage;
  /** In-memory only; resets on hibernation, which is acceptable for coarse rate limiting. */
  private rate = new WeakMap<WebSocket, RateState>();
  /** In-memory caches populated lazily and kept in step with writes; reset cleanly on hibernation. */
  private authHash: string | null = null;
  private cachedHeadSeq: number | null = null;
  private docRowCounts = new Map<string, number>();
  private usage: { bytes: number; rows: number };
  private readonly quotaBytes: number;
  private readonly quotaRows: number;
  private readonly authTimeoutMs: number;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`);
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, is_snapshot INTEGER NOT NULL DEFAULT 0, payload BLOB NOT NULL, created_at INTEGER NOT NULL)`,
    );
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_updates_doc_seq ON updates(doc_id, seq)`);
    this.quotaBytes = envInt(env.VAULT_QUOTA_BYTES, VAULT_QUOTA_BYTES);
    this.quotaRows = envInt(env.VAULT_QUOTA_ROWS, VAULT_QUOTA_ROWS);
    this.authTimeoutMs = envInt(env.AUTH_TIMEOUT_MS, AUTH_TIMEOUT_MS);
    this.usage = this.loadUsage();
    // Answered by the runtime without waking the DO. Exact string match only; other ping
    // spellings are handled in webSocketMessage.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket upgrade", { status: 426 });
    }
    const { authed, unauthed } = this.liveSockets();
    if (authed.length >= MAX_AUTHED_SOCKETS) {
      return new Response("too many connections", { status: 429 });
    }
    if (unauthed.length >= MAX_UNAUTHED_SOCKETS) {
      unauthed.sort((a, b) => this.attachment(a).connectedAt - this.attachment(b).connectedAt);
      for (const ws of unauthed.slice(0, unauthed.length - MAX_UNAUTHED_SOCKETS + 1)) {
        this.send(ws, { t: "auth_err", reason: "evicted: too many pending connections" });
        this.closeSocket(ws, CLOSE_TOO_MANY, "too many pending connections");
      }
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    const att: Attachment = { authed: false, connectedAt: Date.now() };
    server.serializeAttachment(att);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null) await this.ctx.storage.setAlarm(Date.now() + this.authTimeoutMs);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Close sockets that never authenticated. Driven purely by connectedAt, so traffic that never reaches
   * webSocketMessage (runtime auto-responded `{"t":"ping"}` frames) cannot keep a pending socket alive.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    let next = Infinity;
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (att.authed) continue;
      const deadline = att.connectedAt + this.authTimeoutMs;
      if (now >= deadline) {
        this.closeSocket(ws, CLOSE_AUTH_TIMEOUT, "auth timeout");
      } else {
        next = Math.min(next, deadline);
      }
    }
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = this.attachment(ws);

    if (typeof message !== "string") {
      this.send(ws, { t: "error", message: "binary frames not supported" });
      return;
    }
    if (message.length > (att.authed ? MAX_FRAME_CHARS : MAX_UNAUTHED_FRAME_CHARS)) {
      if (!att.authed) {
        this.send(ws, { t: "auth_err", reason: "frame too large" });
        this.closeSocket(ws, CLOSE_AUTH_FAILED, "unauthorized");
        await this.maybeCancelAuthAlarm(ws);
      } else {
        this.send(ws, { t: "error", message: "frame too large" });
      }
      return;
    }
    if (!this.takeToken(ws)) {
      this.send(ws, { t: "error", message: "rate limited" });
      this.closeSocket(ws, CLOSE_RATE_LIMITED, "rate limited");
      if (!att.authed) await this.maybeCancelAuthAlarm(ws);
      return;
    }

    let msg: ClientMsg;
    try {
      msg = JSON.parse(message) as ClientMsg;
    } catch {
      if (!att.authed) {
        this.send(ws, { t: "auth_err", reason: "malformed frame" });
        this.closeSocket(ws, CLOSE_AUTH_FAILED, "unauthorized");
        await this.maybeCancelAuthAlarm(ws);
      } else {
        this.send(ws, { t: "error", message: "malformed JSON" });
      }
      return;
    }
    if (typeof msg !== "object" || msg === null || typeof (msg as { t?: unknown }).t !== "string") {
      this.send(ws, { t: "error", message: "malformed message" });
      return;
    }

    if (msg.t === "ping") {
      this.send(ws, { t: "pong" });
      return;
    }

    if (msg.t === "auth") {
      await this.handleAuth(ws, att, msg);
      return;
    }

    if (!att.authed) {
      this.send(ws, { t: "auth_err", reason: "not authenticated" });
      this.closeSocket(ws, CLOSE_AUTH_FAILED, "unauthorized");
      await this.maybeCancelAuthAlarm(ws);
      return;
    }

    try {
      switch (msg.t) {
        case "pull":
          this.handlePull(ws, msg);
          return;
        case "push":
          this.handlePush(ws, msg);
          return;
        case "compact":
          this.handleCompact(ws, msg);
          return;
        case "purge":
          this.handlePurge(ws, msg);
          return;
        default:
          this.send(ws, { t: "error", message: "unknown message type" });
      }
    } catch (err) {
      console.error("vault-sync error", err);
      const clientMsgId =
        msg.t === "push" && typeof msg.clientMsgId === "string" ? msg.clientMsgId : undefined;
      this.send(ws, { t: "error", message: "internal error", ...(clientMsgId ? { clientMsgId } : {}) });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const wasUnauthed = !this.attachment(ws).authed;
    this.closeSocket(ws, code === 1005 || code === 1006 ? 1000 : code, reason);
    if (wasUnauthed) await this.maybeCancelAuthAlarm(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const wasUnauthed = !this.attachment(ws).authed;
    this.closeSocket(ws, 1011, "error");
    if (wasUnauthed) await this.maybeCancelAuthAlarm(ws);
  }

  /* ---------------- handlers ---------------- */

  private async handleAuth(ws: WebSocket, att: Attachment, msg: Extract<ClientMsg, { t: "auth" }>) {
    const minProto = minProtocolVersion(this.env);
    if (isClientVersionTooOld(msg.protocolVersion, this.env)) {
      const appBuild = await getAppBuild(this.env);
      this.send(ws, {
        t: "auth_err",
        reason: "update_required",
        code: "update_required",
        minProtocolVersion: minProto,
        ...(appBuild ? { appBuild } : {}),
      });
      this.closeSocket(ws, CLOSE_UPDATE_REQUIRED, "update required");
      await this.maybeCancelAuthAlarm(ws);
      return;
    }
    const token = msg.authToken;
    if (typeof token !== "string" || token.length < 16 || token.length > 512) {
      this.send(ws, { t: "auth_err", reason: "invalid token" });
      this.closeSocket(ws, CLOSE_AUTH_FAILED, "unauthorized");
      await this.maybeCancelAuthAlarm(ws);
      return;
    }
    const [hash, appBuild] = await Promise.all([sha256Hex(token), getAppBuild(this.env)]);
    // Synchronous from here through sending auth_ok: first-auth-wins is race-free within the DO,
    // and no broadcast can arrive on this socket before auth_ok.
    let stored = this.authHash;
    if (stored === null) {
      const existing = this.sql
        .exec<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, AUTH_HASH_KEY)
        .toArray()[0];
      if (existing) {
        stored = existing.value;
      } else {
        this.sql.exec(`INSERT INTO meta (key, value) VALUES (?, ?)`, AUTH_HASH_KEY, hash);
        stored = hash;
      }
      this.authHash = stored;
    }
    if (!timingSafeEqualStr(stored, hash)) {
      this.send(ws, { t: "auth_err", reason: "invalid token" });
      this.closeSocket(ws, CLOSE_AUTH_FAILED, "unauthorized");
      await this.maybeCancelAuthAlarm(ws);
      return;
    }
    const wasAuthed = att.authed;
    if (!wasAuthed) {
      if (this.liveSockets().authed.length >= MAX_AUTHED_SOCKETS) {
        this.send(ws, { t: "auth_err", reason: "too many connections" });
        this.closeSocket(ws, CLOSE_TOO_MANY, "too many connections");
        await this.maybeCancelAuthAlarm(ws);
        return;
      }
      att.authed = true;
      ws.serializeAttachment(att);
    }
    this.send(ws, {
      t: "auth_ok",
      headSeq: this.headSeq(),
      protocolVersion: PROTOCOL_VERSION,
      minProtocolVersion: minProto,
      ...(appBuild ? { appBuild } : {}),
    });
    if (!wasAuthed) await this.maybeCancelAuthAlarm();
  }

  private handlePull(ws: WebSocket, msg: Extract<ClientMsg, { t: "pull" }>) {
    const afterSeq = msg.afterSeq;
    if (typeof afterSeq !== "number" || !Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      this.send(ws, { t: "error", message: "invalid afterSeq" });
      return;
    }
    const head = this.headSeq();
    if (afterSeq >= head) {
      this.send(ws, { t: "pull_done", headSeq: head });
      return;
    }
    // Everything below is synchronous, so the snapshot of the table is consistent and no
    // push/compact can interleave. Only do a full GROUP BY scan on a full pull (afterSeq === 0);
    // incremental pulls look up docRows lazily (cached in memory) only for the docs actually returned.
    if (afterSeq === 0) {
      this.docRowCounts.clear();
      for (const r of this.sql.exec<{ doc_id: string; n: number }>(
        `SELECT doc_id, COUNT(*) AS n FROM updates GROUP BY doc_id`,
      )) {
        this.docRowCounts.set(r.doc_id, r.n);
      }
    }
    let cursor = afterSeq;
    for (;;) {
      const rows = this.sql
        .exec<{ seq: number; doc_id: string; is_snapshot: number; payload: ArrayBuffer }>(
          `SELECT seq, doc_id, is_snapshot, payload FROM updates WHERE seq > ? ORDER BY seq LIMIT ?`,
          cursor,
          PULL_BATCH_ROWS,
        )
        .toArray();
      for (const r of rows) {
        this.send(ws, {
          t: "update",
          seq: r.seq,
          docId: r.doc_id,
          payload: toBase64Url(new Uint8Array(r.payload)),
          isSnapshot: r.is_snapshot === 1,
          docRows: this.getDocRows(r.doc_id),
        });
        cursor = r.seq;
      }
      if (rows.length < PULL_BATCH_ROWS) break;
    }
    this.send(ws, { t: "pull_done", headSeq: head });
  }

  private handlePush(ws: WebSocket, msg: Extract<ClientMsg, { t: "push" }>) {
    const { clientMsgId, docId, payload } = msg;
    if (typeof clientMsgId !== "string" || clientMsgId.length < 1 || clientMsgId.length > 128) {
      this.send(ws, { t: "error", message: "invalid clientMsgId" });
      return;
    }
    if (!isValidDocId(docId)) {
      this.send(ws, { t: "error", message: "invalid docId", clientMsgId });
      return;
    }
    const p = validatePayload(payload);
    if (!p.ok) {
      this.send(ws, { t: "error", message: p.message, clientMsgId });
      return;
    }
    const size = p.bytes.byteLength;
    if (this.usage.bytes + size > this.quotaBytes || this.usage.rows + 1 > this.quotaRows) {
      this.send(ws, { t: "error", message: QUOTA_EXCEEDED, clientMsgId });
      return;
    }
    const seq = this.ctx.storage.transactionSync(() => {
      const s = this.sql
        .exec<{ seq: number }>(
          `INSERT INTO updates (doc_id, is_snapshot, payload, created_at) VALUES (?, 0, ?, ?) RETURNING seq`,
          docId,
          p.bytes,
          Date.now(),
        )
        .one().seq;
      this.saveUsage({ bytes: this.usage.bytes + size, rows: this.usage.rows + 1 });
      return s;
    });
    this.cachedHeadSeq = seq;
    const prevDocRows = this.docRowCounts.get(docId);
    const docRows = prevDocRows !== undefined ? prevDocRows + 1 : this.getDocRows(docId);
    this.docRowCounts.set(docId, docRows);
    this.send(ws, { t: "ack", clientMsgId, seq, docRows });

    const frame = JSON.stringify({
      t: "update",
      seq,
      docId,
      payload,
      isSnapshot: false,
      docRows,
    } satisfies ServerMsg);
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      if (!this.attachment(other).authed) continue;
      try {
        other.send(frame);
      } catch {
        // socket closing; ignore
      }
    }
  }

  private handleCompact(ws: WebSocket, msg: Extract<ClientMsg, { t: "compact" }>) {
    const { docId, upToSeq, payload } = msg;
    if (!isValidDocId(docId)) {
      this.send(ws, { t: "error", message: "invalid docId" });
      return;
    }
    if (typeof upToSeq !== "number" || !Number.isSafeInteger(upToSeq) || upToSeq < 1) {
      this.send(ws, { t: "error", message: "invalid upToSeq" });
      return;
    }
    const p = validatePayload(payload);
    if (!p.ok) {
      this.send(ws, { t: "error", message: p.message });
      return;
    }
    const result = this.ctx.storage.transactionSync(() => {
      // Snap to the doc's newest row at or below upToSeq. Rows of this doc with seq <= upToSeq are
      // exactly the rows with seq <= effective, so the replaced set is identical, and the snapshot
      // can safely take that row's seq without colliding with another doc's row.
      const row = this.sql
        .exec<{ s: number | null }>(
          `SELECT MAX(seq) AS s FROM updates WHERE doc_id = ? AND seq <= ?`,
          docId,
          upToSeq,
        )
        .one();
      const effective = row.s;
      if (effective === null) return null;
      const removed = this.sql
        .exec<{ n: number; b: number }>(
          `SELECT COUNT(*) AS n, COALESCE(SUM(length(payload)), 0) AS b FROM updates WHERE doc_id = ? AND seq <= ?`,
          docId,
          effective,
        )
        .one();
      const size = p.bytes.byteLength;
      const next = { bytes: this.usage.bytes - removed.b + size, rows: this.usage.rows - removed.n + 1 };
      // Over quota, only compactions that do not grow storage are allowed.
      if (next.bytes > this.quotaBytes && size > removed.b) return QUOTA_EXCEEDED;
      this.sql.exec(`DELETE FROM updates WHERE doc_id = ? AND seq <= ?`, docId, effective);
      this.sql.exec(
        `INSERT INTO updates (seq, doc_id, is_snapshot, payload, created_at) VALUES (?, ?, 1, ?, ?)`,
        effective,
        docId,
        p.bytes,
        Date.now(),
      );
      this.saveUsage(next);
      return { effective, removedRows: removed.n };
    });
    if (result === null) {
      this.send(ws, { t: "error", message: "nothing to compact at or below upToSeq for docId" });
      return;
    }
    if (result === QUOTA_EXCEEDED) {
      this.send(ws, { t: "error", message: QUOTA_EXCEEDED });
      return;
    }
    const prevDocRows = this.docRowCounts.get(docId);
    const docRows =
      prevDocRows !== undefined ? Math.max(1, prevDocRows - result.removedRows + 1) : this.getDocRows(docId);
    this.docRowCounts.set(docId, docRows);
    this.send(ws, { t: "compacted", docId, upToSeq: result.effective, docRows });
  }

  /** Deletes every row of a purged doc and gives its storage back to the quota. */
  private handlePurge(ws: WebSocket, msg: Extract<ClientMsg, { t: "purge" }>) {
    const { docId } = msg;
    if (!isValidDocId(docId)) {
      this.send(ws, { t: "error", message: "invalid docId", op: "purge" });
      return;
    }
    if (docId === CATALOG_DOC_ID) {
      this.send(ws, { t: "error", message: "cannot purge catalog", op: "purge", docId });
      return;
    }
    const removedRows = this.ctx.storage.transactionSync(() => {
      const removed = this.sql
        .exec<{ n: number; b: number }>(
          `SELECT COUNT(*) AS n, COALESCE(SUM(length(payload)), 0) AS b FROM updates WHERE doc_id = ?`,
          docId,
        )
        .one();
      if (removed.n === 0) return 0;
      this.sql.exec(
        `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        SEQ_FLOOR_KEY,
        String(this.headSeq()),
      );
      this.sql.exec(`DELETE FROM updates WHERE doc_id = ?`, docId);
      this.saveUsage({ bytes: this.usage.bytes - removed.b, rows: this.usage.rows - removed.n });
      return removed.n;
    });
    this.docRowCounts.set(docId, 0);
    this.send(ws, { t: "purged", docId, removedRows });
  }

  /* ---------------- helpers ---------------- */

  /** Cancels the auth timeout alarm once no unauthenticated sockets remain (avoids spurious DO wakeups). */
  private async maybeCancelAuthAlarm(closing?: WebSocket): Promise<void> {
    for (const s of this.ctx.getWebSockets()) {
      if (s === closing || s.readyState !== WebSocket.OPEN) continue;
      if (!this.attachment(s).authed) return;
    }
    await this.ctx.storage.deleteAlarm();
  }

  /** Running storage totals; initialised once from the table for vaults created before tracking existed. */
  private loadUsage(): { bytes: number; rows: number } {
    const rows = this.sql
      .exec<{ key: string; value: string }>(
        `SELECT key, value FROM meta WHERE key IN (?, ?, ?)`,
        USAGE_KEY,
        USAGE_BYTES_KEY,
        USAGE_ROWS_KEY,
      )
      .toArray();
    const get = (k: string) => rows.find((r) => r.key === k)?.value;
    const packed = get(USAGE_KEY);
    if (packed !== undefined) {
      const [bStr, nStr] = packed.split(":");
      const b = Number(bStr);
      const n = Number(nStr);
      if (Number.isFinite(b) && Number.isFinite(n)) return { bytes: b, rows: n };
    }
    const b = get(USAGE_BYTES_KEY);
    const n = get(USAGE_ROWS_KEY);
    if (b !== undefined && n !== undefined) return { bytes: Number(b), rows: Number(n) };
    const t = this.sql
      .exec<{ n: number; b: number }>(`SELECT COUNT(*) AS n, COALESCE(SUM(length(payload)), 0) AS b FROM updates`)
      .one();
    const usage = { bytes: t.b, rows: t.n };
    this.saveUsage(usage);
    return usage;
  }

  private saveUsage(usage: { bytes: number; rows: number }): void {
    this.sql.exec(
      `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      USAGE_KEY,
      `${usage.bytes}:${usage.rows}`,
    );
    this.usage = usage;
  }

  /** Open sockets split by auth state (sockets we already closed are excluded). */
  private liveSockets(): { authed: WebSocket[]; unauthed: WebSocket[] } {
    const authed: WebSocket[] = [];
    const unauthed: WebSocket[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      (this.attachment(ws).authed ? authed : unauthed).push(ws);
    }
    return { authed, unauthed };
  }

  private headSeq(): number {
    if (this.cachedHeadSeq !== null) return this.cachedHeadSeq;
    const max = this.sql.exec<{ s: number | null }>(`SELECT MAX(seq) AS s FROM updates`).one().s ?? 0;
    const floor = this.sql.exec<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, SEQ_FLOOR_KEY).toArray()[0];
    this.cachedHeadSeq = Math.max(max, floor ? Number(floor.value) : 0);
    return this.cachedHeadSeq;
  }

  private getDocRows(docId: string): number {
    const cached = this.docRowCounts.get(docId);
    if (cached !== undefined) return cached;
    const n = this.countDocRows(docId);
    this.docRowCounts.set(docId, n);
    return n;
  }

  private countDocRows(docId: string): number {
    return this.sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM updates WHERE doc_id = ?`, docId)
      .one().n;
  }

  private attachment(ws: WebSocket): Attachment {
    const a = ws.deserializeAttachment() as Attachment | null;
    return a ?? { authed: false, connectedAt: 0 };
  }

  private send(ws: WebSocket, msg: ServerMsg) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // socket already closed
    }
  }

  private closeSocket(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  private takeToken(ws: WebSocket): boolean {
    const now = Date.now();
    let st = this.rate.get(ws);
    if (!st) {
      st = { tokens: RATE_BUCKET, last: now };
      this.rate.set(ws, st);
    }
    st.tokens = Math.min(RATE_BUCKET, st.tokens + ((now - st.last) / 1000) * RATE_REFILL_PER_SEC);
    st.last = now;
    if (st.tokens < 1) return false;
    st.tokens -= 1;
    return true;
  }
}

function envInt(value: string | undefined, fallback: number): number {
  const n = value === undefined ? NaN : Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function isValidDocId(docId: unknown): docId is string {
  return typeof docId === "string" && DOC_ID_RE.test(docId);
}

function validatePayload(payload: unknown): ValidPayload {
  if (typeof payload !== "string" || !B64URL_RE.test(payload)) {
    return { ok: false, message: "invalid payload encoding" };
  }
  if (payload.length > Math.ceil((MAX_PAYLOAD_BYTES * 4) / 3)) {
    return { ok: false, message: "payload too large" };
  }
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(payload);
  } catch {
    return { ok: false, message: "invalid payload encoding" };
  }
  if (bytes.byteLength > MAX_PAYLOAD_BYTES) return { ok: false, message: "payload too large" };
  if (bytes.byteLength < MIN_ENVELOPE_BYTES || bytes[0] !== ENVELOPE_VERSION) {
    return { ok: false, message: "invalid envelope" };
  }
  return { ok: true, bytes };
}
