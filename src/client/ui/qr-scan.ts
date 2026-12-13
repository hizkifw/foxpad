/**
 * Camera QR scanner dialog. Loaded on demand (dynamic import) only when the user presses "Scan QR code", so neither
 * the camera code nor the decoder weighs on the app or settings bundles.
 *
 * Frames come from getUserMedia (back camera) into a <video playsinline muted> (playsinline is required on iOS or
 * Safari goes fullscreen). Decoding uses the native BarcodeDetector where it exists (Chrome on Android/macOS);
 * elsewhere, iOS Safari included, the pure-JS decoder from `qr/decode.js` is loaded lazily as its own chunk. No
 * workers, no wasm, no blob: URLs, so the page CSP needs nothing extra.
 */
import "../styles/qr-scan.css";
import { h, openDialog } from "./dialog";

export type ScanResult = { kind: "text"; text: string } | { kind: "paste" } | null;

export interface ScanOptions {
  /** Checks a decoded text. Returns an error message to show (scanning continues), or null to accept it. */
  check(text: string): string | null;
}

/** Longest side of the frame handed to the JS decoder (QR codes on a phone screen decode fine at this size). */
const MAX_SIDE = 720;
const FRAME_INTERVAL_MS = 120;

interface NativeDetector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}
interface NativeDetectorClass {
  new (opts: { formats: string[] }): NativeDetector;
  getSupportedFormats?(): Promise<string[]>;
}

async function nativeDetector(): Promise<NativeDetector | null> {
  const BD = (globalThis as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector;
  if (!BD) return null;
  try {
    const formats = (await BD.getSupportedFormats?.()) ?? ["qr_code"];
    return formats.includes("qr_code") ? new BD({ formats: ["qr_code"] }) : null;
  } catch {
    return null;
  }
}

function cameraError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return "Foxpad isn't allowed to use the camera. Allow camera access for this site (on iPhone: Settings → Safari → Camera, or answer the prompt), or paste the link instead.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return "No camera found on this device. Paste the link instead.";
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return "The camera is in use by another app or couldn't start. Close other apps using it and try again, or paste the link instead.";
  }
  return "The camera couldn't be started. Paste the link instead.";
}

/** Opens the scanner. Resolves with the first accepted QR text, `{kind:"paste"}` if the user switched to Paste link, or null. */
export function scanQrCode(opts: ScanOptions): Promise<ScanResult> {
  return new Promise((resolve) => {
    let result: ScanResult = null;
    let stream: MediaStream | null = null;
    let timer = 0;
    let closed = false;

    const video = h("video", { class: "fp-scan-video", playsinline: true, muted: true, autoplay: true, "aria-label": "Camera preview" });
    // Attributes alone aren't always enough for iOS: set the properties too.
    video.muted = true;
    video.playsInline = true;
    const frame = h("div", { class: "fp-scan-frame" }, video, h("div", { class: "fp-scan-target", "aria-hidden": "true" }));
    const msg = h("p", { class: "fp-inline-msg fp-scan-msg", role: "status", "aria-live": "polite", text: "Starting the camera…" });
    const paste = h("button", { type: "button", class: "fp-btn", text: "Paste link instead" });
    const cancel = h("button", { type: "button", class: "fp-btn", text: "Cancel" });

    const d = openDialog({
      title: "Scan QR code",
      className: "fp-scan-dialog",
      initialFocus: () => cancel,
      onClose: () => {
        closed = true;
        clearTimeout(timer);
        stopCamera();
        resolve(result);
      },
    });
    d.body.append(
      h("p", { class: "fp-muted", text: "On the device that has your docs, open Settings → Sync → Show link, then point this camera at its QR code." }),
      frame,
      msg,
    );
    d.footer().append(paste, cancel);
    paste.addEventListener("click", () => {
      result = { kind: "paste" };
      d.close();
    });
    cancel.addEventListener("click", () => d.close());

    function stopCamera(): void {
      for (const t of stream?.getTracks() ?? []) t.stop();
      stream = null;
      video.srcObject = null;
    }

    function fail(text: string): void {
      stopCamera();
      frame.hidden = true;
      msg.textContent = text;
      msg.classList.add("fp-error");
      paste.classList.add("fp-btn-primary");
      paste.focus();
    }

    void (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        fail(
          window.isSecureContext
            ? "This browser can't use the camera here. Paste the link instead."
            : "The camera only works over HTTPS. Paste the link instead.",
        );
        return;
      }
      try {
        const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
        if (closed) {
          for (const t of s.getTracks()) t.stop();
          return;
        }
        stream = s;
        video.srcObject = s;
        await video.play().catch(() => undefined); // autoplay covers it; play() can reject on iOS before metadata
      } catch (err) {
        if (!closed) fail(cameraError(err));
        return;
      }

      let decode: (source: HTMLVideoElement) => Promise<string | null>;
      const native = await nativeDetector();
      if (native) {
        decode = async (source) => (await native.detect(source))[0]?.rawValue ?? null;
      } else {
        let decodeQR: (typeof import("qr/decode.js"))["default"];
        try {
          decodeQR = (await import("qr/decode.js")).default;
        } catch (err) {
          console.warn("[foxpad] QR decoder failed to load", err);
          if (!closed) fail(navigator.onLine === false ? "Scanning needs a connection the first time. Paste the link instead." : "The QR decoder couldn't be loaded. Paste the link instead.");
          return;
        }
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          fail("This browser can't read camera frames. Paste the link instead.");
          return;
        }
        decode = async (source) => {
          const vw = source.videoWidth;
          const vh = source.videoHeight;
          if (!vw || !vh) return null;
          const scale = Math.min(1, MAX_SIDE / Math.max(vw, vh));
          canvas.width = Math.round(vw * scale);
          canvas.height = Math.round(vh * scale);
          ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          try {
            return decodeQR({ width: img.width, height: img.height, data: img.data });
          } catch {
            return null; // no QR code in this frame
          }
        };
      }
      if (closed) return;
      msg.textContent = "Point the camera at the QR code.";

      const tick = async () => {
        if (closed) return;
        let text: string | null = null;
        if (video.readyState >= video.HAVE_CURRENT_DATA) {
          try {
            text = await decode(video);
          } catch {
            text = null;
          }
        }
        if (closed) return;
        if (text) {
          const problem = opts.check(text);
          if (!problem) {
            result = { kind: "text", text };
            d.close();
            return;
          }
          msg.textContent = problem;
          msg.classList.add("fp-error");
        }
        timer = window.setTimeout(() => void tick(), FRAME_INTERVAL_MS);
      };
      void tick();
    })();
  });
}
