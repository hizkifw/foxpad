/**
 * Quiet first-run affordance: "Already use Foxpad on another device? Link it". Shown only while this device is
 * local-only, never synced, and holds nothing but the untouched Welcome doc (or nothing at all). It matters most in
 * an installed iPhone app, which has its own storage and can't be reached by opening a device link.
 */
import type { SyncStatusSource } from "../app-context";
import { hasSyncedBefore, type FoxpadDB } from "../storage/idb";
import type { Vault } from "../storage/vault";
import { isUntouchedWelcome } from "../welcome";

export function isStandalone(): boolean {
  return (
    (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches) ||
    (navigator as { standalone?: boolean }).standalone === true
  );
}

export function installLinkHint(opts: {
  el: HTMLElement;
  db: FoxpadDB;
  vault: Vault;
  sync: SyncStatusSource;
  open: () => void;
}): void {
  const { el, db, vault, sync } = opts;
  el.dataset.standalone = String(isStandalone());
  el.querySelector("button")?.addEventListener("click", () => opts.open());
  let timer = 0;
  let run = 0;
  const update = async () => {
    const mine = ++run;
    let show = false;
    try {
      const meta = await db.getMeta();
      if (sync.status === "local" && !hasSyncedBefore(meta)) {
        const docs = vault.listDocs({ includeDeleted: true });
        show =
          docs.length === 0 ||
          (docs.length === 1 && docs[0].id === meta.welcomeDocId && (await isUntouchedWelcome(vault, docs[0].id)));
      }
    } catch {
      show = false;
    }
    if (mine === run) el.hidden = !show;
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => void update(), 300);
  };
  vault.onCatalogChange(schedule);
  sync.onStatus(schedule);
  void update();
}
