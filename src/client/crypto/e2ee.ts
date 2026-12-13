/**
 * Foxpad end-to-end encryption primitives (Web Crypto only).
 *
 * Vault key (32 random bytes) --HKDF-SHA-256(salt "foxpad-v1")--> vaultId / authToken / encKey.
 * Envelope format: [0x01][12-byte IV][AES-256-GCM ciphertext + 16-byte tag].
 */
import { fromBase64Url, toBase64Url } from "../../shared/base64";

const ENVELOPE_VERSION = 0x01;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const VAULT_KEY_LENGTH = 32;

const enc = new TextEncoder();
const HKDF_SALT = enc.encode("foxpad-v1");

function subtle(): SubtleCrypto {
  const c = globalThis.crypto;
  if (!c?.subtle) throw new Error("Web Crypto (crypto.subtle) is not available in this context");
  return c.subtle;
}

/** Web Crypto typings want ArrayBuffer-backed views; our Uint8Arrays always are. */
function bs(u: Uint8Array): BufferSource {
  return u as unknown as BufferSource;
}

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function generateVaultKey(): Uint8Array {
  return randomBytes(VAULT_KEY_LENGTH);
}

export interface VaultKeys {
  vaultId: string;
  authToken: string;
  encKey: CryptoKey;
}

async function hkdfBase(vaultKey: Uint8Array): Promise<CryptoKey> {
  if (!(vaultKey instanceof Uint8Array) || vaultKey.length !== VAULT_KEY_LENGTH) {
    throw new Error(`vault key must be ${VAULT_KEY_LENGTH} bytes`);
  }
  return subtle().importKey("raw", bs(vaultKey), "HKDF", false, ["deriveBits", "deriveKey"]);
}

function hkdfParams(info: string): HkdfParams {
  return { name: "HKDF", hash: "SHA-256", salt: bs(HKDF_SALT), info: bs(enc.encode(info)) };
}

export async function deriveVaultKeys(vaultKey: Uint8Array): Promise<VaultKeys> {
  const base = await hkdfBase(vaultKey);
  const [idBits, tokenBits, encKey] = await Promise.all([
    subtle().deriveBits(hkdfParams("vault-id"), base, 16 * 8),
    subtle().deriveBits(hkdfParams("auth-token"), base, 32 * 8),
    subtle().deriveKey(hkdfParams("enc-key"), base, { name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]),
  ]);
  return {
    vaultId: toBase64Url(new Uint8Array(idBits)),
    authToken: toBase64Url(new Uint8Array(tokenBits)),
    encKey,
  };
}

/** Encrypts `plaintext` into a versioned envelope bound to `aad`. */
export async function sealEnvelope(key: CryptoKey, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const iv = randomBytes(IV_LENGTH);
  const ct = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv: bs(iv), additionalData: bs(aad), tagLength: TAG_LENGTH * 8 },
      key,
      bs(plaintext),
    ),
  );
  const out = new Uint8Array(1 + IV_LENGTH + ct.length);
  out[0] = ENVELOPE_VERSION;
  out.set(iv, 1);
  out.set(ct, 1 + IV_LENGTH);
  return out;
}

/** Decrypts an envelope produced by sealEnvelope. Throws on bad version, truncation, wrong key or AAD mismatch. */
export async function openEnvelope(key: CryptoKey, envelope: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  if (!(envelope instanceof Uint8Array) || envelope.length < 1 + IV_LENGTH + TAG_LENGTH) {
    throw new Error("envelope too short");
  }
  if (envelope[0] !== ENVELOPE_VERSION) {
    throw new Error(`unsupported envelope version ${envelope[0]}`);
  }
  const iv = envelope.slice(1, 1 + IV_LENGTH);
  const ct = envelope.slice(1 + IV_LENGTH);
  try {
    const pt = await subtle().decrypt(
      { name: "AES-GCM", iv: bs(iv), additionalData: bs(aad), tagLength: TAG_LENGTH * 8 },
      key,
      bs(ct),
    );
    return new Uint8Array(pt);
  } catch {
    throw new Error("decryption failed (wrong key or tampered data)");
  }
}

function docAad(keys: VaultKeys, docId: string): Uint8Array {
  return enc.encode(`${keys.vaultId}:${docId}`);
}

export function encryptUpdate(keys: VaultKeys, docId: string, plaintext: Uint8Array): Promise<Uint8Array> {
  return sealEnvelope(keys.encKey, plaintext, docAad(keys, docId));
}

export function decryptUpdate(keys: VaultKeys, docId: string, envelope: Uint8Array): Promise<Uint8Array> {
  return openEnvelope(keys.encKey, envelope, docAad(keys, docId));
}

export function buildPairingUrl(origin: string, vaultKey: Uint8Array): string {
  return `${origin.replace(/\/+$/, "")}/#pair=${toBase64Url(vaultKey)}`;
}

/** Accepts "#pair=<b64url>" or "pair=<b64url>"; returns the 32-byte vault key or null. */
export function parsePairingHash(hash: string): Uint8Array | null {
  if (typeof hash !== "string") return null;
  const m = /^#?pair=([A-Za-z0-9_-]+)$/.exec(hash.trim());
  if (!m) return null;
  try {
    const bytes = fromBase64Url(m[1]);
    return bytes.length === VAULT_KEY_LENGTH ? bytes : null;
  } catch {
    return null;
  }
}

export async function sha256Base64Url(input: string | Uint8Array): Promise<string> {
  const data = typeof input === "string" ? enc.encode(input) : input;
  return toBase64Url(new Uint8Array(await subtle().digest("SHA-256", bs(data))));
}

/** Random extractable AES-256-GCM key, plus its raw bytes (e.g. for share links). */
export async function generateAesKey(): Promise<{ key: CryptoKey; raw: Uint8Array }> {
  const raw = randomBytes(32);
  const key = await importAesKey(raw);
  return { key, raw };
}

export function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error("AES key must be 32 bytes");
  return subtle().importKey("raw", bs(raw), { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}

export function randomToken(bytes = 32): string {
  return toBase64Url(randomBytes(bytes));
}
