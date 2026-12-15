import { describe, expect, it, vi } from "vitest";
import { HEADER_APP_BUILD, HEADER_MIN_PROTOCOL, HEADER_PROTOCOL } from "../src/shared/protocol";
import { createUpdateManager, extractHttpVersionInfo } from "../src/client/updates";
import type { ToastHandle, ToastOptions } from "../src/client/ui/shell";

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function makeHarness(overrides: Partial<Parameters<typeof createUpdateManager>[0]> = {}) {
  let clock = 100_000;
  const toasts: Array<{ message: string; opts: ToastOptions; dismissed: boolean }> = [];
  const toast = vi.fn((message: string, opts: ToastOptions = {}): ToastHandle => {
    const rec = { message, opts, dismissed: false };
    toasts.push(rec);
    return {
      dismiss() {
        rec.dismissed = true;
      },
    };
  });
  const checkSwUpdate = vi.fn(async () => {});
  const flushBeforeReload = vi.fn(async () => {});
  const reload = vi.fn();
  const onUpdateRequired = vi.fn();
  const storage = makeMemoryStorage();
  const mgr = createUpdateManager({
    currentBuild: "build-aaa111",
    currentProtocol: 1,
    toast,
    checkSwUpdate,
    flushBeforeReload,
    reload,
    onUpdateRequired,
    storage,
    now: () => clock,
    ...overrides,
  });
  return {
    mgr,
    toasts,
    toast,
    checkSwUpdate,
    flushBeforeReload,
    reload,
    onUpdateRequired,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("UpdateManager", () => {
  it("stays silent when server build matches current build", () => {
    const h = makeHarness();
    h.mgr.observeServerVersion({ protocolVersion: 1, minProtocolVersion: 1, appBuild: "build-aaa111" }, "sync");
    expect(h.checkSwUpdate).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.mgr.isUpdateRequired).toBe(false);
  });

  it("proactively triggers a throttled SW update check when server advertises a newer build, with no toast", async () => {
    const h = makeHarness({ checkThrottleMs: 30_000 });
    h.mgr.observeServerVersion({ protocolVersion: 1, minProtocolVersion: 1, appBuild: "build-bbb222" }, "sync");
    await Promise.resolve();
    expect(h.checkSwUpdate).toHaveBeenCalledTimes(1);
    expect(h.toast).not.toHaveBeenCalled();

    // Second signal within throttle window does not re-check.
    h.advance(10_000);
    h.mgr.observeServerVersion({ appBuild: "build-bbb222" }, "api");
    await Promise.resolve();
    expect(h.checkSwUpdate).toHaveBeenCalledTimes(1);

    // After throttle window, checks again until markUpdateReady.
    h.advance(30_000);
    h.mgr.observeServerVersion({ appBuild: "build-bbb222" }, "sync");
    await Promise.resolve();
    expect(h.checkSwUpdate).toHaveBeenCalledTimes(2);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it("silently reloads on note navigation once a routine update is ready, persisting target & flushing first", async () => {
    const h = makeHarness();
    const order: string[] = [];
    const mgr = createUpdateManager({
      currentBuild: "build-aaa111",
      toast: h.toast,
      flushBeforeReload: async () => {
        order.push("flush");
      },
      reload: () => {
        order.push("reload");
      },
      storage: makeMemoryStorage(),
      now: () => 500_000,
    });

    // Not ready yet: does not reload.
    expect(await mgr.maybeReloadForNavigation(true, async () => void order.push("persist"))).toBe(false);

    mgr.markUpdateReady();
    expect(mgr.isUpdateReady).toBe(true);
    expect(h.toast).not.toHaveBeenCalled(); // routine update shows NO toast

    // Blocked while modal/follower (canReloadNow = false).
    expect(await mgr.maybeReloadForNavigation(false, async () => void order.push("persist"))).toBe(false);
    expect(order).toEqual([]);

    // Allowed navigation: persists target doc, flushes vault, then reloads.
    expect(await mgr.maybeReloadForNavigation(true, async () => void order.push("persist"))).toBe(true);
    expect(order).toEqual(["persist", "flush", "reload"]);
  });

  it("prevents rapid auto-reload loops via sessionStorage cooldown", async () => {
    const storage = makeMemoryStorage();
    let clock = 200_000;
    const reload = vi.fn();
    const make = () =>
      createUpdateManager({
        currentBuild: "build-aaa111",
        toast: vi.fn(() => ({ dismiss() {} })),
        flushBeforeReload: async () => {},
        reload,
        storage,
        now: () => clock,
      });

    const a = make();
    a.markUpdateReady();
    expect(await a.maybeReloadForNavigation(true, async () => {})).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // Simulated immediate re-boot within 30s cooldown: refuses to auto-reload again.
    clock += 5_000;
    const b = make();
    b.markUpdateReady();
    expect(await b.maybeReloadForNavigation(true, async () => {})).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // After 30s cooldown, auto-reload works again.
    clock += 30_000;
    expect(await b.maybeReloadForNavigation(true, async () => {})).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("shows a persistent toast with Update now when the server requires a breaking update", async () => {
    const h = makeHarness({ updateWaitMs: 50 });
    h.mgr.observeServerVersion({ minProtocolVersion: 2, appBuild: "build-v2", updateRequired: true }, "sync");
    expect(h.mgr.isUpdateRequired).toBe(true);
    expect(h.onUpdateRequired).toHaveBeenCalledTimes(1);
    expect(h.checkSwUpdate).toHaveBeenCalledTimes(1);
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0].message).toBe("Update required to keep syncing.");
    expect(h.toasts[0].opts.persistent).toBe(true);
    expect(h.toasts[0].opts.action?.label).toBe("Update now");

    // Clicking "Update now" flushes edits, checks SW update, waits for ready (or timeout), and reloads.
    const action = h.toasts[0].opts.action!.run;
    action();
    await new Promise((r) => setTimeout(r, 100));
    expect(h.flushBeforeReload).toHaveBeenCalledTimes(1);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it("extracts version metadata and 426 updateRequired from HTTP responses", () => {
    const okRes = new Response(null, {
      status: 200,
      headers: {
        [HEADER_PROTOCOL]: "2",
        [HEADER_MIN_PROTOCOL]: "1",
        [HEADER_APP_BUILD]: "deadbeef1234",
      },
    });
    expect(extractHttpVersionInfo(okRes)).toEqual({
      protocolVersion: 2,
      minProtocolVersion: 1,
      appBuild: "deadbeef1234",
      updateRequired: undefined,
    });

    const upgradeRes = new Response(null, {
      status: 426,
      headers: {
        [HEADER_PROTOCOL]: "2",
        [HEADER_MIN_PROTOCOL]: "2",
        [HEADER_APP_BUILD]: "deadbeef1234",
      },
    });
    expect(extractHttpVersionInfo(upgradeRes)).toEqual({
      protocolVersion: 2,
      minProtocolVersion: 2,
      appBuild: "deadbeef1234",
      updateRequired: true,
    });
  });

  it("runs passive periodic checks only after periodicCheckMs has elapsed", async () => {
    const h = makeHarness({ periodicCheckMs: 60_000 });
    h.mgr.maybePeriodicCheck();
    await Promise.resolve();
    expect(h.checkSwUpdate).toHaveBeenCalledTimes(1);
    h.advance(30_000);
    h.mgr.maybePeriodicCheck();
    await Promise.resolve();
    expect(h.checkSwUpdate).toHaveBeenCalledTimes(1);
    h.advance(35_000);
    h.mgr.maybePeriodicCheck();
    await Promise.resolve();
    expect(h.checkSwUpdate).toHaveBeenCalledTimes(2);
  });
});
