/**
 * SyncClient end-to-end tests against the real Worker + VaultSyncDO (workerd via wrangler), with Vaults backed by
 * fake-indexeddb. Each device = its own FoxpadDB (distinct name) + Vault + SyncClient.
 */
import "fake-indexeddb/auto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { startTestWorker, wsUrl, type TestWorker } from "./helpers/worker";
import { FoxpadDB } from "../src/client/storage/idb";
import { CATALOG_ID, Vault } from "../src/client/storage/vault";
import { SyncClient } from "../src/client/sync/client";
import { deriveVaultKeys, encryptUpdate, generateVaultKey, randomToken, type VaultKeys } from "../src/client/crypto/e2ee";
import { fromBase64Url, toBase64Url } from "../src/shared/base64";
import { COMPACT_THRESHOLD, syncPath, type ServerMsg } from "../src/shared/protocol";

let worker: TestWorker;
let base: URL;

beforeAll(async () => {
  ({ worker, base } = await startTestWorker());
}, 60_000);

afterAll(async () => {
  await worker?.dispose();
});

/* ---------------- helpers ---------------- */

let dbCounter = 0;

interface Device {
  name: string;
  db: FoxpadDB;
  vault: Vault;
  keys: VaultKeys;
  client: SyncClient;
}

const live: Device[] = [];

async function waitFor(cond: () => boolean | Promise<boolean>, timeout = 15_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeClient(
  vault: Vault,
  keys: VaultKeys,
  extra: Partial<ConstructorParameters<typeof SyncClient>[0]> = {},
): SyncClient {
  return new SyncClient({
    vault,
    keys,
    url: wsUrl(base, syncPath(keys.vaultId)),
    flushDebounceMs: 15,
    flushMaxWaitMs: 50,
    backoffBaseMs: 50,
    backoffMaxMs: 500,
    ...extra,
  });
}

async function device(vaultKey: Uint8Array, dbName = `sync-client-${++dbCounter}-${Math.random()}`): Promise<Device> {
  const db = await FoxpadDB.open(dbName);
  await db.setMeta({ vaultKey: toBase64Url(vaultKey) });
  const vault = await Vault.open(db, { saveDelayMs: 20 });
  const keys = await deriveVaultKeys(vaultKey);
  const d: Device = { name: dbName, db, vault, keys, client: makeClient(vault, keys) };
  live.push(d);
  return d;
}

afterEach(async () => {
  for (const d of live.splice(0)) {
    d.client.stop();
    await d.vault.close();
    d.db.close();
  }
});

function appendParagraph(ydoc: Y.Doc, text: string): void {
  const frag = ydoc.getXmlFragment("prosemirror");
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  frag.insert(frag.length, [p]);
}

async function write(d: Device, docId: string, text: string): Promise<void> {
  appendParagraph(await d.vault.openDoc(docId), text);
}

async function outboxEmpty(d: Device): Promise<boolean> {
  await d.vault.outboxIdle();
  return (await d.db.listOutbox()).length === 0;
}

/** Synced status and nothing left in the outbox. */
async function settled(d: Device): Promise<void> {
  await waitFor(async () => d.client.status === "synced" && (await outboxEmpty(d)), 15_000, `${d.name} synced`);
}

/** Minimal raw protocol client for inspecting relay contents. */
class Raw {
  readonly msgs: ServerMsg[] = [];
  closed: { code: number } | null = null;
  private constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => this.msgs.push(JSON.parse(String(e.data)) as ServerMsg));
    ws.addEventListener("close", (e) => (this.closed = { code: e.code }));
  }
  static async open(vaultId: string): Promise<Raw> {
    const ws = new WebSocket(wsUrl(base, syncPath(vaultId)));
    const r = new Raw(ws);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
    });
    return r;
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m));
  }
  async next<T extends ServerMsg["t"]>(t: T): Promise<Extract<ServerMsg, { t: T }>> {
    let found: ServerMsg | undefined;
    await waitFor(() => (found = this.msgs.find((m) => m.t === t)) !== undefined, 5000, t);
    this.msgs.splice(this.msgs.indexOf(found!), 1);
    return found as Extract<ServerMsg, { t: T }>;
  }
  close() {
    this.ws.close();
  }
}

async function rawPullAll(keys: VaultKeys): Promise<Extract<ServerMsg, { t: "update" }>[]> {
  const r = await Raw.open(keys.vaultId);
  r.send({ t: "auth", authToken: keys.authToken });
  await r.next("auth_ok");
  r.send({ t: "pull", afterSeq: 0 });
  await r.next("pull_done");
  const updates = r.msgs.filter((m): m is Extract<ServerMsg, { t: "update" }> => m.t === "update");
  r.close();
  return updates;
}

function containsBytes(hay: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/* ---------------- tests ---------------- */

describe("SyncClient", () => {
  it("status is 'local' before start and after stop", async () => {
    const a = await device(generateVaultKey());
    const seen: string[] = [];
    a.client.onStatus((s) => seen.push(s));
    expect(a.client.status).toBe("local");
    a.client.start();
    await settled(a);
    expect(seen[0]).toBe("connecting");
    expect(seen).toContain("syncing");
    expect((await a.db.getMeta()).syncedOnce).toBe(true);
    a.client.stop();
    expect(a.client.status).toBe("local");
  });

  it("stop keeps lastSeenSeq + outbox; start resumes where it left off (\"Stop syncing\" / \"Turn sync back on\")", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const b = await device(key);
    const id = await a.vault.createDoc({ title: "Resume" });
    await write(a, id, "before stop");
    a.client.start();
    await settled(a);
    b.client.start();
    await settled(b);
    await waitFor(async () => (await b.vault.getDocText(id)) === "before stop");

    a.client.stop();
    const seqAtStop = (await a.db.getMeta()).lastSeenSeq;
    expect(seqAtStop).toBeGreaterThan(0);
    await write(a, id, "while stopped on A");
    await write(b, id, "from B meanwhile");
    await a.vault.outboxIdle();
    expect((await a.db.listOutbox()).length).toBeGreaterThan(0); // kept for the restart
    await new Promise((r) => setTimeout(r, 200));
    expect(await b.vault.getDocText(id)).not.toContain("while stopped on A");
    expect(await a.vault.getDocText(id)).not.toContain("from B meanwhile");
    const meta = await a.db.getMeta();
    expect(meta.lastSeenSeq).toBe(seqAtStop);
    expect(meta.syncedOnce).toBe(true);

    a.client.start();
    await settled(a);
    await waitFor(async () => (await a.vault.getDocText(id)).includes("from B meanwhile"), 5000, "A caught up");
    await waitFor(async () => (await b.vault.getDocText(id)).includes("while stopped on A"), 5000, "B got A's edit");
  });

  it("a second device converges to the first device's docs (catalog + content)", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const d1 = await a.vault.createDoc({ title: "Alpha" });
    const d2 = await a.vault.createDoc({ title: "Beta" });
    await write(a, d1, "alpha line one");
    await write(a, d1, "alpha line two");
    await write(a, d2, "beta content");
    a.client.start();
    await settled(a);

    const b = await device(key);
    b.client.start();
    await settled(b);
    await waitFor(() => b.vault.getMeta(d1)?.title === "Alpha" && b.vault.getMeta(d2)?.title === "Beta");
    expect(await b.vault.getDocText(d1)).toBe("alpha line one\nalpha line two");
    expect(await b.vault.getDocText(d2)).toBe("beta content");
    expect((await b.db.getMeta()).lastSeenSeq).toBeGreaterThan(0);
  });

  it("relays live edits between online devices", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const b = await device(key);
    a.client.start();
    b.client.start();
    await settled(a);
    await settled(b);

    const id = await a.vault.createDoc({ title: "Live" });
    await write(a, id, "hello from A");
    await waitFor(async () => (await b.vault.getDocText(id)) === "hello from A", 5000, "live relay A→B");
    expect(b.vault.getMeta(id)?.title).toBe("Live");

    await write(b, id, "reply from B");
    await waitFor(async () => (await a.vault.getDocText(id)) === "hello from A\nreply from B", 5000, "live relay B→A");
  });

  it("merges concurrent offline edits and new docs from both devices", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const b = await device(key);
    const shared = await a.vault.createDoc({ title: "Shared" });
    await write(a, shared, "base");
    a.client.start();
    await settled(a);
    b.client.start();
    await settled(b);
    await waitFor(async () => (await b.vault.getDocText(shared)) === "base");

    a.client.stop();
    b.client.stop();
    await write(a, shared, "offline edit A");
    await write(b, shared, "offline edit B");
    const newA = await a.vault.createDoc({ title: "New on A" });
    await write(a, newA, "only A wrote this");
    const newB = await b.vault.createDoc({ title: "New on B" });
    await write(b, newB, "only B wrote this");

    a.client.start();
    b.client.start();
    await waitFor(
      async () => {
        const [ta, tb] = await Promise.all([a.vault.getDocText(shared), b.vault.getDocText(shared)]);
        return ta === tb && ta.includes("offline edit A") && ta.includes("offline edit B");
      },
      15_000,
      "shared doc convergence",
    );
    for (const d of [a, b]) {
      await waitFor(() => !!d.vault.getMeta(newA) && !!d.vault.getMeta(newB), 15_000, "catalog convergence");
      await waitFor(async () => (await d.vault.getDocText(newA)) === "only A wrote this");
      await waitFor(async () => (await d.vault.getDocText(newB)) === "only B wrote this");
    }
    await settled(a);
    await settled(b);
    expect((await a.vault.getDocText(shared)).startsWith("base\n")).toBe(true);
  });

  it("pair-merge: a device with existing local docs joins another vault and both sides end up with everything", async () => {
    const keyA = generateVaultKey();
    const a = await device(keyA);
    const aDoc = await a.vault.createDoc({ title: "A's doc" });
    await write(a, aDoc, "written on A");
    a.client.start();
    await settled(a);

    // B: its own vault, already synced to its own relay vault (so its outbox is empty).
    const keyB = generateVaultKey();
    const b0 = await device(keyB);
    const bDoc = await b0.vault.createDoc({ title: "B's doc" });
    await write(b0, bDoc, "written on B");
    b0.client.start();
    await settled(b0);
    expect((await b0.db.getMeta()).lastSeenSeq).toBeGreaterThan(0);
    b0.client.stop();
    await b0.vault.close();
    live.splice(live.indexOf(b0), 1);

    // Pair: switch B's DB to A's vault key and reset sync state, then reopen.
    await b0.db.setMeta({ vaultKey: toBase64Url(keyA), lastSeenSeq: 0, syncedOnce: false });
    const vault = await Vault.open(b0.db, { saveDelayMs: 20 });
    const keys = await deriveVaultKeys(keyA);
    const b: Device = { name: "b-paired", db: b0.db, vault, keys, client: makeClient(vault, keys) };
    live.push(b);
    b.client.start();
    await settled(b);

    await waitFor(async () => (await b.vault.getDocText(aDoc)) === "written on A", 10_000, "B has A's doc");
    await waitFor(async () => (await a.vault.getDocText(bDoc)) === "written on B", 10_000, "A has B's doc");
    expect(a.vault.getMeta(bDoc)?.title).toBe("B's doc");
    expect(b.vault.getMeta(aDoc)?.title).toBe("A's doc");
    expect(b.vault.getMeta(bDoc)?.title).toBe("B's doc");
    expect((await b.db.getMeta()).syncedOnce).toBe(true);
  });

  it(
    "compacts a doc once it exceeds COMPACT_THRESHOLD rows; a fresh device still converges",
    async () => {
      const key = generateVaultKey();
      const a = await device(key);
      a.client.start();
      await settled(a);
      const id = await a.vault.createDoc({ title: "Busy" });
      const ydoc = await a.vault.openDoc(id);
      const total = COMPACT_THRESHOLD + 20;
      for (let i = 0; i < total; i++) {
        appendParagraph(ydoc, `line ${i}`);
        // One push (row) per edit: wait for the ack before the next edit so coalescing doesn't merge them.
        await waitFor(() => outboxEmpty(a), 5000, `ack of edit ${i}`);
      }
      await settled(a);

      await waitFor(
        async () => {
          const rows = (await rawPullAll(a.keys)).filter((u) => u.docId === id);
          return rows.some((u) => u.isSnapshot) && rows.length < COMPACT_THRESHOLD;
        },
        10_000,
        "compaction on the relay",
      );
      const rows = (await rawPullAll(a.keys)).filter((u) => u.docId === id);
      expect(rows.filter((u) => u.isSnapshot)).toHaveLength(1);
      expect(rows[0].isSnapshot).toBe(true);

      const c = await device(key);
      c.client.start();
      await settled(c);
      const expected = Array.from({ length: total }, (_, i) => `line ${i}`).join("\n");
      await waitFor(async () => (await c.vault.getDocText(id)) === expected, 10_000, "C converges");
      expect(await a.vault.getDocText(id)).toBe(expected);
    },
    60_000,
  );

  it("relay never sees plaintext; every stored payload is a v1 envelope", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const marker = "ZEBRA-PLAINTEXT-MARKER-7f3a9c";
    const id = await a.vault.createDoc({ title: `Title ${marker}` });
    await write(a, id, `secret ${marker} text`);
    a.client.start();
    await settled(a);
    await write(a, id, `more ${marker}`);
    await settled(a);

    const updates = await rawPullAll(a.keys);
    expect(updates.length).toBeGreaterThanOrEqual(3);
    expect(new Set(updates.map((u) => u.docId))).toEqual(new Set([CATALOG_ID, id]));
    const needle = new TextEncoder().encode(marker);
    for (const u of updates) {
      expect(u.payload.includes(marker)).toBe(false);
      const bytes = fromBase64Url(u.payload);
      expect(bytes[0]).toBe(0x01);
      expect(containsBytes(bytes, needle)).toBe(false);
    }
  });

  it("rejects a wrong auth token for an existing vault (raw socket and SyncClient)", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    a.client.start();
    await settled(a); // first auth claims the vault

    const r = await Raw.open(a.keys.vaultId);
    r.send({ t: "auth", authToken: randomToken() });
    const err = await r.next("auth_err");
    expect(err.reason).toBeTruthy();
    await waitFor(() => r.closed !== null, 5000, "close");
    expect(r.closed!.code).toBe(4001);

    // A client with the right vaultId but a tampered token ends in "error" (and backs off instead of hot-looping).
    const badKeys: VaultKeys = { ...a.keys, authToken: randomToken() };
    const db = await FoxpadDB.open(`sync-client-bad-${Math.random()}`);
    const vault = await Vault.open(db);
    const bad = makeClient(vault, badKeys);
    live.push({ name: "bad", db, vault, keys: badKeys, client: bad });
    bad.start();
    await waitFor(() => bad.status === "error", 5000, "error status");
    await new Promise((r) => setTimeout(r, 300));
    expect(bad.status).toBe("error");
  });

  it("skips an undecryptable row without wedging sync", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const id = await a.vault.createDoc({ title: "Doc" });
    await write(a, id, "before");
    a.client.start();
    await settled(a);

    // Inject a well-formed but garbage envelope directly into the relay.
    const r = await Raw.open(a.keys.vaultId);
    r.send({ t: "auth", authToken: a.keys.authToken });
    await r.next("auth_ok");
    const junk = crypto.getRandomValues(new Uint8Array(64));
    junk[0] = 0x01;
    r.send({ t: "push", clientMsgId: "junk", docId: id, payload: toBase64Url(junk) });
    const ack = await r.next("ack");
    r.close();

    await write(a, id, "after");
    await settled(a);

    const b = await device(key);
    b.client.start();
    await settled(b);
    await waitFor(async () => (await b.vault.getDocText(id)) === "before\nafter", 10_000, "B converges");
    await waitFor(async () => (await b.db.getMeta()).lastSeenSeq > ack.seq, 5000, "lastSeenSeq past junk row");
  });

  it(
    "never compacts a doc with a skipped (undecryptable) row, and remembers that across restarts",
    async () => {
      const key = generateVaultKey();
      const name = `taint-${Math.random()}`;
      const a = await device(key, name);
      const id = await a.vault.createDoc({ title: "Tainted" });
      await write(a, id, "before");
      a.client.start();
      await settled(a);

      // A junk row for the doc lands on the relay; A (live) can't decrypt it and skips it.
      const r = await Raw.open(a.keys.vaultId);
      r.send({ t: "auth", authToken: a.keys.authToken });
      await r.next("auth_ok");
      const junk = crypto.getRandomValues(new Uint8Array(64));
      junk[0] = 0x01;
      r.send({ t: "push", clientMsgId: "junk", docId: id, payload: toBase64Url(junk) });
      const junkAck = await r.next("ack");
      await waitFor(() => a.client.taintedDocs.has(id), 5000, "doc tainted");
      expect((await a.db.getMeta()).taintedDocs).toEqual([id]);

      // Push enough valid rows (from "another device") to cross the compaction threshold.
      const src = new Y.Doc();
      const updates: Uint8Array[] = [];
      src.on("update", (u: Uint8Array) => updates.push(u));
      const total = COMPACT_THRESHOLD + 10;
      for (let i = 0; i < total; i++) appendParagraph(src, `row ${i}`);
      for (const [i, u] of updates.entries()) {
        r.send({ t: "push", clientMsgId: `v${i}`, docId: id, payload: toBase64Url(await encryptUpdate(a.keys, id, u)) });
      }
      await waitFor(async () => (await a.vault.getDocText(id)).includes(`row ${total - 1}`), 15_000, "A applied rows");
      r.close();
      await new Promise((res) => setTimeout(res, 500));

      let rows = (await rawPullAll(a.keys)).filter((u) => u.docId === id);
      expect(rows.some((u) => u.isSnapshot)).toBe(false);
      expect(rows.some((u) => u.seq === junkAck.seq)).toBe(true);
      expect(rows.length).toBeGreaterThan(COMPACT_THRESHOLD);

      // After a restart (new SyncClient on the same DB) the taint is still honoured.
      a.client.stop();
      const again = makeClient(a.vault, a.keys);
      live.push({ ...a, client: again });
      again.start();
      await settled({ ...a, client: again });
      await write(a, id, "one more");
      await settled({ ...a, client: again });
      await new Promise((res) => setTimeout(res, 300));
      expect(again.taintedDocs.has(id)).toBe(true);
      rows = (await rawPullAll(a.keys)).filter((u) => u.docId === id);
      expect(rows.some((u) => u.isSnapshot)).toBe(false);
      expect(rows.some((u) => u.seq === junkAck.seq)).toBe(true);
    },
    60_000,
  );

  it("purge made while sync is off: pendingPurges is sent on connect, cleared on purged; the other device drops the doc", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const b = await device(key);
    const keep = await a.vault.createDoc({ title: "Keep" });
    const gone = await a.vault.createDoc({ title: "Gone" });
    await write(a, keep, "kept text");
    await write(a, gone, "doomed text");
    a.client.start();
    await settled(a);
    b.client.start();
    await settled(b);
    await waitFor(async () => (await b.vault.getDocText(gone)) === "doomed text", 10_000, "B has the doc");

    a.client.stop();
    a.vault.deleteDoc(gone);
    await a.vault.purgeDoc(gone);
    expect((await a.db.getMeta()).pendingPurges).toEqual([gone]);
    expect((await rawPullAll(a.keys)).some((u) => u.docId === gone)).toBe(true); // nothing sent while stopped

    a.client.start();
    await settled(a);
    await waitFor(async () => (await a.db.getMeta()).pendingPurges === undefined, 5000, "pendingPurges cleared");
    const rows = await rawPullAll(a.keys);
    expect(rows.some((u) => u.docId === gone)).toBe(false);
    expect(rows.some((u) => u.docId === keep)).toBe(true);

    await waitFor(() => b.vault.getMeta(gone) === undefined, 10_000, "catalog delete reached B");
    await b.vault.purgeSettled(gone);
    expect(await b.db.getDocState(gone)).toBeUndefined();
    expect((await b.db.getMeta()).pendingPurges).toBeUndefined();
    expect(await b.vault.getDocText(keep)).toBe("kept text");
  });

  it("live purge: relay rows go at once; late rows for the purged doc are not applied and get purged again", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const b = await device(key);
    a.client.start();
    b.client.start();
    await settled(a);
    await settled(b);
    const id = await a.vault.createDoc({ title: "Live purge" });
    await write(a, id, "hello");
    await waitFor(async () => (await b.vault.getDocText(id)) === "hello", 10_000, "B has it");

    await b.vault.purgeDoc(id); // purged on B this time
    await settled(b);
    await waitFor(async () => !(await rawPullAll(b.keys)).some((u) => u.docId === id), 5000, "rows purged");
    await waitFor(() => a.vault.getMeta(id) === undefined, 5000, "A dropped it");
    await a.vault.purgeSettled(id);
    expect(await a.db.getDocState(id)).toBeUndefined();

    // A stale device pushes an edit for the purged doc after the fact: an orphan row appears…
    const r = await Raw.open(a.keys.vaultId);
    r.send({ t: "auth", authToken: a.keys.authToken });
    await r.next("auth_ok");
    const src = new Y.Doc();
    appendParagraph(src, "STALE-EDIT");
    r.send({ t: "push", clientMsgId: "stale", docId: id, payload: toBase64Url(await encryptUpdate(a.keys, id, Y.encodeStateAsUpdate(src))) });
    await r.next("ack");
    r.close();
    // …which the online devices don't apply, and answer with another purge.
    await waitFor(async () => !(await rawPullAll(a.keys)).some((u) => u.docId === id), 5000, "orphan row purged again");
    await settled(a);
    await settled(b);
    expect(await a.db.getDocState(id)).toBeUndefined();
    expect(await b.db.getDocState(id)).toBeUndefined();
    expect(a.vault.getMeta(id)).toBeUndefined();
  });

  it("reports server version on auth_ok and halts reconnects with updateRequired when rejected as outdated", async () => {
    const key = generateVaultKey();
    const seen: Array<{ protocolVersion?: number; minProtocolVersion?: number; updateRequired?: boolean }> = [];
    const a = await device(key);
    const clientOk = new SyncClient({
      vault: a.vault,
      keys: a.keys,
      url: wsUrl(base, syncPath(a.keys.vaultId)),
      onVersion: (info) => seen.push(info),
    });
    clientOk.start();
    await waitFor(() => clientOk.status === "synced", 5000, "clientOk synced");
    expect(seen.some((v) => v.protocolVersion === 1 && v.minProtocolVersion === 1 && !v.updateRequired)).toBe(true);
    clientOk.stop();

    const outdatedSeen: Array<{ minProtocolVersion?: number; updateRequired?: boolean }> = [];
    const clientOld = new SyncClient({
      vault: a.vault,
      keys: a.keys,
      url: wsUrl(base, syncPath(a.keys.vaultId)),
      protocolVersion: 0,
      backoffBaseMs: 30,
      onVersion: (info) => outdatedSeen.push(info),
    });
    clientOld.start();
    await waitFor(() => outdatedSeen.some((v) => v.updateRequired), 5000, "updateRequired signalled");
    expect(clientOld.status).toBe("error");
    const countAfterReject = outdatedSeen.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(outdatedSeen.length).toBe(countAfterReject); // no tight reconnect loop after update_required
    clientOld.stop();
  });

  it("coalesces rapid edits within flushDebounceMs into a single relay row and supports flushNow()", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const debounced = makeClient(a.vault, a.keys, { flushDebounceMs: 300, flushMaxWaitMs: 2_000 });
    live.push({ ...a, client: debounced });
    debounced.start();
    await settled({ ...a, client: debounced });

    const id = await a.vault.createDoc({ title: "Burst" });
    await settled({ ...a, client: debounced });
    const rowsBefore = (await rawPullAll(a.keys)).filter((u) => u.docId === id).length;

    // 10 rapid edits spaced 30ms apart (< 300ms debounce): should all merge into 1 push.
    const ydoc = await a.vault.openDoc(id);
    for (let i = 0; i < 10; i++) {
      appendParagraph(ydoc, `word ${i}`);
      await new Promise((r) => setTimeout(r, 30));
    }
    // Still inside the debounce window: nothing pushed yet.
    expect((await rawPullAll(a.keys)).filter((u) => u.docId === id).length).toBe(rowsBefore);

    await settled({ ...a, client: debounced });
    const rowsAfter = (await rawPullAll(a.keys)).filter((u) => u.docId === id).length;
    expect(rowsAfter).toBe(rowsBefore + 1);

    // flushNow() pushes immediately without waiting for the long debounce.
    const slow = makeClient(a.vault, a.keys, { flushDebounceMs: 10_000, flushMaxWaitMs: 20_000 });
    debounced.stop();
    live.push({ ...a, client: slow });
    slow.start();
    await settled({ ...a, client: slow });
    appendParagraph(ydoc, "urgent");
    await a.vault.outboxIdle();
    slow.flushNow();
    await waitFor(() => outboxEmpty(a), 2_000, "flushNow pushed immediately");
    expect((await rawPullAll(a.keys)).filter((u) => u.docId === id).length).toBe(rowsAfter + 1);
  });

  it("flushes continuous typing once flushMaxWaitMs elapses", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const c = makeClient(a.vault, a.keys, { flushDebounceMs: 250, flushMaxWaitMs: 400 });
    live.push({ ...a, client: c });
    c.start();
    await settled({ ...a, client: c });

    const id = await a.vault.createDoc({ title: "Continuous" });
    await settled({ ...a, client: c });
    const ydoc = await a.vault.openDoc(id);

    // Keep editing every 100ms (< 250ms debounce) for 600ms (> 400ms maxWait): at least one flush happens mid-stream.
    const startRows = (await rawPullAll(a.keys)).filter((u) => u.docId === id).length;
    let flushedMidStream = false;
    for (let i = 0; i < 6; i++) {
      appendParagraph(ydoc, `tick ${i}`);
      await new Promise((r) => setTimeout(r, 100));
      if (!flushedMidStream && (await rawPullAll(a.keys)).filter((u) => u.docId === id).length > startRows) {
        flushedMidStream = true;
      }
    }
    expect(flushedMidStream).toBe(true);
    await settled({ ...a, client: c });
  });

  it("skips empty pull on reconnect when already at headSeq and still receives live updates", async () => {
    const key = generateVaultKey();
    const a = await device(key);
    const b = await device(key);
    const id = await a.vault.createDoc({ title: "CaughtUp" });
    await write(a, id, "initial");
    a.client.start();
    b.client.start();
    await settled(a);
    await settled(b);
    await waitFor(async () => (await b.vault.getDocText(id)) === "initial", 5000, "B caught up");

    // Reconnect B while headSeq === B's lastSeenSeq (no new changes while disconnected).
    b.client.stop();
    b.client.start();
    await settled(b);

    // Subsequent live edit from A must still arrive on B in live phase.
    await write(a, id, "after reconnect");
    await waitFor(async () => (await b.vault.getDocText(id)) === "initial\nafter reconnect", 5000, "B got live update");
  });
});
