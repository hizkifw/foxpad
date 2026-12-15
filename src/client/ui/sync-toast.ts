/**
 * Persistent "sync is failing" toast, driven by a SyncStatusSource. Kept separate from main.ts so the
 * status → toast policy (grace period, dedupe, user dismissal) is unit-testable on its own.
 */
import type { SyncStatus, SyncStatusSource } from "../app-context";
import type { ToastHandle, ToastOptions } from "./shell";

export interface SyncErrorToastOptions {
  toast: (message: string, opts?: ToastOptions) => ToastHandle;
  openSettings: () => void;
  /** Grace delay before showing toast for "offline" state (default 3000ms). */
  offlineDelayMs?: number;
  /** Injectable online check for tests (default checks navigator.onLine !== false). */
  isOnline?: () => boolean;
  /** When true, suppresses/hides the generic sync error toast (e.g. an update-required toast is shown instead). */
  suppress?: () => boolean;
}

const TOAST_ID = "sync-error";
const MSG_ERROR = "Sync failed — changes are saved locally.";
const MSG_UNREACHABLE = "Can't reach sync server — retrying. Changes are saved locally.";
const MSG_OFFLINE = "Sync paused (offline) — changes are saved locally.";

type Level = "offline" | "error";
const RANK: Record<Level, number> = { offline: 1, error: 2 };

const defaultIsOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;

/**
 * Watches `sync` status and displays a persistent toast whenever sync is ON and failing:
 * - "error": shown immediately (variant "error").
 * - "offline": shown after `offlineDelayMs` if still offline (variant "warn"); the message depends on whether
 *   the browser itself is online (server unreachable) or not (device offline).
 * - "synced" / "local": dismisses any sync toast and clears the user's dismissal.
 * - "connecting" / "syncing": cancels a pending offline timer; an already-shown toast stays until sync
 *   succeeds ("synced") or is turned off ("local").
 *
 * When the user clicks × the toast stays hidden for that failure level until status escalates
 * ("offline" → "error") or recovers and then fails again.
 *
 * Returns a cleanup function: cancels timers, unsubscribes and dismisses the toast.
 */
export function installSyncErrorToast(sync: SyncStatusSource, opts: SyncErrorToastOptions): () => void {
  const offlineDelayMs = opts.offlineDelayMs ?? 3000;
  const isOnline = opts.isOnline ?? defaultIsOnline;

  let handle: ToastHandle | null = null;
  /** Level and message of the toast currently on screen (to skip redundant re-renders/announcements). */
  let shown: { level: Level; message: string } | null = null;
  /** Highest level the user has dismissed since the last recovery. */
  let dismissed: Level | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const hide = () => {
    const h = handle;
    handle = null;
    shown = null;
    h?.dismiss();
  };

  const show = (level: Level) => {
    if (opts.suppress?.()) {
      hide();
      return;
    }
    if (dismissed && RANK[level] <= RANK[dismissed]) return;
    const message = level === "error" ? MSG_ERROR : isOnline() ? MSG_UNREACHABLE : MSG_OFFLINE;
    if (handle && shown?.level === level && shown.message === message) return;
    const h: ToastHandle = opts.toast(message, {
      id: TOAST_ID,
      persistent: true,
      variant: level === "error" ? "error" : "warn",
      action: { label: "Settings", run: opts.openSettings },
      onDismiss: () => {
        if (!dismissed || RANK[level] > RANK[dismissed]) dismissed = level;
        if (handle === h) {
          handle = null;
          shown = null;
        }
      },
    });
    handle = h;
    shown = { level, message };
  };

  const onStatus = (status: SyncStatus) => {
    switch (status) {
      case "synced":
      case "local":
        clearTimer();
        dismissed = null;
        hide();
        break;
      case "connecting":
      case "syncing":
        clearTimer();
        break;
      case "error":
        clearTimer();
        show("error");
        break;
      case "offline":
        if (handle) {
          // Already telling the user sync is failing: update the message without another grace period.
          clearTimer();
          show("offline");
        } else if (timer === null) {
          timer = setTimeout(() => {
            timer = null;
            if (sync.status === "offline") show("offline");
          }, offlineDelayMs);
        }
        break;
    }
  };

  const unsubscribe = sync.onStatus(onStatus);
  onStatus(sync.status);

  return () => {
    clearTimer();
    unsubscribe();
    hide();
  };
}
