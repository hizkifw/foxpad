import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, createZip, dosDateTime } from "../src/client/io/zip";
import { FoxpadDB } from "../src/client/storage/idb";
import { Vault } from "../src/client/storage/vault";
import { markdownIntoYDoc, yDocToMarkdown } from "../src/client/io/markdown-io";
import { buildBackupZip } from "../src/client/ui/settings";

interface Parsed {
  name: string;
  flags: number;
  method: number;
  crc: number;
  data: Uint8Array;
  time: number;
  date: number;
}

/** Minimal reader: walks the central directory via EOCD and cross-checks local headers. */
function readZip(buf: Uint8Array): Parsed[] {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const eocd = buf.length - 22;
  expect(v.getUint32(eocd, true)).toBe(0x06054b50);
  const count = v.getUint16(eocd + 10, true);
  const cdSize = v.getUint32(eocd + 12, true);
  const cdOff = v.getUint32(eocd + 16, true);
  expect(cdOff + cdSize).toBe(eocd);
  const dec = new TextDecoder("utf-8", { fatal: true });
  const out: Parsed[] = [];
  let o = cdOff;
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(o, true)).toBe(0x02014b50);
    const flags = v.getUint16(o + 8, true);
    const method = v.getUint16(o + 10, true);
    const time = v.getUint16(o + 12, true);
    const date = v.getUint16(o + 14, true);
    const crc = v.getUint32(o + 16, true);
    const csize = v.getUint32(o + 20, true);
    const usize = v.getUint32(o + 24, true);
    const nlen = v.getUint16(o + 28, true);
    const elen = v.getUint16(o + 30, true);
    const clen = v.getUint16(o + 32, true);
    const lho = v.getUint32(o + 42, true);
    const name = dec.decode(buf.subarray(o + 46, o + 46 + nlen));
    expect(csize).toBe(usize);
    // local header
    expect(v.getUint32(lho, true)).toBe(0x04034b50);
    expect(v.getUint16(lho + 6, true)).toBe(flags);
    expect(v.getUint32(lho + 14, true)).toBe(crc);
    const lnlen = v.getUint16(lho + 26, true);
    const lelen = v.getUint16(lho + 28, true);
    expect(dec.decode(buf.subarray(lho + 30, lho + 30 + lnlen))).toBe(name);
    const start = lho + 30 + lnlen + lelen;
    out.push({ name, flags, method, crc, time, date, data: buf.slice(start, start + csize) });
    o += 46 + nlen + elen + clen;
  }
  return out;
}

const hasUnzip = (() => {
  try {
    execFileSync("unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("crc32", () => {
  it("matches known vectors", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
    expect(crc32(new TextEncoder().encode("The quick brown fox jumps over the lazy dog"))).toBe(0x414fa339);
  });
});

describe("createZip", () => {
  const date = new Date(2024, 4, 17, 13, 45, 30);
  const files = [
    { name: "Hello.md", data: "# Hello\n\nworld\n", date },
    { name: "Ünïcödé 文档 🦊.md", data: "unicode ✓" },
    { name: "trash/Old.md", data: new Uint8Array([0, 1, 2, 255]) },
    { name: "empty.md", data: "" },
  ];
  const zip = createZip(files);

  it("round-trips names, contents and CRCs", () => {
    const parsed = readZip(zip);
    expect(parsed.map((p) => p.name)).toEqual(files.map((f) => f.name));
    parsed.forEach((p, i) => {
      const want = typeof files[i].data === "string" ? new TextEncoder().encode(files[i].data as string) : (files[i].data as Uint8Array);
      expect(p.method).toBe(0);
      expect(p.flags & 0x0800).toBe(0x0800);
      expect(Array.from(p.data)).toEqual(Array.from(want));
      expect(p.crc).toBe(crc32(want));
    });
  });

  it("encodes DOS date/time", () => {
    const p = readZip(zip)[0];
    const dt = dosDateTime(date);
    expect(p.date).toBe(dt.date);
    expect(p.time).toBe(dt.time);
    expect(p.date >> 9).toBe(2024 - 1980);
    expect((p.date >> 5) & 0xf).toBe(5);
    expect(p.date & 0x1f).toBe(17);
    expect(p.time >> 11).toBe(13);
    expect((p.time >> 5) & 0x3f).toBe(45);
    expect((p.time & 0x1f) * 2).toBe(30);
  });

  it("produces an empty but valid archive", () => {
    const z = createZip([]);
    expect(z.length).toBe(22);
    expect(readZip(z)).toEqual([]);
  });

  it.runIf(hasUnzip)("passes `unzip -t` and extracts UTF-8 names", () => {
    const dir = mkdtempSync(join(tmpdir(), "fpzip-"));
    try {
      const path = join(dir, "t.zip");
      writeFileSync(path, zip);
      const test = execFileSync("unzip", ["-t", path], { encoding: "utf8" });
      expect(test).toMatch(/No errors detected/);
      expect(execFileSync("unzip", ["-p", path, "Hello.md"], { encoding: "utf8" })).toBe("# Hello\n\nworld\n");
      const list = execFileSync("unzip", ["-Z1", path], { encoding: "utf8" });
      expect(list).toContain("Ünïcödé 文档 🦊.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildBackupZip", () => {
  it("exports every doc as deduped <title>.md, trashed docs under trash/", async () => {
    const db = await FoxpadDB.open(`zip-backup-${Math.random()}`);
    const vault = await Vault.open(db, { initDocFromMarkdown: (y, md) => markdownIntoYDoc(md, y) });
    try {
      await vault.createDoc({ title: "Notes", markdown: "# Notes\n\none\n" });
      await vault.createDoc({ title: "notes", markdown: "# notes\n\ntwo\n" });
      await vault.createDoc({ title: "a/b: c?", markdown: "x\n" });
      const gone = await vault.createDoc({ title: "Old", markdown: "old\n" });
      vault.deleteDoc(gone);
      const zip = await buildBackupZip({ vault, docMarkdown: async (id) => yDocToMarkdown(await vault.openDoc(id)) });
      const entries = readZip(zip);
      const names = entries.map((e) => e.name).sort();
      // Case-insensitive duplicates get " (2)"; which one depends on listDocs order (updatedAt desc).
      expect(names.map((n) => n.toLowerCase()).sort()).toEqual(["a-b- c-.md", "notes (2).md", "notes.md", "trash/old.md"]);
      const text = (n: string) => new TextDecoder().decode(entries.find((e) => e.name === n)!.data);
      expect(text("trash/Old.md")).toBe("old\n");
      const both = entries.filter((e) => /^notes/i.test(e.name)).map((e) => new TextDecoder().decode(e.data)).join("|");
      expect(both).toContain("one");
      expect(both).toContain("two");
    } finally {
      await vault.close({ discard: true });
      db.close();
    }
  });

  it("exports nested docs under <ancestor>/ folders; root docs and trash/ are unchanged", async () => {
    const db = await FoxpadDB.open(`zip-nested-${Math.random()}`);
    const vault = await Vault.open(db, { initDocFromMarkdown: (y, md) => markdownIntoYDoc(md, y) });
    try {
      await vault.createDoc({ title: "Notes", markdown: "notes\n" });
      const projects = await vault.createDoc({ title: "Projects", markdown: "projects\n" });
      const spec = await vault.createDoc({ title: "Spec", markdown: "spec\n", parentId: projects });
      await vault.createDoc({ title: "API", markdown: "api\n", parentId: spec });
      await vault.createDoc({ title: "spec", markdown: "spec two\n", parentId: projects });
      await vault.createDoc({ title: "a/b", markdown: "slash\n", parentId: spec });
      // A child of a trashed parent is exported under the nearest live ancestor; the trashed parent under trash/.
      const old = await vault.createDoc({ title: "Old", markdown: "old\n", parentId: projects });
      await vault.createDoc({ title: "Kept", markdown: "kept\n", parentId: old });
      vault.deleteDoc(old);
      const zip = await buildBackupZip({ vault, docMarkdown: async (id) => yDocToMarkdown(await vault.openDoc(id)) });
      const entries = readZip(zip);
      expect(entries.map((e) => e.name.toLowerCase()).sort()).toEqual([
        "notes.md",
        "projects.md",
        "projects/kept.md",
        "projects/spec (2).md",
        "projects/spec.md",
        "projects/spec/a-b.md",
        "projects/spec/api.md",
        "trash/old.md",
      ]);
      const text = (n: string) => new TextDecoder().decode(entries.find((e) => e.name === n)!.data);
      expect(text("Notes.md")).toBe("notes\n");
      expect(text("Projects.md")).toBe("projects\n");
      expect(text("Projects/Spec/API.md")).toBe("api\n");
      expect(text("Projects/Spec/a-b.md")).toBe("slash\n");
      expect(text("Projects/Kept.md")).toBe("kept\n");
      expect(text("trash/Old.md")).toBe("old\n");
      const specs = entries.filter((e) => /^Projects\/spec( \(2\))?\.md$/i.test(e.name)).map((e) => new TextDecoder().decode(e.data));
      expect(specs.sort()).toEqual(["spec\n", "spec two\n"]);
    } finally {
      await vault.close({ discard: true });
      db.close();
    }
  });
});
