/**
 * Tiny zero-dependency ZIP writer (STORE method only, no compression, no ZIP64).
 * Good enough for Markdown backups: names are UTF-8 (general purpose flag bit 11), CRC-32 per entry,
 * DOS timestamps in local time.
 */

export interface ZipEntry {
  name: string;
  data: Uint8Array | string;
  date?: Date;
}

const CRC_TABLE = /* @__PURE__ */ (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** DOS date/time (local time; clamped to the 1980..2107 range the format supports). */
export function dosDateTime(d: Date): { date: number; time: number } {
  let year = d.getFullYear();
  if (year < 1980) return { date: (0 << 9) | (1 << 5) | 1, time: 0 };
  if (year > 2107) year = 2107;
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  };
}

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const FLAG_UTF8 = 0x0800;
const VERSION = 20; // 2.0
const MADE_BY_UNIX = (3 << 8) | VERSION;

export function createZip(files: ZipEntry[]): Uint8Array {
  if (files.length > 0xffff) throw new Error("too many zip entries");
  const enc = new TextEncoder();
  const now = new Date();
  const prepared = files.map((f) => {
    const name = enc.encode(f.name.replace(/\\/g, "/").replace(/^\/+/, ""));
    if (name.length > 0xffff) throw new Error("zip entry name too long");
    const data = typeof f.data === "string" ? enc.encode(f.data) : f.data;
    return { name, data, crc: crc32(data), dt: dosDateTime(f.date ?? now), offset: 0 };
  });

  let localSize = 0;
  let centralBytes = 0;
  for (const p of prepared) {
    localSize += 30 + p.name.length + p.data.length;
    centralBytes += 46 + p.name.length;
  }
  const total = localSize + centralBytes + 22;
  if (total > 0xffffffff) throw new Error("zip too large");

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let o = 0;
  const u16 = (v: number) => {
    view.setUint16(o, v, true);
    o += 2;
  };
  const u32 = (v: number) => {
    view.setUint32(o, v >>> 0, true);
    o += 4;
  };

  for (const p of prepared) {
    p.offset = o;
    u32(LOCAL_SIG);
    u16(VERSION); // version needed to extract
    u16(FLAG_UTF8);
    u16(0); // method: store
    u16(p.dt.time);
    u16(p.dt.date);
    u32(p.crc);
    u32(p.data.length); // compressed size
    u32(p.data.length); // uncompressed size
    u16(p.name.length);
    u16(0); // extra length
    out.set(p.name, o);
    o += p.name.length;
    out.set(p.data, o);
    o += p.data.length;
  }

  const centralStart = o;
  for (const p of prepared) {
    u32(CENTRAL_SIG);
    u16(MADE_BY_UNIX); // version made by: Unix, 2.0 (keeps unzip from applying OEM code-page conversion to names)
    u16(VERSION);
    u16(FLAG_UTF8);
    u16(0);
    u16(p.dt.time);
    u16(p.dt.date);
    u32(p.crc);
    u32(p.data.length);
    u32(p.data.length);
    u16(p.name.length);
    u16(0); // extra
    u16(0); // comment
    u16(0); // disk number start
    u16(0); // internal attrs
    u32((0o100644 << 16) >>> 0); // external attrs: regular file, rw-r--r--
    u32(p.offset);
    out.set(p.name, o);
    o += p.name.length;
  }

  const centralSize = o - centralStart;
  u32(EOCD_SIG);
  u16(0); // this disk
  u16(0); // disk with central dir
  u16(prepared.length);
  u16(prepared.length);
  u32(centralSize);
  u32(centralStart);
  u16(0); // comment length
  return out;
}

/** Triggers a browser download of `blob`. */
export function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
