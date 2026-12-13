// The camera scanner's fallback decoder (qr/decode.js, used where BarcodeDetector is missing, e.g. iOS Safari) reads
// a device-link QR code rendered the way Settings → Sync → Show link renders it (uqr, ecc M), in an RGBA frame.
import decodeQR from "qr/decode.js";
import { encode } from "uqr";
import { describe, expect, it } from "vitest";
import { buildPairingUrl, generateVaultKey } from "../src/client/crypto/e2ee";
import { parsePairingInput } from "../src/client/ui/pairing-input";

/** RGBA frame (grey background) with the QR code drawn at `scale` px/module, offset by (ox, oy). */
function frame(text: string, scale: number, w: number, h: number, ox: number, oy: number, noise = 0): Uint8ClampedArray {
  const qr = encode(text, { ecc: "M", border: 2 });
  const data = new Uint8ClampedArray(w * h * 4);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5) * noise;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const qx = Math.floor((x - ox) / scale);
      const qy = Math.floor((y - oy) / scale);
      const inside = qx >= 0 && qy >= 0 && qx < qr.size && qy < qr.size;
      const v = (inside ? (qr.data[qy][qx] ? 20 : 235) : 140) + rnd();
      const i = (y * w + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = 255;
    }
  return data;
}

describe("QR decoder for the camera scanner", () => {
  const url = buildPairingUrl("https://foxpad.example", generateVaultKey());

  it("decodes a device link QR code in a camera-sized frame", () => {
    const text = decodeQR({ width: 640, height: 480, data: frame(url, 7, 640, 480, 150, 60, 30) });
    expect(text).toBe(url);
    const parsed = parsePairingInput(text);
    expect(parsed.ok).toBe(true);
  });

  it("throws when there is no QR code (the scanner then tries the next frame)", () => {
    const blank = new Uint8ClampedArray(320 * 240 * 4).fill(128);
    expect(() => decodeQR({ width: 320, height: 240, data: blank })).toThrow();
  });
});
