// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncStatus, SyncStatusSource } from "../src/client/app-context";
import { createToaster, type ToastHandle, type ToastOptions } from "../src/client/ui/shell";
import { installSyncErrorToast } from "../src/client/ui/sync-toast";

let region: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "";
  region = document.createElement("div");
  document.body.append(region);
});

afterEach(() => {
  vi.useRealTimers();
});

const toasts = () => Array.from(region.querySelectorAll<HTMLElement>(".fp-toast"));
const live = () => toasts().filter((t) => !t.classList.contains("fp-toast-out"));
const text = (el: HTMLElement) => el.querySelector("span")?.textContent ?? "";
const closeBtn = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".fp-toast-close")!;
const actionBtn = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".fp-toast-action")!;

describe("createToaster", () => {
  it("auto-dismisses default toasts after the timeout", () => {
    const toast = createToaster(region);
    toast("Saved locally.");
    expect(toasts()).toHaveLength(1);
    vi.advanceTimersByTime(3999);
    expect(live()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(live()).toHaveLength(0);
    vi.advanceTimersByTime(200);
    expect(toasts()).toHaveLength(0);
  });

  it("uses an 8s default with an action and honours a custom timeout", () => {
    const toast = createToaster(region);
    toast("Undo?", { action: { label: "Undo", run: () => {} } });
    toast("Quick", { timeout: 1000 });
    vi.advanceTimersByTime(1000);
    expect(live().map(text)).toEqual(["Undo?"]);
    vi.advanceTimersByTime(7000);
    expect(live()).toHaveLength(0);
  });

  it("keeps persistent toasts until dismissed programmatically (without onDismiss)", () => {
    const toast = createToaster(region);
    const onDismiss = vi.fn();
    const h = toast("Sync failed", { persistent: true, onDismiss });
    const el = toasts()[0];
    expect(el.dataset.persistent).toBe("true");
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(live()).toHaveLength(1);
    h.dismiss();
    h.dismiss(); // idempotent
    vi.advanceTimersByTime(200);
    expect(toasts()).toHaveLength(0);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("calls onDismiss when the user clicks the close button", () => {
    const toast = createToaster(region);
    const onDismiss = vi.fn();
    const h = toast("Sync failed", { persistent: true, onDismiss });
    closeBtn(toasts()[0]).click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    h.dismiss();
    vi.advanceTimersByTime(200);
    expect(toasts()).toHaveLength(0);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("persistent action runs without closing; transient action closes", () => {
    const toast = createToaster(region);
    const runP = vi.fn();
    const runT = vi.fn();
    toast("Persistent", { persistent: true, action: { label: "Fix", run: runP } });
    toast("Transient", { action: { label: "Undo", run: runT } });
    const [p, t] = toasts();
    actionBtn(p).click();
    actionBtn(t).click();
    expect(runP).toHaveBeenCalledTimes(1);
    expect(runT).toHaveBeenCalledTimes(1);
    expect(live().map(text)).toEqual(["Persistent"]);
  });

  it("replaces a toast with the same id in place without calling onDismiss", () => {
    const toast = createToaster(region);
    const onDismiss = vi.fn();
    toast("first", { id: "a" });
    toast("A1", { id: "x", persistent: true, onDismiss });
    toast("last", { id: "b" });
    toast("A2", { id: "x", persistent: true, onDismiss });
    expect(toasts().map(text)).toEqual(["first", "A2", "last"]);
    expect(region.querySelectorAll('[data-toast-id="x"]')).toHaveLength(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("the replaced toast's handle no longer affects the new one", () => {
    const toast = createToaster(region);
    const old = toast("old", { id: "x" });
    toast("new", { id: "x", persistent: true });
    old.dismiss();
    vi.advanceTimersByTime(10_000);
    expect(live().map(text)).toEqual(["new"]);
  });

  it("adds variant classes and an alert role for persistent warn/error toasts", () => {
    const toast = createToaster(region);
    toast("plain");
    toast("warn", { variant: "warn", persistent: true });
    toast("err", { variant: "error", persistent: true });
    const [plain, warn, err] = toasts();
    expect(plain.className).toBe("fp-toast");
    expect(warn.classList.contains("fp-toast-warn")).toBe(true);
    expect(err.classList.contains("fp-toast-error")).toBe(true);
    expect(warn.getAttribute("role")).toBe("alert");
    expect(err.getAttribute("role")).toBe("alert");
    expect(plain.hasAttribute("role")).toBe(false);
  });

  it("caps at 3 toasts, evicting transient toasts before persistent ones", () => {
    const toast = createToaster(region);
    toast("sync", { id: "sync-error", persistent: true });
    toast("t1");
    toast("t2");
    toast("t3");
    expect(toasts().map(text)).toEqual(["sync", "t2", "t3"]);
    toast("t4");
    toast("t5");
    expect(toasts().map(text)).toEqual(["sync", "t4", "t5"]);
  });

  it("evicts the oldest toast when all are persistent", () => {
    const toast = createToaster(region);
    for (const m of ["p1", "p2", "p3", "p4"]) toast(m, { persistent: true });
    expect(toasts().map(text)).toEqual(["p2", "p3", "p4"]);
  });
});

/* ---------------- installSyncErrorToast ---------------- */

class FakeSync implements SyncStatusSource {
  private cbs = new Set<(s: SyncStatus) => void>();
  constructor(public status: SyncStatus = "local") {}
  onStatus(cb: (s: SyncStatus) => void) {
    this.cbs.add(cb);
    return () => this.cbs.delete(cb);
  }
  set(s: SyncStatus) {
    this.status = s;
    for (const cb of this.cbs) cb(s);
  }
  get listeners() {
    return this.cbs.size;
  }
}

function setup(initial: SyncStatus = "local", online = true) {
  const sync = new FakeSync(initial);
  const toaster = createToaster(region);
  const calls: { message: string; opts?: ToastOptions }[] = [];
  const toast = (message: string, opts?: ToastOptions): ToastHandle => {
    calls.push({ message, opts });
    return toaster(message, opts);
  };
  const openSettings = vi.fn();
  const state = { online };
  const cleanup = installSyncErrorToast(sync, {
    toast,
    openSettings,
    offlineDelayMs: 3000,
    isOnline: () => state.online,
  });
  /** The visible sync toast, if any. */
  const syncToast = () =>
    live().find((t) => t.dataset.toastId === "sync-error") ?? null;
  return { sync, calls, openSettings, state, cleanup, syncToast };
}

describe("installSyncErrorToast", () => {
  it("never shows a toast when sync is off", () => {
    const { sync, calls } = setup("local");
    sync.set("local");
    vi.advanceTimersByTime(60_000);
    expect(calls).toHaveLength(0);
    expect(toasts()).toHaveLength(0);
  });

  it("never shows a toast on a healthy connect", () => {
    const { sync, calls } = setup("local");
    sync.set("connecting");
    vi.advanceTimersByTime(5000);
    sync.set("syncing");
    vi.advanceTimersByTime(5000);
    sync.set("synced");
    vi.advanceTimersByTime(60_000);
    expect(calls).toHaveLength(0);
  });

  it("shows a persistent error toast immediately with a Settings action", () => {
    const { sync, syncToast, openSettings, calls } = setup("synced");
    sync.set("error");
    const el = syncToast();
    expect(el).not.toBeNull();
    expect(text(el!)).toBe("Sync failed — changes are saved locally.");
    expect(el!.classList.contains("fp-toast-error")).toBe(true);
    expect(calls[0].opts).toMatchObject({ id: "sync-error", persistent: true, variant: "error" });
    actionBtn(el!).click();
    expect(openSettings).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(syncToast()).not.toBeNull();
  });

  it("checks the initial status on install", () => {
    const { syncToast } = setup("error");
    expect(syncToast()).not.toBeNull();
  });

  it("waits for the offline grace period and cancels it on recovery", () => {
    const { sync, syncToast, calls } = setup("synced");
    sync.set("offline");
    vi.advanceTimersByTime(2999);
    expect(syncToast()).toBeNull();
    sync.set("synced");
    vi.advanceTimersByTime(10_000);
    expect(calls).toHaveLength(0);
  });

  it("a reconnect attempt cancels the pending offline toast", () => {
    const { sync, calls } = setup("synced");
    sync.set("offline");
    vi.advanceTimersByTime(2000);
    sync.set("connecting");
    vi.advanceTimersByTime(10_000);
    expect(calls).toHaveLength(0);
  });

  it("shows the device-offline message when the browser is offline", () => {
    const { sync, syncToast } = setup("synced", false);
    sync.set("offline");
    vi.advanceTimersByTime(3000);
    const el = syncToast();
    expect(el).not.toBeNull();
    expect(text(el!)).toBe("Sync paused (offline) — changes are saved locally.");
    expect(el!.classList.contains("fp-toast-warn")).toBe(true);
  });

  it("shows the server-unreachable message when the browser is online", () => {
    const { sync, syncToast } = setup("synced", true);
    sync.set("offline");
    vi.advanceTimersByTime(3000);
    expect(text(syncToast()!)).toBe("Can't reach sync server — retrying. Changes are saved locally.");
  });

  it("keeps the toast through reconnect attempts and does not re-render an identical one", () => {
    const { sync, syncToast, calls } = setup("synced");
    sync.set("offline");
    vi.advanceTimersByTime(3000);
    expect(calls).toHaveLength(1);
    sync.set("connecting");
    sync.set("offline");
    vi.advanceTimersByTime(3000);
    expect(syncToast()).not.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("dismisses the toast on synced and on local", () => {
    const a = setup("error");
    a.sync.set("connecting");
    expect(a.syncToast()).not.toBeNull();
    a.sync.set("synced");
    expect(a.syncToast()).toBeNull();
    a.cleanup();

    document.body.innerHTML = "";
    region = document.createElement("div");
    document.body.append(region);
    const b = setup("error");
    b.sync.set("local");
    expect(b.syncToast()).toBeNull();
  });

  it("user dismissal suppresses offline toasts until recovery, but escalation to error still shows", () => {
    const { sync, syncToast, calls } = setup("synced");
    sync.set("offline");
    vi.advanceTimersByTime(3000);
    closeBtn(syncToast()!).click();
    expect(syncToast()).toBeNull();

    sync.set("connecting");
    sync.set("offline");
    vi.advanceTimersByTime(10_000);
    expect(syncToast()).toBeNull();
    expect(calls).toHaveLength(1);

    sync.set("error");
    const el = syncToast();
    expect(el).not.toBeNull();
    expect(el!.classList.contains("fp-toast-error")).toBe(true);
  });

  it("dismissing an error also suppresses later offline toasts", () => {
    const { sync, syncToast } = setup("error");
    closeBtn(syncToast()!).click();
    sync.set("offline");
    vi.advanceTimersByTime(10_000);
    sync.set("error");
    expect(syncToast()).toBeNull();
  });

  it("recovery resets the dismissal so a later failure shows again", () => {
    const { sync, syncToast } = setup("error");
    closeBtn(syncToast()!).click();
    sync.set("error");
    expect(syncToast()).toBeNull();
    sync.set("synced");
    sync.set("error");
    expect(syncToast()).not.toBeNull();
  });

  it("cleanup cancels timers, unsubscribes and dismisses the toast", () => {
    const a = setup("synced");
    a.sync.set("offline");
    a.cleanup();
    expect(a.sync.listeners).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(a.calls).toHaveLength(0);

    const b = setup("error");
    expect(b.syncToast()).not.toBeNull();
    b.cleanup();
    expect(b.syncToast()).toBeNull();
    b.sync.set("error");
    expect(b.syncToast()).toBeNull();
  });
});
