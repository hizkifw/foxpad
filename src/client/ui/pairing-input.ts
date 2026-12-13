/**
 * Reads a device link typed, pasted or scanned inside the app: the full pairing URL from any origin (only its
 * `#pair=` part matters) or just the raw base64url vault key.
 */
import { parsePairingHash } from "../crypto/e2ee";

export type PairingInput = { ok: true; key: Uint8Array } | { ok: false; error: string };

export function parsePairingInput(input: string): PairingInput {
  // Links copied out of chat apps or mail can pick up line breaks, spaces or surrounding <…> / quotes.
  const text = String(input ?? "").replace(/\s+/g, "").replace(/^[<"'(\[]+|[>"')\].,;]+$/g, "");
  if (!text) return { ok: false, error: "Paste the device link from your other device." };
  const fromLink = /(?:^|[#&?])pair=([^&]*)/.exec(text);
  // A bare key is ~43 base64url characters; shorter words are just not a link.
  const candidate = fromLink ? fromLink[1] : /^[A-Za-z0-9_-]{36,}=?$/.test(text) ? text.replace(/=$/, "") : null;
  if (candidate === null) {
    return { ok: false, error: "That isn't a Foxpad device link. It should look like https://…/#pair=…" };
  }
  const key = parsePairingHash(`#pair=${candidate}`);
  if (!key) return { ok: false, error: "This device link is incomplete or damaged. Copy it again from your other device." };
  return { ok: true, key };
}
