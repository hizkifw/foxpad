import { describe, expect, it } from "vitest";
import {
  buildPairingUrl,
  decryptUpdate,
  deriveVaultKeys,
  encryptUpdate,
  generateAesKey,
  generateVaultKey,
  importAesKey,
  openEnvelope,
  parsePairingHash,
  randomToken,
  sealEnvelope,
  sha256Base64Url,
} from "../src/client/crypto/e2ee";
import { toBase64Url } from "../src/shared/base64";

const enc = new TextEncoder();
const dec = new TextDecoder();
const B64URL = /^[A-Za-z0-9_-]+$/;

describe("deriveVaultKeys", () => {
  it("is deterministic and has the expected shapes", async () => {
    const vk = generateVaultKey();
    expect(vk.length).toBe(32);
    const a = await deriveVaultKeys(vk);
    const b = await deriveVaultKeys(new Uint8Array(vk));
    expect(a.vaultId).toBe(b.vaultId);
    expect(a.authToken).toBe(b.authToken);
    expect(a.vaultId).toHaveLength(22);
    expect(a.authToken).toHaveLength(43);
    expect(a.vaultId).toMatch(B64URL);
    expect(a.authToken).toMatch(B64URL);
    expect(a.encKey.extractable).toBe(false);
    expect(a.encKey.usages.sort()).toEqual(["decrypt", "encrypt"]);
    // keys derived twice interoperate
    const env = await encryptUpdate(a, "doc", enc.encode("x"));
    expect(dec.decode(await decryptUpdate(b, "doc", env))).toBe("x");
  });

  it("differs for different vault keys", async () => {
    const a = await deriveVaultKeys(generateVaultKey());
    const b = await deriveVaultKeys(generateVaultKey());
    expect(a.vaultId).not.toBe(b.vaultId);
    expect(a.authToken).not.toBe(b.authToken);
  });

  it("rejects wrong-length vault keys", async () => {
    await expect(deriveVaultKeys(new Uint8Array(16))).rejects.toThrow();
  });
});

describe("update envelopes", () => {
  it("round-trips with the documented format", async () => {
    const keys = await deriveVaultKeys(generateVaultKey());
    const pt = enc.encode("hello foxpad");
    const env = await encryptUpdate(keys, "docA", pt);
    expect(env[0]).toBe(0x01);
    expect(env.length).toBe(1 + 12 + pt.length + 16);
    expect(await decryptUpdate(keys, "docA", env)).toEqual(pt);
    // random IV
    const env2 = await encryptUpdate(keys, "docA", pt);
    expect(toBase64Url(env2)).not.toBe(toBase64Url(env));
  });

  it("fails with the wrong key", async () => {
    const a = await deriveVaultKeys(generateVaultKey());
    const b = await deriveVaultKeys(generateVaultKey());
    const env = await encryptUpdate(a, "docA", enc.encode("secret"));
    await expect(decryptUpdate({ ...a, encKey: b.encKey }, "docA", env)).rejects.toThrow();
  });

  it("binds docId and vaultId via AAD", async () => {
    const keys = await deriveVaultKeys(generateVaultKey());
    const env = await encryptUpdate(keys, "docA", enc.encode("secret"));
    await expect(decryptUpdate(keys, "docB", env)).rejects.toThrow();
    await expect(decryptUpdate({ ...keys, vaultId: "other" }, "docA", env)).rejects.toThrow();
  });

  it("detects bit flips anywhere", async () => {
    const keys = await deriveVaultKeys(generateVaultKey());
    const env = await encryptUpdate(keys, "docA", enc.encode("secret payload"));
    for (const i of [1, 5, 13, env.length - 1]) {
      const t = new Uint8Array(env);
      t[i] ^= 0x01;
      await expect(decryptUpdate(keys, "docA", t)).rejects.toThrow();
    }
  });

  it("rejects bad version byte and short input", async () => {
    const keys = await deriveVaultKeys(generateVaultKey());
    const env = await encryptUpdate(keys, "docA", enc.encode("x"));
    const bad = new Uint8Array(env);
    bad[0] = 0x02;
    await expect(decryptUpdate(keys, "docA", bad)).rejects.toThrow(/version/);
    await expect(decryptUpdate(keys, "docA", env.slice(0, 20))).rejects.toThrow(/short/);
    await expect(decryptUpdate(keys, "docA", new Uint8Array(0))).rejects.toThrow();
  });
});

describe("pairing", () => {
  it("round-trips through the URL hash", () => {
    const vk = generateVaultKey();
    const url = buildPairingUrl("https://foxpad.example", vk);
    expect(url.startsWith("https://foxpad.example/#pair=")).toBe(true);
    const hash = new URL(url).hash;
    expect(parsePairingHash(hash)).toEqual(vk);
    expect(parsePairingHash(hash.slice(1))).toEqual(vk);
  });

  it("rejects bad input", () => {
    expect(parsePairingHash("")).toBeNull();
    expect(parsePairingHash("#pair=")).toBeNull();
    expect(parsePairingHash("#pair=" + toBase64Url(new Uint8Array(31)))).toBeNull();
    expect(parsePairingHash("#pair=" + toBase64Url(new Uint8Array(33)))).toBeNull();
    expect(parsePairingHash("#pair=not*valid")).toBeNull();
    expect(parsePairingHash("#other=" + toBase64Url(new Uint8Array(32)))).toBeNull();
  });
});

describe("generic helpers", () => {
  it("share key export/import round-trip with seal/open", async () => {
    const { key, raw } = await generateAesKey();
    expect(raw.length).toBe(32);
    const aad = enc.encode("share:slug123");
    const env = await sealEnvelope(key, enc.encode("{\"title\":\"t\"}"), aad);
    const imported = await importAesKey(raw);
    expect(dec.decode(await openEnvelope(imported, env, aad))).toBe("{\"title\":\"t\"}");
    await expect(openEnvelope(imported, env, enc.encode("share:other"))).rejects.toThrow();
    const exported = new Uint8Array(await crypto.subtle.exportKey("raw", key));
    expect(exported).toEqual(raw);
  });

  it("randomToken and sha256Base64Url", async () => {
    expect(randomToken()).toHaveLength(43);
    expect(randomToken(16)).toHaveLength(22);
    expect(randomToken()).not.toBe(randomToken());
    // SHA-256("abc")
    expect(await sha256Base64Url("abc")).toBe("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
    expect(await sha256Base64Url(enc.encode("abc"))).toBe(await sha256Base64Url("abc"));
  });
});
