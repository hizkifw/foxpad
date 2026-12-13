// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { buildPairingUrl, generateVaultKey } from "../src/client/crypto/e2ee";
import { toBase64Url } from "../src/shared/base64";
import { parsePairingInput } from "../src/client/ui/pairing-input";

const key = generateVaultKey();
const b64 = toBase64Url(key);

function ok(input: string): Uint8Array {
  const r = parsePairingInput(input);
  if (!r.ok) throw new Error(`rejected ${JSON.stringify(input)}: ${r.error}`);
  return r.key;
}
function err(input: string): string {
  const r = parsePairingInput(input);
  if (r.ok) throw new Error(`accepted ${JSON.stringify(input)}`);
  return r.error;
}

describe("parsePairingInput (Paste link / scanned QR)", () => {
  it("accepts the full device link, from any origin", () => {
    expect(ok(buildPairingUrl("https://foxpad.example", key))).toEqual(key);
    expect(ok(`http://localhost:8787/#pair=${b64}`)).toEqual(key);
    expect(ok(`https://other.example/some/path?x=1#pair=${b64}`)).toEqual(key);
  });

  it("accepts the hash alone and the raw key", () => {
    expect(ok(`#pair=${b64}`)).toEqual(key);
    expect(ok(`pair=${b64}`)).toEqual(key);
    expect(ok(b64)).toEqual(key);
  });

  it("tolerates whitespace, line breaks and wrapping punctuation from copy & paste", () => {
    expect(ok(`  https://foxpad.example/#pair=${b64.slice(0, 20)}\n${b64.slice(20)}  `)).toEqual(key);
    expect(ok(`<https://foxpad.example/#pair=${b64}>`)).toEqual(key);
    expect(ok(`"${b64}".`)).toEqual(key);
  });

  it("rejects empty input, garbage and other links with a message", () => {
    expect(err("")).toMatch(/Paste the device link/);
    expect(err("   ")).toMatch(/Paste the device link/);
    expect(err("hello world!")).toMatch(/isn't a Foxpad device link/);
    expect(err("definitely not a link")).toMatch(/isn't a Foxpad device link/);
    expect(err("https://foxpad.example/")).toMatch(/isn't a Foxpad device link/);
    expect(err("https://example.com/#share=abc")).toMatch(/isn't a Foxpad device link/);
  });

  it("rejects truncated or over-long keys as damaged", () => {
    expect(err(`https://foxpad.example/#pair=${b64.slice(0, 30)}`)).toMatch(/incomplete or damaged/);
    expect(err(`https://foxpad.example/#pair=`)).toMatch(/incomplete or damaged/);
    expect(err(`#pair=${b64}AAAA`)).toMatch(/incomplete or damaged/);
    expect(err(b64.slice(0, 42))).toMatch(/incomplete or damaged/);
    expect(err(`https://foxpad.example/#pair=${b64}!x`)).toMatch(/incomplete or damaged/);
  });
});
