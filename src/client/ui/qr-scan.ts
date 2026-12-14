/**
 * Inline camera QR scanner. Loaded on demand (dynamic import) only when the user presses "Scan QR code", so neither
 * the camera code nor the decoder weighs on the app, settings, or link-device bundles.
 *
 * Frames come from getUserMedia (preferring the back camera, falling back to any camera) into a
 * `<video playsinline muted autoplay>` element. Startup explicitly waits for real frames (`videoWidth > 0`), retries
 * `video.play()` across metadata/canplay/unmute/visibility events, and automatically re-acquires the stream once if
 * the first post-permission stream stalls (a common iOS Safari / Android PWA quirk right after granting camera access).
 * Decoding uses native BarcodeDetector where available, falling back to lazily-loaded pure-JS `qr/decode.js`.
 */
import "../styles/qr-scan.css";
import { h } from "./dialog";

export interface MountScanOptions {
  /** Checks a decoded text. Returns an error message to show (scanning continues), or null to accept it. */
  check(text: string): string | null;
  /** Called once with the first accepted QR text (after camera is stopped). */
  onScan(text: string): void;
  /** Called when the user closes the scanner view (after camera is stopped). */
  onStop(): void;
  /** Called when camera startup fails so the host UI can guide the user to paste a link. */
  onFail?(): void;
  /** Timing overrides (used by tests). */
  startupTimeoutMs?: number;
  retryDelayMs?: number;
}

export interface ScannerHandle {
  stop(): void;
}

/** Longest side of the frame handed to the JS decoder (QR codes on a phone screen decode fine at this size). */
const MAX_SIDE = 720;
const FRAME_INTERVAL_MS = 120;
const STARTUP_TIMEOUT_MS = 2500;
const RETRY_DELAY_MS = 150;
const HAVE_METADATA = 1;
const HAVE_CURRENT_DATA = 2;

interface NativeDetector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}
interface NativeDetectorClass {
  new (opts: { formats: string[] }): NativeDetector;
  getSupportedFormats?(): Promise<string[]>;
}

type FrameDecoder = (source: HTMLVideoElement) => Promise<string | null>;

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

async function createDecoder(): Promise<{ ok: true; decode: FrameDecoder } | { ok: false; error: string }> {
  const native = await nativeDetector();
  if (native) {
    return {
      ok: true,
      decode: async (source) => (await native.detect(source))[0]?.rawValue ?? null,
    };
  }
  let decodeQR: (typeof import("qr/decode.js"))["default"];
  try {
    decodeQR = (await import("qr/decode.js")).default;
  } catch (err) {
    console.warn("[foxpad] QR decoder failed to load", err);
    return {
      ok: false,
      error:
        navigator.onLine === false
          ? "Connect to load the QR scanner, or paste the link below."
          : "Couldn't load the QR scanner. Paste the link below.",
    };
  }
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    return { ok: false, error: "Camera unavailable in this browser. Paste the link below." };
  }
  return {
    ok: true,
    decode: async (source) => {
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
    },
  };
}

function cameraError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return "Camera access is blocked. Allow it in your browser settings, or paste the link below.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return "No camera found. Paste the link below.";
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return "Camera is busy or unavailable. Close other apps using it, or paste the link below.";
  }
  return "Couldn't start the camera. Paste the link below.";
}

async function requestCameraStream(): Promise<MediaStream> {
  const md = navigator.mediaDevices;
  try {
    return await md.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    // Some browsers/devices (or first-permission-grant before camera labels exist) reject facingMode constraints.
    if (name === "OverconstrainedError" || name === "NotFoundError") {
      return md.getUserMedia({ video: true, audio: false });
    }
    throw err;
  }
}

type VideoStartState = "playing" | "paused" | "stalled" | "ended" | "stopped";

function hasLiveFrame(video: HTMLVideoElement): boolean {
  return !video.paused && video.readyState >= HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0;
}

/**
 * Mounts the live QR camera scanner into `container` and starts capturing.
 * Always call `handle.stop()` when closing the host dialog or switching tabs to release the camera immediately.
 */
export function mountQrScanner(container: HTMLElement, opts: MountScanOptions): ScannerHandle {
  const startupTimeoutMs = opts.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
  const retryDelayMs = opts.retryDelayMs ?? RETRY_DELAY_MS;

  let stream: MediaStream | null = null;
  let timer = 0;
  let stopped = false;
  let runId = 0;
  let activeCleanup: (() => void) | null = null;
  let decoderPromise: Promise<{ ok: true; decode: FrameDecoder } | { ok: false; error: string }> | null = null;
  let scanning = false;

  const video = h("video", {
    class: "fp-scan-video",
    playsinline: true,
    "webkit-playsinline": true,
    muted: true,
    autoplay: true,
    "aria-label": "Camera preview",
  });
  // Attributes alone aren't always enough on iOS WebKit: set the DOM properties explicitly too.
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.autoplay = true;

  const tapBtn = h("button", { type: "button", class: "fp-btn fp-btn-primary fp-scan-tap", text: "Tap to start camera" });
  tapBtn.hidden = true;

  const frame = h(
    "div",
    { class: "fp-scan-frame" },
    video,
    h("div", { class: "fp-scan-target", "aria-hidden": "true" }),
    tapBtn,
  );
  const msg = h("p", { class: "fp-inline-msg fp-scan-msg", role: "status", "aria-live": "polite", text: "Starting camera…" });
  const retryBtn = h("button", { type: "button", class: "fp-btn", text: "Try again" });
  retryBtn.hidden = true;
  const stopBtn = h("button", { type: "button", class: "fp-btn", text: "Stop camera" });
  const actions = h("div", { class: "fp-row fp-scan-actions" }, retryBtn, stopBtn);
  const root = h("div", { class: "fp-scan-box" }, frame, msg, actions);

  container.replaceChildren(root);

  function setMessage(text: string, isError = false): void {
    msg.textContent = text;
    msg.classList.toggle("fp-error", isError);
  }

  function releaseStream(): void {
    clearTimeout(timer);
    timer = 0;
    scanning = false;
    activeCleanup?.();
    activeCleanup = null;
    for (const t of stream?.getTracks() ?? []) t.stop();
    stream = null;
    video.srcObject = null;
  }

  function stop(notifyHost = false): void {
    if (stopped) return;
    stopped = true;
    runId++;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    releaseStream();
    root.remove();
    if (notifyHost) opts.onStop();
  }

  function fail(text: string, canRetry = true): void {
    releaseStream();
    frame.hidden = true;
    tapBtn.hidden = true;
    retryBtn.hidden = !canRetry;
    stopBtn.hidden = true;
    setMessage(text, true);
    opts.onFail?.();
  }

  /** Attaches `s` to `video` and waits until frames actually flow, retrying play() across mobile lifecycle events. */
  function attachAndStart(s: MediaStream, mine: number): Promise<VideoStartState> {
    return new Promise((resolve) => {
      let settled = false;
      let playBlocked = false;
      const track = s.getVideoTracks()[0];

      const finish = (state: VideoStartState) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(state);
      };

      const tryPlay = () => {
        if (settled || stopped || mine !== runId) return;
        if (hasLiveFrame(video)) return finish("playing");
        if (video.readyState >= HAVE_METADATA) playBlocked = false;
        const p = video.play();
        if (p && typeof p.then === "function") {
          p.then(
            () => {
              if (!settled && hasLiveFrame(video)) finish("playing");
            },
            (err: unknown) => {
              if (settled || stopped || mine !== runId) return;
              const name = (err as { name?: string } | null)?.name;
              if (name === "NotAllowedError") {
                playBlocked = true;
                if (video.readyState >= HAVE_METADATA && video.paused) finish("paused");
              }
            },
          );
        }
      };

      const checkReady = () => {
        if (settled || stopped || mine !== runId) return;
        if (hasLiveFrame(video)) {
          finish("playing");
        } else if (video.paused && !playBlocked) {
          tryPlay();
        }
      };

      const onEnded = () => finish("ended");
      const onVis = () => {
        if (!document.hidden) tryPlay();
      };

      const poll = window.setInterval(checkReady, 120);
      const timeout = window.setTimeout(() => {
        if (hasLiveFrame(video)) finish("playing");
        else if (playBlocked && video.paused && video.readyState >= HAVE_METADATA) finish("paused");
        else finish("stalled");
      }, startupTimeoutMs);

      const cleanup = () => {
        clearInterval(poll);
        clearTimeout(timeout);
        video.removeEventListener("loadedmetadata", tryPlay);
        video.removeEventListener("canplay", tryPlay);
        video.removeEventListener("loadeddata", checkReady);
        video.removeEventListener("playing", checkReady);
        video.removeEventListener("timeupdate", checkReady);
        video.removeEventListener("resize", checkReady);
        track?.removeEventListener("unmute", tryPlay);
        track?.removeEventListener("ended", onEnded);
        document.removeEventListener("visibilitychange", onVis);
        if (activeCleanup === cancelCleanup) activeCleanup = null;
      };
      const cancelCleanup = () => finish("stopped");
      activeCleanup = cancelCleanup;

      video.addEventListener("loadedmetadata", tryPlay);
      video.addEventListener("canplay", tryPlay);
      video.addEventListener("loadeddata", checkReady);
      video.addEventListener("playing", checkReady);
      video.addEventListener("timeupdate", checkReady);
      video.addEventListener("resize", checkReady);
      track?.addEventListener("unmute", tryPlay);
      track?.addEventListener("ended", onEnded);
      document.addEventListener("visibilitychange", onVis);

      video.srcObject = s;
      if (track?.readyState === "ended") {
        finish("ended");
        return;
      }
      tryPlay();
    });
  }

  async function beginDecodeLoop(mine: number): Promise<void> {
    if (stopped || mine !== runId) return;
    decoderPromise ??= createDecoder();
    const dec = await decoderPromise;
    if (stopped || mine !== runId) return;
    if (!dec.ok) {
      fail(dec.error, false);
      return;
    }
    tapBtn.hidden = true;
    scanning = true;
    setMessage("Point camera at the QR code.");

    const tick = async () => {
      if (stopped || mine !== runId) return;
      let text: string | null = null;
      if (hasLiveFrame(video)) {
        try {
          text = await dec.decode(video);
        } catch {
          text = null;
        }
      }
      if (stopped || mine !== runId) return;
      if (text) {
        const problem = opts.check(text);
        if (!problem) {
          stop(false);
          opts.onScan(text);
          return;
        }
        setMessage(problem, true);
      }
      timer = window.setTimeout(() => void tick(), FRAME_INTERVAL_MS);
    };
    void tick();
  }

  /** Resumes the preview automatically if iOS/mobile pauses the stream when returning from another app. */
  function onVisibilityChange(): void {
    if (stopped || document.hidden || !stream) return;
    const track = stream.getVideoTracks()[0];
    if (!track || track.readyState === "ended") {
      void start();
      return;
    }
    if (video.paused) {
      const p = video.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => {
          if (!stopped && video.paused) {
            tapBtn.hidden = false;
            setMessage("Tap to resume the camera.");
          }
        });
      }
    }
  }
  document.addEventListener("visibilitychange", onVisibilityChange);

  async function start(): Promise<void> {
    const mine = ++runId;
    releaseStream();
    frame.hidden = false;
    tapBtn.hidden = true;
    retryBtn.hidden = true;
    stopBtn.hidden = false;
    setMessage("Starting camera…");

    if (!navigator.mediaDevices?.getUserMedia) {
      fail(
        window.isSecureContext
          ? "Camera unavailable in this browser. Paste the link below."
          : "Camera requires HTTPS. Paste the link below.",
        false,
      );
      return;
    }

    // Attempt up to 2 times: right after the first OS permission grant on iOS/Android, the initial stream
    // occasionally never yields frames or ends immediately; re-requesting once (without re-prompting) fixes it.
    for (let attempt = 0; attempt < 2; attempt++) {
      let s: MediaStream;
      try {
        s = await requestCameraStream();
      } catch (err) {
        if (!stopped && mine === runId) fail(cameraError(err));
        return;
      }
      if (stopped || mine !== runId) {
        for (const t of s.getTracks()) t.stop();
        return;
      }
      stream = s;
      // Load the QR decoder in parallel while the camera warms up.
      decoderPromise ??= createDecoder();

      const state = await attachAndStart(s, mine);
      if (stopped || mine !== runId || state === "stopped") return;

      if (state === "playing") {
        await beginDecodeLoop(mine);
        return;
      }
      if (state === "paused") {
        // Autoplay was blocked after the permission dialog: let a direct tap resume with a fresh user gesture.
        tapBtn.hidden = false;
        setMessage("Tap the preview to start the camera.");
        return;
      }
      // "stalled" or "ended": release and retry once automatically.
      releaseStream();
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
        if (stopped || mine !== runId) return;
      }
    }

    if (!stopped && mine === runId) {
      fail("Camera didn't start. Tap Try again, or paste the link below.");
    }
  }

  tapBtn.addEventListener("click", () => {
    if (stopped || !stream) return;
    const mine = runId;
    tapBtn.hidden = true;
    setMessage("Starting camera…");
    const p = video.play();
    const afterPlay = () => {
      if (stopped || mine !== runId) return;
      if (scanning) setMessage("Point camera at the QR code.");
      else void beginDecodeLoop(mine);
    };
    if (p && typeof p.then === "function") {
      p.then(afterPlay, () => {
        if (!stopped && mine === runId) void start();
      });
    } else {
      afterPlay();
    }
  });

  retryBtn.addEventListener("click", () => void start());
  stopBtn.addEventListener("click", () => stop(true));

  void start();

  return { stop: () => stop(false) };
}
