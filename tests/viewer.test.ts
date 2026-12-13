// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { generateAesKey, sealEnvelope } from "../src/client/crypto/e2ee";
import { toBase64Url } from "../src/shared/base64";

const SLUG = "AbCdEfGhIjKl";

async function boot(hash: string, doc: unknown, status = 200): Promise<HTMLElement> {
  vi.resetModules();
  document.body.innerHTML = '<main id="viewer"></main>';
  // Stub before changing the URL: modules imported by earlier tests react to hashchange.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(doc), { status, headers: { "Content-Type": "application/json" } })),
  );
  history.replaceState(null, "", `/s/${SLUG}${hash}`);
  await import("../src/client/viewer");
  const main = document.getElementById("viewer")!;
  await vi.waitFor(() => expect(main.children.length).toBeGreaterThan(0));
  return main;
}

// fetch stays stubbed until the environment is torn down: hashchange handlers of earlier imports may still fire.

describe("private link viewer", () => {
  it("decrypts and renders markdown with task lists and safe links", async () => {
    const { key, raw } = await generateAesKey();
    const markdown = [
      "# Hi",
      "",
      "- [x] done",
      "- [ ] todo",
      "",
      "[ok](https://example.com) [bad](javascript:alert(1)) <script>x</script>",
    ].join("\n");
    const env = await sealEnvelope(key, new TextEncoder().encode(JSON.stringify({ title: "Shared", markdown })), new TextEncoder().encode(`share:${SLUG}`));
    const main = await boot(`#${toBase64Url(raw)}`, { ciphertext: toBase64Url(env) });
    await vi.waitFor(() => expect(main.querySelector("article")).not.toBeNull());
    const html = main.innerHTML;
    expect(document.title).toBe("Shared — Foxpad");
    // The doc title is shown as the heading (it lives outside the body), followed by the body's own h1.
    expect([...main.querySelectorAll("h1")].map((h) => h.textContent)).toEqual(["Shared", "Hi"]);
    const boxes = main.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox");
    expect(boxes.length).toBe(2);
    expect(boxes[0].hasAttribute("checked")).toBe(true);
    expect(boxes[1].hasAttribute("checked")).toBe(false);
    expect(main.querySelector("ul.contains-task-list")).not.toBeNull();
    expect(html).not.toContain("[x]");
    expect(main.querySelector('a[href="https://example.com"]')).not.toBeNull();
    expect(main.querySelector('a[href^="javascript"]')).toBeNull();
    expect(main.querySelector("script")).toBeNull();
  });

  it("doesn't repeat the title when the body already starts with it", async () => {
    const { key, raw } = await generateAesKey();
    const plain = JSON.stringify({ title: "Notes", markdown: "# Notes\n\nbody" });
    const env = await sealEnvelope(key, new TextEncoder().encode(plain), new TextEncoder().encode(`share:${SLUG}`));
    const main = await boot(`#${toBase64Url(raw)}`, { ciphertext: toBase64Url(env) });
    await vi.waitFor(() => expect(main.querySelector("article")).not.toBeNull());
    expect([...main.querySelectorAll("h1")].map((h) => h.textContent)).toEqual(["Notes"]);
  });

  it("explains a missing key", async () => {
    const main = await boot("", { ciphertext: "x" });
    expect(main.textContent).toMatch(/missing its decryption key/);
  });

  it("fails gracefully with the wrong key", async () => {
    const { key } = await generateAesKey();
    const other = await generateAesKey();
    const env = await sealEnvelope(key, new TextEncoder().encode("{}"), new TextEncoder().encode(`share:${SLUG}`));
    const main = await boot(`#${toBase64Url(other.raw)}`, { ciphertext: toBase64Url(env) });
    await vi.waitFor(() => expect(main.textContent).toMatch(/couldn't be decrypted/));
  });

  it("reports unpublished links", async () => {
    const { raw } = await generateAesKey();
    const main = await boot(`#${toBase64Url(raw)}`, { error: "not found" }, 404);
    await vi.waitFor(() => expect(main.textContent).toMatch(/no longer shared/));
  });
});
