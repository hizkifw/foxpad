// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountQrScanner, type ScannerHandle } from "../src/client/ui/qr-scan";

const handles: ScannerHandle[] = [];
function mount(...args: Parameters<typeof mountQrScanner>): ScannerHandle {
  const h = mountQrScanner(...args);
  handles.push(h);
  return h;
}

interface FakeTrack extends EventTarget {
  readyState: "live" | "ended";
  stop: ReturnType<typeof vi.fn>;
}

function makeFakeStream(): { stream: MediaStream; track: FakeTrack } {
  const target = new EventTarget();
  const track = Object.assign(target, {
    readyState: "live" as "live" | "ended",
    stop: vi.fn(function (this: FakeTrack) {
      this.readyState = "ended";
    }),
  });
  const stream = Object.assign(new MediaStream(), {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  }) as unknown as MediaStream;
  return { stream, track };
}

function setVideoMetrics(video: HTMLVideoElement, opts: { paused: boolean; readyState: number; width: number; height: number }): void {
  Object.defineProperty(video, "paused", { configurable: true, get: () => opts.paused });
  Object.defineProperty(video, "readyState", { configurable: true, get: () => opts.readyState });
  Object.defineProperty(video, "videoWidth", { configurable: true, get: () => opts.width });
  Object.defineProperty(video, "videoHeight", { configurable: true, get: () => opts.height });
}

const origMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
const origBarcodeDetector = Object.getOwnPropertyDescriptor(globalThis, "BarcodeDetector");

function setMockGetUserMedia(fn: ReturnType<typeof vi.fn>): void {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: fn },
  });
}

function setMockBarcodeDetector(rawValue: string): void {
  class FakeBD {
    static async getSupportedFormats() {
      return ["qr_code"];
    }
    async detect() {
      return [{ rawValue }];
    }
  }
  Object.defineProperty(globalThis, "BarcodeDetector", {
    configurable: true,
    writable: true,
    value: FakeBD,
  });
}

async function flush(ms = 30): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

afterEach(() => {
  for (const h of handles.splice(0)) h.stop();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  if (origMediaDevices) Object.defineProperty(navigator, "mediaDevices", origMediaDevices);
  else delete (navigator as unknown as Record<string, unknown>).mediaDevices;
  if (origBarcodeDetector) Object.defineProperty(globalThis, "BarcodeDetector", origBarcodeDetector);
  else delete (globalThis as unknown as Record<string, unknown>).BarcodeDetector;
});

describe("mountQrScanner camera startup reliability", () => {
  it("retries video.play() on loadedmetadata when initial play() rejects before metadata (iOS quirk)", async () => {
    setMockBarcodeDetector("https://foxpad.example/#pair=ok");
    const { stream } = makeFakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    setMockGetUserMedia(getUserMedia);

    const container = document.createElement("div");
    document.body.append(container);

    let playCalls = 0;
    const origPlay = HTMLMediaElement.prototype.play;
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLVideoElement) {
      playCalls++;
      if (playCalls === 1) {
        setVideoMetrics(this, { paused: true, readyState: 0, width: 0, height: 0 });
        return Promise.reject(new DOMException("Not ready yet", "AbortError"));
      }
      setVideoMetrics(this, { paused: false, readyState: 4, width: 640, height: 480 });
      this.dispatchEvent(new Event("playing"));
      return Promise.resolve();
    });
    expect(origPlay).toBeDefined();

    const onScan = vi.fn();
    const handle = mount(container, {
      check: () => null,
      onScan,
      onStop: vi.fn(),
      startupTimeoutMs: 400,
      retryDelayMs: 10,
    });

    await flush(20);
    const video = container.querySelector("video")!;
    expect(video.muted).toBe(true);
    expect(video.defaultMuted).toBe(true);
    expect(video.playsInline).toBe(true);
    expect(playCalls).toBe(1);

    // Simulate metadata arriving after the OS permission sheet closes.
    setVideoMetrics(video, { paused: true, readyState: 1, width: 640, height: 480 });
    video.dispatchEvent(new Event("loadedmetadata"));

    await flush(40);
    expect(playCalls).toBe(2);
    expect(onScan).toHaveBeenCalledWith("https://foxpad.example/#pair=ok");
    handle.stop();
  });

  it("automatically re-acquires the camera stream once when the first post-permission stream stalls", async () => {
    setMockBarcodeDetector("https://foxpad.example/#pair=recovered");
    const first = makeFakeStream();
    const second = makeFakeStream();
    const getUserMedia = vi.fn().mockResolvedValueOnce(first.stream).mockResolvedValueOnce(second.stream);
    setMockGetUserMedia(getUserMedia);

    const container = document.createElement("div");
    document.body.append(container);

    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLVideoElement) {
      if (this.srcObject === first.stream) {
        // Stalled first stream: never produces frames.
        setVideoMetrics(this, { paused: true, readyState: 0, width: 0, height: 0 });
        return Promise.resolve();
      }
      setVideoMetrics(this, { paused: false, readyState: 4, width: 640, height: 480 });
      this.dispatchEvent(new Event("playing"));
      return Promise.resolve();
    });

    const onScan = vi.fn();
    const handle = mount(container, {
      check: () => null,
      onScan,
      onStop: vi.fn(),
      startupTimeoutMs: 80,
      retryDelayMs: 10,
    });

    await flush(200);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(first.track.stop).toHaveBeenCalled();
    expect(onScan).toHaveBeenCalledWith("https://foxpad.example/#pair=recovered");
    handle.stop();
  });

  it("falls back to { video: true } when facingMode constraint throws OverconstrainedError", async () => {
    setMockBarcodeDetector("https://foxpad.example/#pair=fallback");
    const { stream } = makeFakeStream();
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("Overconstrained", "OverconstrainedError"))
      .mockResolvedValueOnce(stream);
    setMockGetUserMedia(getUserMedia);

    const container = document.createElement("div");
    document.body.append(container);

    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLVideoElement) {
      setVideoMetrics(this, { paused: false, readyState: 4, width: 640, height: 480 });
      this.dispatchEvent(new Event("playing"));
      return Promise.resolve();
    });

    const onScan = vi.fn();
    const handle = mount(container, {
      check: () => null,
      onScan,
      onStop: vi.fn(),
      startupTimeoutMs: 200,
    });

    await flush(60);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(getUserMedia.mock.calls[1][0]).toEqual({ video: true, audio: false });
    expect(onScan).toHaveBeenCalledWith("https://foxpad.example/#pair=fallback");
    handle.stop();
  });

  it("shows 'Tap to start camera' when autoplay is blocked after permission grant, and starts on click", async () => {
    setMockBarcodeDetector("https://foxpad.example/#pair=tapped");
    const { stream } = makeFakeStream();
    setMockGetUserMedia(vi.fn().mockResolvedValue(stream));

    const container = document.createElement("div");
    document.body.append(container);

    let allowPlay = false;
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLVideoElement) {
      if (!allowPlay) {
        setVideoMetrics(this, { paused: true, readyState: 2, width: 640, height: 480 });
        return Promise.reject(new DOMException("Autoplay blocked", "NotAllowedError"));
      }
      setVideoMetrics(this, { paused: false, readyState: 4, width: 640, height: 480 });
      this.dispatchEvent(new Event("playing"));
      return Promise.resolve();
    });

    const onScan = vi.fn();
    const handle = mount(container, {
      check: () => null,
      onScan,
      onStop: vi.fn(),
      startupTimeoutMs: 200,
    });

    await flush(40);
    const tapBtn = container.querySelector<HTMLButtonElement>(".fp-scan-tap")!;
    expect(tapBtn.hidden).toBe(false);
    expect(onScan).not.toHaveBeenCalled();

    allowPlay = true;
    tapBtn.click();
    await flush(60);
    expect(onScan).toHaveBeenCalledWith("https://foxpad.example/#pair=tapped");
    handle.stop();
  });

  it("does not retry on permission denial, shows message + Try again, and calls onFail", async () => {
    const getUserMedia = vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    setMockGetUserMedia(getUserMedia);

    const container = document.createElement("div");
    document.body.append(container);

    const onFail = vi.fn();
    const handle = mount(container, {
      check: () => null,
      onScan: vi.fn(),
      onStop: vi.fn(),
      onFail,
    });

    await flush(30);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLElement>(".fp-scan-frame")!.hidden).toBe(true);
    expect(container.querySelector(".fp-scan-msg")!.textContent).toContain("Camera access is blocked");
    const retry = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Try again");
    expect(retry?.hidden).toBe(false);
    expect(onFail).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it("stops late-resolving camera tracks if closed while permission prompt is open", async () => {
    const { stream, track } = makeFakeStream();
    let resolveStream!: (s: MediaStream) => void;
    const getUserMedia = vi.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveStream = resolve;
        }),
    );
    setMockGetUserMedia(getUserMedia);

    const container = document.createElement("div");
    document.body.append(container);

    const handle = mount(container, {
      check: () => null,
      onScan: vi.fn(),
      onStop: vi.fn(),
    });
    await flush(10);
    handle.stop();
    resolveStream(stream);
    await flush(20);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });
});
