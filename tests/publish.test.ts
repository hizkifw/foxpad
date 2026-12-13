/**
 * Publish flow (src/client/io/publish.ts) against the real Worker in workerd (same harness as sync.test.ts),
 * with a real Vault on fake-indexeddb.
 */
import "fake-indexeddb/auto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { FoxpadDB } from "../src/client/storage/idb";
import { Vault } from "../src/client/storage/vault";
import { markdownIntoYDoc, yDocToMarkdown } from "../src/client/io/markdown-io";
import { publishDoc, publishedUrl, unpublishDoc, type PublishContext } from "../src/client/io/publish";
import { importAesKey, openEnvelope } from "../src/client/crypto/e2ee";
import { fromBase64Url } from "../src/shared/base64";
import type { ShareFetchResponse } from "../src/shared/protocol";

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;

let worker: Worker;
let baseUrl: string;
let db: FoxpadDB;
let vault: Vault;
let app: PublishContext;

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
  baseUrl = (await worker.url).origin;
  db = await FoxpadDB.open(`publish-test-${Math.random()}`);
  vault = await Vault.open(db, { initDocFromMarkdown: (y, md) => markdownIntoYDoc(md, y) });
  app = { vault, docMarkdown: async (id) => yDocToMarkdown(await vault.openDoc(id)) };
}, 60_000);

afterAll(async () => {
  await vault?.close({ discard: true });
  db?.close();
  await worker?.dispose();
});

async function setMarkdown(id: string, md: string) {
  markdownIntoYDoc(md, await vault.openDoc(id));
}

async function decryptShare(url: string): Promise<{ title: string; markdown: string }> {
  const u = new URL(url);
  const slug = /^\/s\/([^/]+)$/.exec(u.pathname)![1];
  const res = await fetch(new URL(`/api/share/${slug}`, baseUrl));
  expect(res.status).toBe(200);
  const { ciphertext } = (await res.json()) as ShareFetchResponse;
  const key = await importAesKey(fromBase64Url(u.hash.slice(1)));
  const plain = await openEnvelope(key, fromBase64Url(ciphertext), new TextEncoder().encode(`share:${slug}`));
  return JSON.parse(new TextDecoder().decode(plain));
}

describe("publishDoc / unpublishDoc", () => {
  it("publishes a public page, updates in place, unpublishes", async () => {
    const id = await vault.createDoc({ title: "Public note", markdown: "# Public note\n\nHello **world** 🦊\n" });
    const { url } = await publishDoc(app, id, "public", { baseUrl });
    const meta = vault.getMeta(id)!;
    expect(meta.publishKind).toBe("public");
    expect(meta.publishedSlug!.length).toBeGreaterThanOrEqual(10);
    expect(meta.manageToken!.length).toBeGreaterThanOrEqual(32);
    expect(meta.shareKey).toBeUndefined();
    expect(url).toBe(`${baseUrl}/p/${meta.publishedSlug}`);
    expect(publishedUrl(meta, baseUrl)).toBe(url);

    let page = await fetch(url);
    expect(page.status).toBe(200);
    let html = await page.text();
    expect(html).toContain("<strong>world</strong>");
    expect(html).toContain("🦊");

    await setMarkdown(id, "# Public note\n\nSecond version\n");
    const again = await publishDoc(app, id, "public", { baseUrl });
    expect(again.url).toBe(url);
    expect(vault.getMeta(id)!.publishedSlug).toBe(meta.publishedSlug);
    html = await (await fetch(url)).text();
    expect(html).toContain("Second version");
    expect(html).not.toContain("<strong>world</strong>");

    await unpublishDoc(app, id, { baseUrl });
    page = await fetch(url);
    expect(page.status).toBe(404);
    const cleared = vault.getMeta(id)!;
    expect(cleared.publishedSlug).toBeUndefined();
    expect(cleared.manageToken).toBeUndefined();
    expect(cleared.publishKind).toBeUndefined();
  });

  it("publishes a private E2EE link whose key only lives in the fragment; update keeps URL and key", async () => {
    const id = await vault.createDoc({ title: "Secret plan", markdown: "# Secret plan\n\n- [x] encrypt\n- [ ] ship\n" });
    const { url } = await publishDoc(app, id, "private", { baseUrl });
    const meta = vault.getMeta(id)!;
    expect(url).toBe(`${baseUrl}/s/${meta.publishedSlug}#${meta.shareKey}`);
    expect(publishedUrl(meta, baseUrl)).toBe(url);
    expect(fromBase64Url(meta.shareKey!).length).toBe(32);

    // Server only has ciphertext.
    const raw = await (await fetch(new URL(`/api/share/${meta.publishedSlug}`, baseUrl))).text();
    expect(raw).not.toContain("Secret");
    expect(raw).not.toContain("encrypt");

    let doc = await decryptShare(url);
    expect(doc.title).toBe("Secret plan");
    expect(doc.markdown).toContain("Secret plan");
    expect(doc.markdown).toMatch(/- \[x\] encrypt/);

    // The viewer page is served at /s/:slug.
    const viewer = await fetch(new URL(`/s/${meta.publishedSlug}`, baseUrl));
    expect(viewer.status).toBe(200);

    await setMarkdown(id, "# Secret plan\n\nrevised\n");
    const again = await publishDoc(app, id, "private", { baseUrl });
    expect(again.url).toBe(url);
    doc = await decryptShare(url);
    expect(doc.markdown).toContain("revised");

    // Wrong AAD (other slug) must fail: ciphertext is bound to its slug.
    const { ciphertext } = (await (await fetch(new URL(`/api/share/${meta.publishedSlug}`, baseUrl))).json()) as ShareFetchResponse;
    const key = await importAesKey(fromBase64Url(meta.shareKey!));
    await expect(openEnvelope(key, fromBase64Url(ciphertext), new TextEncoder().encode("share:other"))).rejects.toThrow();

    await unpublishDoc(app, id, { baseUrl });
    expect((await fetch(new URL(`/api/share/${meta.publishedSlug}`, baseUrl))).status).toBe(404);
    expect(vault.getMeta(id)!.shareKey).toBeUndefined();
  });

  it("switching kind retires the old link and issues a new one", async () => {
    const id = await vault.createDoc({ title: "Switch", markdown: "# Switch\n\nbody\n" });
    const pub = await publishDoc(app, id, "public", { baseUrl });
    const oldSlug = vault.getMeta(id)!.publishedSlug!;
    const priv = await publishDoc(app, id, "private", { baseUrl });
    const meta = vault.getMeta(id)!;
    expect(meta.publishKind).toBe("private");
    expect(meta.publishedSlug).not.toBe(oldSlug);
    expect((await fetch(pub.url)).status).toBe(404);
    expect((await decryptShare(priv.url)).markdown).toContain("body");
    await unpublishDoc(app, id, { baseUrl });
  });

  it("unpublish of an already-removed link (404) clears local fields; foreign token is rejected", async () => {
    const id = await vault.createDoc({ title: "Gone", markdown: "gone\n" });
    await publishDoc(app, id, "public", { baseUrl });
    const meta = vault.getMeta(id)!;
    // Removed out-of-band (e.g. by another device).
    const del = await fetch(new URL(`/api/publish/${meta.publishedSlug}`, baseUrl), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${meta.manageToken}` },
    });
    expect(del.status).toBe(204);
    await unpublishDoc(app, id, { baseUrl });
    expect(vault.getMeta(id)!.publishedSlug).toBeUndefined();

    // A wrong manage token yields a readable error and keeps local state.
    await publishDoc(app, id, "public", { baseUrl });
    const good = vault.getMeta(id)!;
    vault.updateMeta(id, { manageToken: "x".repeat(43) });
    await expect(unpublishDoc(app, id, { baseUrl })).rejects.toMatchObject({ status: 403 });
    expect(vault.getMeta(id)!.publishedSlug).toBe(good.publishedSlug);
    vault.updateMeta(id, { manageToken: good.manageToken });
    await unpublishDoc(app, id, { baseUrl });
  });

  it("reports network failures as PublishError", async () => {
    const id = await vault.createDoc({ title: "Offline" });
    await expect(publishDoc(app, id, "public", { baseUrl: "http://127.0.0.1:1" })).rejects.toThrow(/reach the server|offline/i);
    expect(vault.getMeta(id)!.publishedSlug).toBeUndefined();
  });
});
