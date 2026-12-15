/**
 * Client-side proactive update manager.
 *
 * - Normal (non-breaking) updates: detected proactively from server version metadata carried on sync (`auth_ok`)
 *   and `/api/*` HTTP headers (plus throttled background SW checks on `online` / `visibilitychange`). Triggers
 *   `registration.update()` silently; once the new service worker takes over (`markUpdateReady`), no toast is
 *   shown. Instead, the app reloads seamlessly the next time the user navigates between notes (after flushing
 *   all local edits and persisting the target note id).
 * - Breaking updates (`minProtocolVersion > PROTOCOL_VERSION` or server `update_required` rejection): shows a
 *   persistent toast with an "Update now" action, since the client cannot keep syncing/publishing until updated.
 */
import {
  HEADER_APP_BUILD,
  HEADER_MIN_PROTOCOL,
  HEADER_PROTOCOL,
  PROTOCOL_VERSION,
  type ServerVersionInfo,
} from "../shared/protocol";
import type { ToastHandle, ToastOptions } from "./ui/shell";

const AUTO_RELOAD_KEY = "foxpad:auto-reload-at";
const AUTO_RELOAD_COOLDOWN_MS = 30_000;
const DEFAULT_CHECK_THROTTLE_MS = 30_000;
const DEFAULT_PERIODIC_CHECK_MS = 15 * 60_000;
const DEFAULT_UPDATE_WAIT_MS = 3_000;
const TOAST_ID = "update-required";

/** Optional module-level sink so on-demand HTTP callers (e.g. io/publish.ts) can report server version headers. */
let globalReporter: ((info: ServerVersionInfo, source: "sync" | "api") => void) | null = null;

export function setVersionReporter(fn: ((info: ServerVersionInfo, source: "sync" | "api") => void) | null): void {
  globalReporter = fn;
}

export function reportServerVersion(info: ServerVersionInfo, source: "sync" | "api" = "api"): void {
  globalReporter?.(info, source);
}

/** Extracts version metadata from a `/api/*` HTTP response. */
export function extractHttpVersionInfo(res: Response): ServerVersionInfo {
  const parseIntHeader = (name: string): number | undefined => {
    const raw = res.headers?.get?.(name);
    if (!raw) return undefined;
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  const appBuild = res.headers?.get?.(HEADER_APP_BUILD)?.trim() || undefined;
  return {
    protocolVersion: parseIntHeader(HEADER_PROTOCOL),
    minProtocolVersion: parseIntHeader(HEADER_MIN_PROTOCOL),
    appBuild,
    updateRequired: res.status === 426 ? true : undefined,
  };
}

export function reportHttpResponseVersion(res: Response): void {
  const info = extractHttpVersionInfo(res);
  if (info.appBuild || info.minProtocolVersion !== undefined || info.updateRequired) {
    reportServerVersion(info, "api");
  }
}

export interface UpdateManagerOptions {
  /** Build hash compiled into this client bundle (`__FP_APP_BUILD__`, or `"dev"` in dev). */
  currentBuild: string;
  currentProtocol?: number;
  toast: (message: string, opts?: ToastOptions) => ToastHandle;
  /** Flush any in-memory title/doc edits before reloading. */
  flushBeforeReload: () => Promise<void>;
  /** Triggers a Service Worker update check (`registration.update()`). */
  checkSwUpdate?: () => Promise<void>;
  reload?: () => void;
  /** Fired when `isUpdateRequired` flips (e.g. to broadcast to follower tabs / suppress generic sync toast). */
  onUpdateRequired?: (info: ServerVersionInfo) => void;
  /** Minimum interval between proactive SW checks triggered by version headers (default 30s). */
  checkThrottleMs?: number;
  /** Minimum interval between passive background checks on online/visibility (default 15m). */
  periodicCheckMs?: number;
  /** Max wait for `markUpdateReady` after clicking "Update now" before forcing reload (default 3s). */
  updateWaitMs?: number;
  now?: () => number;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
}

export interface UpdateManager {
  readonly isUpdateReady: boolean;
  readonly isUpdateRequired: boolean;
  observeServerVersion(info: ServerVersionInfo, source?: "sync" | "api"): void;
  observeHttpResponse(res: Response): void;
  markUpdateReady(): void;
  checkForUpdate(force?: boolean): Promise<void>;
  maybeReloadForNavigation(canReloadNow: boolean, persistTarget: () => Promise<void>): Promise<boolean>;
  applyUpdateNow(): Promise<void>;
  /** Passive background check (e.g. on visibilitychange/online) using the longer periodic interval. */
  maybePeriodicCheck(): void;
  destroy(): void;
}

export function createUpdateManager(opts: UpdateManagerOptions): UpdateManager {
  const currentBuild = opts.currentBuild;
  const currentProtocol = opts.currentProtocol ?? PROTOCOL_VERSION;
  const checkThrottleMs = opts.checkThrottleMs ?? DEFAULT_CHECK_THROTTLE_MS;
  const periodicCheckMs = opts.periodicCheckMs ?? DEFAULT_PERIODIC_CHECK_MS;
  const updateWaitMs = opts.updateWaitMs ?? DEFAULT_UPDATE_WAIT_MS;
  const now = opts.now ?? (() => Date.now());
  const reload = opts.reload ?? (() => location.reload());
  const storage =
    opts.storage !== undefined ? opts.storage : typeof sessionStorage !== "undefined" ? sessionStorage : null;

  let updateReady = false;
  let updateRequired = false;
  let reloading = false;
  let destroyed = false;
  let lastCheckAt = -Infinity;
  let checkInflight: Promise<void> | null = null;
  let requiredToast: ToastHandle | null = null;
  const readyWaiters = new Set<() => void>();

  function recentAutoReload(): boolean {
    if (!storage) return false;
    try {
      const prev = Number(storage.getItem(AUTO_RELOAD_KEY));
      return Number.isFinite(prev) && now() - prev < AUTO_RELOAD_COOLDOWN_MS;
    } catch {
      return false;
    }
  }

  function recordAutoReload(): void {
    if (!storage) return;
    try {
      storage.setItem(AUTO_RELOAD_KEY, String(now()));
    } catch {
      /* private mode / quota */
    }
  }

  async function checkForUpdate(force = false): Promise<void> {
    if (destroyed || !opts.checkSwUpdate) return;
    if (!force && now() - lastCheckAt < checkThrottleMs) return;
    if (checkInflight) return checkInflight;
    lastCheckAt = now();
    checkInflight = opts
      .checkSwUpdate()
      .catch((err) => console.warn("[foxpad] update check failed", err))
      .finally(() => {
        checkInflight = null;
      });
    return checkInflight;
  }

  function showRequiredToast(source: "sync" | "api"): void {
    if (destroyed || requiredToast) return;
    const msg =
      source === "sync" ? "Update required to keep syncing." : "A required update is available.";
    requiredToast = opts.toast(msg, {
      id: TOAST_ID,
      persistent: true,
      variant: "warn",
      action: {
        label: "Update now",
        run: () => void applyUpdateNow(),
      },
      onDismiss: () => {
        requiredToast = null;
      },
    });
  }

  function observeServerVersion(info: ServerVersionInfo, source: "sync" | "api" = "sync"): void {
    if (destroyed) return;
    const tooOld =
      info.updateRequired === true ||
      (typeof info.minProtocolVersion === "number" && info.minProtocolVersion > currentProtocol);
    if (tooOld) {
      const wasRequired = updateRequired;
      updateRequired = true;
      showRequiredToast(source);
      if (!wasRequired) opts.onUpdateRequired?.({ ...info, updateRequired: true });
      void checkForUpdate(true);
      return;
    }
    if (
      !updateReady &&
      info.appBuild &&
      currentBuild &&
      currentBuild !== "dev" &&
      info.appBuild !== currentBuild
    ) {
      // Proactive background check: fetch & install the new SW now so it's ready for the next note switch.
      void checkForUpdate(false);
    }
  }

  function markUpdateReady(): void {
    if (destroyed) return;
    updateReady = true;
    for (const wake of [...readyWaiters]) wake();
    readyWaiters.clear();
    // No toast for routine updates — the client will reload seamlessly on the next note navigation.
  }

  async function maybeReloadForNavigation(
    canReloadNow: boolean,
    persistTarget: () => Promise<void>,
  ): Promise<boolean> {
    if (destroyed || reloading || !updateReady || !canReloadNow) return false;
    if (recentAutoReload()) return false;
    reloading = true;
    try {
      await persistTarget();
      await opts.flushBeforeReload();
    } catch (err) {
      reloading = false;
      console.warn("[foxpad] couldn't flush before auto-update reload", err);
      return false;
    }
    recordAutoReload();
    reload();
    return true;
  }

  async function applyUpdateNow(): Promise<void> {
    if (destroyed || reloading) return;
    reloading = true;
    try {
      await opts.flushBeforeReload();
    } catch (err) {
      console.warn("[foxpad] flush before manual update failed", err);
    }
    if (!updateReady && opts.checkSwUpdate) {
      const waitReady = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          readyWaiters.delete(done);
          resolve();
        }, updateWaitMs);
        const done = () => {
          clearTimeout(timer);
          readyWaiters.delete(done);
          resolve();
        };
        readyWaiters.add(done);
      });
      await checkForUpdate(true);
      if (!updateReady) await waitReady;
    }
    recordAutoReload();
    reload();
  }

  function maybePeriodicCheck(): void {
    if (destroyed || updateReady) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (now() - lastCheckAt < periodicCheckMs) return;
    void checkForUpdate(true);
  }

  return {
    get isUpdateReady() {
      return updateReady;
    },
    get isUpdateRequired() {
      return updateRequired;
    },
    observeServerVersion,
    observeHttpResponse(res: Response) {
      observeServerVersion(extractHttpVersionInfo(res), "api");
    },
    markUpdateReady,
    checkForUpdate,
    maybeReloadForNavigation,
    applyUpdateNow,
    maybePeriodicCheck,
    destroy() {
      destroyed = true;
      for (const wake of [...readyWaiters]) wake();
      readyWaiters.clear();
      requiredToast?.dismiss();
      requiredToast = null;
    },
  };
}
