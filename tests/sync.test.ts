/**
 * Integration tests for the Worker + VaultSyncDO + publishing, running the real Worker in workerd
 * via wrangler's `unstable_startWorker` (tests/fixtures/wrangler.test.jsonc). Uses Node's global
 * WebSocket and fetch.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { fromBase64Url, toBase64Url } from "../src/shared/base64";
import type { ServerMsg } from "../src/shared/protocol";

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;

let worker: Worker;
let base: URL;

beforeAll(async () => {
  worker = await unstable_startWorker({
    config: fileURLToPath(new URL("./fixtures/wrangler.test.jsonc", import.meta.url)),
    dev: {
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      persist: false,
      watch: false,
      logLevel: "warn",
    },
  });
  base = await worker.url;
}, 60_000);

afterAll(async () => {
  await worker?.dispose();
});

/* ---------------- helpers ---------------- */

const rand = (n = 16) => toBase64Url(crypto.getRandomValues(new Uint8Array(n)));
const newVaultId = () => rand(18); // 24 chars
const newToken = () => rand(32);

function envelope(size = 64): Uint8Array {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(size, i + 65536)));
  b[0] = 0x01;
  return b;
}

class Client {
  readonly msgs: ServerMsg[] = [];
  private waiters: Array<() => void> = [];
  closed: { code: number; reason: string } | null = null;

  constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      this.msgs.push(JSON.parse(String(e.data)) as ServerMsg);
      this.wake();
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
      this.wake();
    });
  }

  private wake() {
    const w = this.waiters;
    this.waiters = [];
    w.forEach((f) => f());
  }

  send(msg: unknown) {
    this.ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
  }

  /** Remove and return the first message matching pred, waiting up to timeout. */
  async next<T extends ServerMsg["t"]>(
    t: T,
    pred: (m: Extract<ServerMsg, { t: T }>) => boolean = () => true,
    timeout = 5000,
  ): Promise<Extract<ServerMsg, { t: T }>> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const i = this.msgs.findIndex((m) => m.t === t && pred(m as Extract<ServerMsg, { t: T }>));
      if (i >= 0) return this.msgs.splice(i, 1)[0] as Extract<ServerMsg, { t: T }>;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout waiting for ${t}; have ${JSON.stringify(this.msgs.map((m) => m.t))}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async waitClose(timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (!this.closed && Date.now() < deadline) {
      await new Promise<void>((r) => {
        const timer = setTimeout(r, deadline - Date.now());
        this.waiters.push(() => {
          clearTimeout(timer);
          r();
        });
      });
    }
    return this.closed;
  }

  /** Pull and collect all updates until pull_done. */
  async pull(afterSeq: number) {
    this.send({ t: "pull", afterSeq });
    const done = await this.next("pull_done");
    const updates = this.msgs.filter((m): m is Extract<ServerMsg, { t: "update" }> => m.t === "update");
    this.msgs.splice(0, this.msgs.length, ...this.msgs.filter((m) => m.t !== "update"));
    return { updates, headSeq: done.headSeq };
  }

  async push(docId: string, payload: Uint8Array | string, clientMsgId = rand(8)) {
    this.send({ t: "push", clientMsgId, docId, payload: typeof payload === "string" ? payload : toBase64Url(payload) });
    return clientMsgId;
  }

  close() {
    this.ws.close();
  }
}

async function connect(vaultId: string): Promise<Client> {
  const url = new URL(`/api/sync/${vaultId}`, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(url);
  const c = new Client(ws);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
  });
  return c;
}

async function connectAuthed(vaultId: string, token: string): Promise<{ c: Client; headSeq: number }> {
  const c = await connect(vaultId);
  c.send({ t: "auth", authToken: token });
  const ok = await c.next("auth_ok");
  return { c, headSeq: ok.headSeq };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------------- sync ---------------- */

describe("sync: routing", () => {
  it("requires websocket upgrade and a valid vault id", async () => {
    let r = await fetch(new URL(`/api/sync/${newVaultId()}`, base));
    expect(r.status).toBe(426);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    // undici's fetch refuses an Upgrade header, so dispatch through Miniflare directly.
    const r2 = await worker.fetch(new URL(`/api/sync/short`, base).toString(), { headers: { Upgrade: "websocket" } });
    expect(r2.status).toBe(400);
    const r3 = await worker.fetch(new URL(`/api/sync/${"a".repeat(65)}`, base).toString(), {
      headers: { Upgrade: "websocket" },
    });
    expect(r3.status).toBe(400);
  });

  it("serves assets for non-API paths", async () => {
    const r = await fetch(new URL("/", base));
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("APP_FIXTURE");
  });
});

describe("sync: auth", () => {
  it("first auth sets the hash; wrong token is rejected on a later connection", async () => {
    const vault = newVaultId();
    const token = newToken();
    const { c: a, headSeq } = await connectAuthed(vault, token);
    expect(headSeq).toBe(0);
    a.close();

    const b = await connect(vault);
    b.send({ t: "auth", authToken: newToken() });
    const err = await b.next("auth_err");
    expect(err.reason).toBeTruthy();
    expect((await b.waitClose())?.code).toBe(4001);

    // correct token still works
    const { c: c2 } = await connectAuthed(vault, token);
    c2.close();
  });

  it("rejects non-auth frames before auth with auth_err + 4001", async () => {
    const c = await connect(newVaultId());
    c.send({ t: "pull", afterSeq: 0 });
    await c.next("auth_err");
    expect((await c.waitClose())?.code).toBe(4001);
  });

  it("answers ping with pong (auto-response)", async () => {
    const c = await connect(newVaultId());
    c.send({ t: "ping" });
    await c.next("pong");
    c.close();
  });
});

describe("sync: push / broadcast / pull", () => {
  it("acks pushes with increasing seq and docRows", async () => {
    const { c } = await connectAuthed(newVaultId(), newToken());
    const ids = [await c.push("catalog", envelope()), await c.push("catalog", envelope())];
    const a1 = await c.next("ack", (m) => m.clientMsgId === ids[0]);
    const a2 = await c.next("ack", (m) => m.clientMsgId === ids[1]);
    expect(a1.seq).toBe(1);
    expect(a2.seq).toBe(2);
    expect(a1.docRows).toBe(1);
    expect(a2.docRows).toBe(2);
    c.close();
  });

  it("broadcasts to other sockets of the same vault but not to the sender or other vaults", async () => {
    const vault = newVaultId();
    const token = newToken();
    const { c: a } = await connectAuthed(vault, token);
    const { c: b } = await connectAuthed(vault, token);
    const { c: other } = await connectAuthed(newVaultId(), token);
    const unauthed = await connect(vault);

    const docId = crypto.randomUUID();
    const payload = envelope(100);
    const id = await a.push(docId, payload);
    const ack = await a.next("ack", (m) => m.clientMsgId === id);

    const upd = await b.next("update");
    expect(upd).toEqual({
      t: "update",
      seq: ack.seq,
      docId,
      payload: toBase64Url(payload),
      isSnapshot: false,
      docRows: 1,
    });
    await sleep(200);
    expect(a.msgs.filter((m) => m.t === "update")).toHaveLength(0);
    expect(other.msgs.filter((m) => m.t === "update")).toHaveLength(0);
    expect(unauthed.msgs).toHaveLength(0);
    [a, b, other, unauthed].forEach((c) => c.close());
  });

  it("pull catches up from 0 and from a middle seq, byte-identical payloads (zero plaintext)", async () => {
    const vault = newVaultId();
    const token = newToken();
    const { c } = await connectAuthed(vault, token);
    const docA = crypto.randomUUID();
    const pushed: Array<{ docId: string; bytes: Uint8Array; seq: number }> = [];
    for (let i = 0; i < 150; i++) {
      // > PULL_BATCH_ROWS to exercise batching
      const docId = i % 3 === 0 ? "catalog" : docA;
      const bytes = envelope(29 + (i % 50));
      const id = await c.push(docId, bytes);
      const ack = await c.next("ack", (m) => m.clientMsgId === id);
      pushed.push({ docId, bytes, seq: ack.seq });
    }
    c.close();

    const { c: d, headSeq } = await connectAuthed(vault, token);
    expect(headSeq).toBe(150);
    const all = await d.pull(0);
    expect(all.headSeq).toBe(150);
    expect(all.updates.map((u) => u.seq)).toEqual(pushed.map((p) => p.seq));
    all.updates.forEach((u, i) => {
      expect(u.docId).toBe(pushed[i].docId);
      expect(u.isSnapshot).toBe(false);
      expect(fromBase64Url(u.payload)).toEqual(pushed[i].bytes);
      expect(u.docRows).toBe(u.docId === "catalog" ? 50 : 100);
    });

    const mid = await d.pull(120);
    expect(mid.updates.map((u) => u.seq)).toEqual(pushed.filter((p) => p.seq > 120).map((p) => p.seq));
    for (const u of mid.updates) {
      expect(u.docRows).toBe(u.docId === "catalog" ? 50 : 100);
    }
    const none = await d.pull(150);
    expect(none.updates).toHaveLength(0);
    expect(none.headSeq).toBe(150);
    d.close();
  });
});

describe("sync: compaction", () => {
  it("replaces rows <= upToSeq with a snapshot at seq = upToSeq", async () => {
    const vault = newVaultId();
    const token = newToken();
    const { c } = await connectAuthed(vault, token);
    const doc = crypto.randomUUID();
    const seqs: number[] = [];
    for (let i = 0; i < 6; i++) {
      const id = await c.push(i === 2 ? "catalog" : doc, envelope());
      seqs.push((await c.next("ack", (m) => m.clientMsgId === id)).seq);
    }
    // doc rows: 1,2,4,5,6 ; catalog: 3
    const snap = envelope(200);
    c.send({ t: "compact", docId: doc, upToSeq: 4, payload: toBase64Url(snap) });
    const comp = await c.next("compacted");
    expect(comp).toEqual({ t: "compacted", docId: doc, upToSeq: 4, docRows: 3 });

    const { updates, headSeq } = await c.pull(0);
    expect(headSeq).toBe(6);
    expect(updates.map((u) => [u.seq, u.docId === doc ? "doc" : "cat", u.isSnapshot])).toEqual([
      [3, "cat", false],
      [4, "doc", true],
      [5, "doc", false],
      [6, "doc", false],
    ]);
    expect(fromBase64Url(updates[1].payload)).toEqual(snap);
    expect(updates[1].docRows).toBe(3);

    // AUTOINCREMENT does not reuse seqs after compaction
    const id = await c.push(doc, envelope());
    expect((await c.next("ack", (m) => m.clientMsgId === id)).seq).toBe(7);

    // compacting again over the snapshot works (snapshot row seq reused again)
    c.send({ t: "compact", docId: doc, upToSeq: 7, payload: toBase64Url(envelope()) });
    expect(await c.next("compacted")).toEqual({ t: "compacted", docId: doc, upToSeq: 7, docRows: 1 });
    const after = await c.pull(0);
    expect(after.updates.map((u) => [u.seq, u.isSnapshot])).toEqual([
      [3, false],
      [7, true],
    ]);
    c.close();
  });

  it("snaps upToSeq down to the doc's own newest row and rejects compaction with no rows", async () => {
    const { c } = await connectAuthed(newVaultId(), newToken());
    const doc = crypto.randomUUID();
    for (const d of [doc, "catalog", "catalog"]) {
      const id = await c.push(d, envelope());
      await c.next("ack", (m) => m.clientMsgId === id);
    }
    c.send({ t: "compact", docId: doc, upToSeq: 3, payload: toBase64Url(envelope()) });
    expect(await c.next("compacted")).toMatchObject({ upToSeq: 1, docRows: 1 });
    c.send({ t: "compact", docId: crypto.randomUUID(), upToSeq: 3, payload: toBase64Url(envelope()) });
    await c.next("error");
    c.close();
  });
});

describe("sync: validation", () => {
  it("rejects invalid docId, oversized and bad-envelope payloads, malformed JSON", async () => {
    const { c } = await connectAuthed(newVaultId(), newToken());
    let id = await c.push("bad/doc", envelope());
    expect((await c.next("error", (m) => m.clientMsgId === id)).message).toMatch(/docId/);
    id = await c.push("x".repeat(65), envelope());
    await c.next("error", (m) => m.clientMsgId === id);

    id = await c.push("catalog", envelope(28)); // too short
    expect((await c.next("error", (m) => m.clientMsgId === id)).message).toMatch(/envelope/);
    const wrongVersion = envelope();
    wrongVersion[0] = 0x02;
    id = await c.push("catalog", wrongVersion);
    expect((await c.next("error", (m) => m.clientMsgId === id)).message).toMatch(/envelope/);
    id = await c.push("catalog", "not base64!!");
    await c.next("error", (m) => m.clientMsgId === id);

    id = await c.push("catalog", envelope(2 * 1024 * 1024 + 1));
    expect((await c.next("error", (m) => m.clientMsgId === id)).message).toMatch(/too large/);

    c.send("{not json");
    expect((await c.next("error")).message).toMatch(/JSON/);

    // nothing was stored
    const { updates, headSeq } = await c.pull(0);
    expect(updates).toHaveLength(0);
    expect(headSeq).toBe(0);

    // exactly at the limit is accepted
    id = await c.push("catalog", envelope(2 * 1024 * 1024));
    expect((await c.next("ack", (m) => m.clientMsgId === id)).seq).toBe(1);
    c.close();
  });
});

// The test config (tests/fixtures/wrangler.test.jsonc) lowers the limits: 6 MiB / 400 rows, 2 s auth timeout.
describe("sync: purge", () => {
  it("deletes every row of the doc, frees quota, keeps headSeq and other docs; idempotent", async () => {
    const vault = newVaultId();
    const token = newToken();
    const { c } = await connectAuthed(vault, token);
    const keep = crypto.randomUUID();
    const gone = crypto.randomUUID();
    const big = 2 * 1024 * 1024 - 200;
    // Fill most of the 6 MiB test quota with the doc that will be purged.
    for (let i = 0; i < 2; i++) {
      const id = await c.push(gone, envelope(big));
      await c.next("ack", (m) => m.clientMsgId === id);
    }
    let id = await c.push(keep, envelope(100));
    await c.next("ack", (m) => m.clientMsgId === id);
    id = await c.push(gone, envelope(500));
    const last = (await c.next("ack", (m) => m.clientMsgId === id)).seq;
    // Over quota now for another big push.
    id = await c.push(keep, envelope(big + 100));
    expect(await c.next("error", (m) => m.clientMsgId === id)).toMatchObject({ message: "quota_exceeded" });

    c.send({ t: "purge", docId: gone });
    expect(await c.next("purged")).toEqual({ t: "purged", docId: gone, removedRows: 3 });
    const { updates, headSeq } = await c.pull(0);
    expect(updates.map((u) => u.docId)).toEqual([keep]);
    expect(headSeq).toBe(last); // the purged newest row doesn't move the head back
    // The freed bytes are usable again.
    id = await c.push(keep, envelope(big));
    expect((await c.next("ack", (m) => m.clientMsgId === id)).seq).toBe(last + 1);
    // Idempotent.
    c.send({ t: "purge", docId: gone });
    expect(await c.next("purged")).toEqual({ t: "purged", docId: gone, removedRows: 0 });
    // A reconnecting client sees the same head.
    const { c: c2, headSeq: head2 } = await connectAuthed(vault, token);
    expect(head2).toBe(last + 1);
    c.close();
    c2.close();
  });

  it("frees rows from the row quota and never broadcasts", async () => {
    const vault = newVaultId();
    const token = newToken();
    const { c } = await connectAuthed(vault, token);
    const { c: other } = await connectAuthed(vault, token);
    const gone = crypto.randomUUID();
    const ids: string[] = [];
    for (let i = 0; i < TEST_QUOTA_ROWS; i++) ids.push(await c.push(gone, envelope(40)));
    await c.next("ack", (m) => m.clientMsgId === ids[ids.length - 1]);
    let id = await c.push("catalog", envelope(40));
    expect(await c.next("error", (m) => m.clientMsgId === id)).toMatchObject({ message: "quota_exceeded" });
    await sleep(100);
    other.msgs.length = 0;
    c.send({ t: "purge", docId: gone });
    expect(await c.next("purged")).toMatchObject({ docId: gone, removedRows: TEST_QUOTA_ROWS });
    id = await c.push("catalog", envelope(40));
    await c.next("ack", (m) => m.clientMsgId === id);
    await other.next("update", (m) => m.docId === "catalog");
    expect(other.msgs.filter((m) => m.t === "purged")).toEqual([]);
    c.close();
    other.close();
  });

  it("rejects purging the catalog and invalid doc ids", async () => {
    const { c } = await connectAuthed(newVaultId(), newToken());
    const id = await c.push("catalog", envelope(64));
    await c.next("ack", (m) => m.clientMsgId === id);
    c.send({ t: "purge", docId: "catalog" });
    expect(await c.next("error")).toEqual({ t: "error", message: "cannot purge catalog", op: "purge", docId: "catalog" });
    c.send({ t: "purge", docId: "../x" });
    expect(await c.next("error")).toMatchObject({ message: "invalid docId", op: "purge" });
    const { updates } = await c.pull(0);
    expect(updates.map((u) => u.docId)).toEqual(["catalog"]);
    c.close();
  });

  it("rejects an unauthenticated purge (auth_err + 4001) and deletes nothing", async () => {
    const vault = newVaultId();
    const token = newToken();
    const { c } = await connectAuthed(vault, token);
    const doc = crypto.randomUUID();
    const id = await c.push(doc, envelope(64));
    await c.next("ack", (m) => m.clientMsgId === id);
    const anon = await connect(vault);
    anon.send({ t: "purge", docId: doc });
    expect(await anon.next("auth_err")).toMatchObject({ reason: "not authenticated" });
    expect((await anon.waitClose())?.code).toBe(4001);
    const { updates } = await c.pull(0);
    expect(updates.map((u) => u.docId)).toEqual([doc]);
    c.close();
  });
});

const TEST_QUOTA_BYTES = 6 * 1024 * 1024;
const TEST_QUOTA_ROWS = 400;

describe("sync: abuse limits", () => {
  it("rejects pushes over the byte quota; non-growing compaction still works and frees space", async () => {
    const { c } = await connectAuthed(newVaultId(), newToken());
    const doc = crypto.randomUUID();
    const big = 2 * 1024 * 1024;
    let last = 0;
    for (let i = 0; i < 3; i++) {
      const id = await c.push(doc, envelope(i === 2 ? big - 100 : big));
      last = (await c.next("ack", (m) => m.clientMsgId === id)).seq;
    }
    // 6 MiB - 100 bytes used: a 200-byte push no longer fits
    let id = await c.push(doc, envelope(200));
    expect(await c.next("error", (m) => m.clientMsgId === id)).toMatchObject({ message: "quota_exceeded" });
    id = await c.push("catalog", envelope(50));
    expect((await c.next("ack", (m) => m.clientMsgId === id)).seq).toBe(last + 1);

    // compaction to a small snapshot is allowed while (nearly) full, and makes room again
    c.send({ t: "compact", docId: doc, upToSeq: last, payload: toBase64Url(envelope(1000)) });
    expect(await c.next("compacted")).toMatchObject({ docId: doc, upToSeq: last, docRows: 1 });
    id = await c.push(doc, envelope(big));
    await c.next("ack", (m) => m.clientMsgId === id);
    c.close();
  });

  it("rejects pushes over the row quota", async () => {
    const { c } = await connectAuthed(newVaultId(), newToken());
    const ids: string[] = [];
    for (let i = 0; i < TEST_QUOTA_ROWS; i++) ids.push(await c.push("catalog", envelope(40)));
    await c.next("ack", (m) => m.clientMsgId === ids[ids.length - 1]);
    const id = await c.push("catalog", envelope(40));
    expect(await c.next("error", (m) => m.clientMsgId === id)).toMatchObject({ message: "quota_exceeded" });
    // compacting rows into one snapshot frees rows
    c.send({ t: "compact", docId: "catalog", upToSeq: TEST_QUOTA_ROWS, payload: toBase64Url(envelope(40)) });
    expect(await c.next("compacted")).toMatchObject({ docRows: 1 });
    const id2 = await c.push("catalog", envelope(40));
    await c.next("ack", (m) => m.clientMsgId === id2);
    c.close();
  });

  it("a flood of unauthenticated sockets evicts the oldest pending ones and never blocks the owner", async () => {
    const vault = newVaultId();
    const token = newToken();
    const { c: owner } = await connectAuthed(vault, token);
    const pending: Client[] = [];
    for (let i = 0; i < 20; i++) pending.push(await connect(vault));
    await sleep(300);
    // 16 pending allowed: the 4 oldest were told why and closed (4009) by the server. Local workerd only
    // completes the TCP close lazily, so check the client's state rather than waiting for the close event.
    for (const p of pending.slice(0, 4)) {
      expect(p.msgs).toEqual([{ t: "auth_err", reason: expect.stringMatching(/evicted/) }]);
      expect(p.closed?.code ?? p.ws.readyState).not.toBe(WebSocket.OPEN);
    }
    for (const p of pending.slice(4)) {
      p.send({ t: "ping" });
      await p.next("pong");
    }
    expect(owner.closed).toBeNull();
    // the owner can still connect and authenticate while the flood is ongoing
    const { c: owner2 } = await connectAuthed(vault, token);
    expect(owner2.closed).toBeNull();
    [owner, owner2, ...pending].forEach((c) => c.close());
  });

  it("closes unauthenticated sockets after the auth timeout even while they keep pinging", async () => {
    const c = await connect(newVaultId());
    const timer = setInterval(() => {
      if (!c.closed) c.send({ t: "ping" }); // auto-responded by the runtime, never reaches the DO
    }, 200);
    try {
      expect((await c.waitClose(6000))?.code).toBe(4002);
    } finally {
      clearInterval(timer);
    }
    expect(c.msgs.some((m) => m.t === "pong")).toBe(true);
  }, 10_000);
});

/* ---------------- publishing ---------------- */

async function publish(body: unknown) {
  return fetch(new URL("/api/publish", base), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("publish", () => {
  it("public: create, render safely, update with same token, 403 with wrong token", async () => {
    const slug = rand(12);
    const manageToken = rand(32);
    const markdown = [
      "# Hello Fox",
      "",
      "Some **bold** and ~~strike~~ text.",
      "",
      "<script>alert(1)</script>",
      "",
      "[bad](javascript:alert(1)) [good](https://example.com)",
      "",
      "- [x] done",
      "- [ ] todo",
      "",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
    ].join("\n");
    let r = await publish({ kind: "public", slug, manageToken, title: "T </title><script>x</script>", markdown });
    expect(r.status).toBe(201);
    const body = (await r.json()) as { slug: string; url: string };
    expect(body.slug).toBe(slug);
    expect(body.url).toBe(new URL(`/p/${slug}`, base).toString());

    r = await fetch(new URL(`/p/${slug}`, base));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("cache-control")).toBe("no-cache");
    const html = await r.text();
    expect(html).toContain("<h1>Hello Fox</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<s>strike</s>");
    expect(html).toContain("<table>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('href="https://example.com"');
    expect(html).toMatch(/<input class="task-list-item-checkbox" checked="" disabled="" type="checkbox">/);
    expect(html).toContain("<title>T &lt;/title&gt;&lt;script&gt;x&lt;/script&gt;</title>");

    r = await publish({ kind: "public", slug, manageToken, title: "v2", markdown: "updated body" });
    expect(r.status).toBe(200);
    expect(await (await fetch(new URL(`/p/${slug}`, base))).text()).toContain("updated body");

    r = await publish({ kind: "public", slug, manageToken: rand(32), title: "evil", markdown: "pwned" });
    expect(r.status).toBe(403);
    expect(await (await fetch(new URL(`/p/${slug}`, base))).text()).not.toContain("pwned");
  });

  it("private: share endpoint returns ciphertext; /p 404s; viewer served with CSP", async () => {
    const slug = rand(12);
    const manageToken = rand(32);
    const ciphertext = toBase64Url(envelope(80));
    let r = await publish({ kind: "private", slug, manageToken, ciphertext });
    expect(r.status).toBe(201);
    expect(((await r.json()) as { url: string }).url).toBe(new URL(`/s/${slug}`, base).toString());

    r = await fetch(new URL(`/api/share/${slug}`, base));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ciphertext });

    r = await fetch(new URL(`/p/${slug}`, base));
    expect(r.status).toBe(404);
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");

    r = await fetch(new URL(`/s/${slug}`, base));
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("VIEWER_FIXTURE");
    expect(r.headers.get("content-security-policy")).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");

    // public slug isn't served by the share endpoint
    const pubSlug = rand(12);
    await publish({ kind: "public", slug: pubSlug, manageToken, title: "x", markdown: "x" });
    expect((await fetch(new URL(`/api/share/${pubSlug}`, base))).status).toBe(404);
    expect((await fetch(new URL(`/api/share/${rand(12)}`, base))).status).toBe(404);
  });

  it("delete requires the manage token; afterwards 404", async () => {
    const slug = rand(12);
    const manageToken = rand(32);
    await publish({ kind: "public", slug, manageToken, title: "bye", markdown: "bye" });
    const del = (token?: string) =>
      fetch(new URL(`/api/publish/${slug}`, base), {
        method: "DELETE",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
    expect((await del()).status).toBe(403);
    expect((await del(rand(32))).status).toBe(403);
    expect((await del(manageToken)).status).toBe(204);
    expect((await fetch(new URL(`/p/${slug}`, base))).status).toBe(404);
    expect((await del(manageToken)).status).toBe(404);
  });

  it("public pages carry OpenGraph tags with escaped title/description", async () => {
    const slug = rand(12);
    const manageToken = rand(32);
    const title = `Fox "notes" <b>&</b>`;
    const markdown = "# Intro\n\nA *quick* brown fox & friends jump over the \"lazy\" dog.\n\n" + "word ".repeat(80);
    expect((await publish({ kind: "public", slug, manageToken, title, markdown })).status).toBe(201);
    const html = await (await fetch(new URL(`/p/${slug}`, base))).text();
    const head = html.slice(0, html.indexOf("</head>"));
    const content = (prop: string) =>
      new RegExp(`<meta (?:property|name)="${prop}" content="([^"]*)">`).exec(head)?.[1];
    expect(content("og:title")).toBe("Fox &quot;notes&quot; &lt;b&gt;&amp;&lt;/b&gt;");
    expect(content("og:type")).toBe("article");
    expect(content("og:url")).toBe(new URL(`/p/${slug}`, base).toString());
    expect(content("og:image")).toBe(new URL("/icon-512.png", base).toString());
    expect(content("twitter:card")).toBe("summary");
    const desc = content("og:description")!;
    expect(desc.startsWith("Intro A quick brown fox &amp; friends jump over the &quot;lazy&quot; dog.")).toBe(true);
    expect(desc.length).toBeLessThan(260);
    expect(desc.endsWith("…")).toBe(true);
    expect(content("description")).toBe(desc);
    expect(content("article:modified_time")).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(head).not.toContain("<b>");
  });

  it("validates publish requests", async () => {
    const manageToken = rand(32);
    expect((await publish({ kind: "public", slug: "short", manageToken, title: "", markdown: "" })).status).toBe(400);
    expect((await publish({ kind: "public", slug: rand(12), manageToken: "tooshort", title: "", markdown: "" })).status).toBe(400);
    expect((await publish({ kind: "weird", slug: rand(12), manageToken })).status).toBe(400);
    const r = await fetch(new URL("/api/publish", base), { method: "POST", body: "x".repeat(10), headers: { "Content-Type": "text/plain" } });
    expect(r.status).toBe(415);
    const big = await publish({ kind: "public", slug: rand(12), manageToken, title: "", markdown: "x".repeat(1024 * 1024 + 10) });
    expect(big.status).toBe(413);
  });

  it("reports version metadata in sync auth_ok & /api/* headers and rejects clients below MIN_PROTOCOL_VERSION", async () => {
    // 1. Normal sync auth_ok carries protocolVersion and minProtocolVersion.
    const vault = newVaultId();
    const token = newToken();
    const ok = await connect(vault);
    ok.send({ t: "auth", authToken: token, protocolVersion: 1 });
    const authOk = await ok.next("auth_ok");
    expect(authOk.protocolVersion).toBe(1);
    expect(authOk.minProtocolVersion).toBe(1);
    ok.close();

    // 2. Outdated sync client (protocolVersion < MIN_PROTOCOL_VERSION) gets auth_err(update_required) + close 4010.
    const old = await connect(vault);
    old.send({ t: "auth", authToken: token, protocolVersion: 0 });
    const err = await old.next("auth_err");
    expect(err.code).toBe("update_required");
    expect(err.minProtocolVersion).toBe(1);
    expect((await old.waitClose())?.code).toBe(4010);

    // 3. /api/publish includes version headers and rejects outdated X-Foxpad-Protocol with 426.
    const res = await fetch(new URL("/api/publish", base), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Foxpad-Protocol": "0" },
      body: JSON.stringify({ kind: "public", slug: rand(12), manageToken: rand(32), title: "Old", markdown: "hi" }),
    });
    expect(res.status).toBe(426);
    expect(res.headers.get("X-Foxpad-Protocol")).toBe("1");
    expect(res.headers.get("X-Foxpad-Min-Protocol")).toBe("1");
    expect(await res.json()).toMatchObject({ code: "update_required", minProtocolVersion: 1 });
  });
});
