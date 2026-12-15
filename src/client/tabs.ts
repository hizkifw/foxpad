/**
 * Cross-tab coordination. Every tab queues for the Web Lock below; the holder is the "leader", the only tab that
 * writes to IndexedDB and runs sync. All other tabs are fully usable "followers" that exchange Yjs updates with the
 * leader over the BroadcastChannel (see Vault and main.ts).
 */
import type { SyncStatus } from "./app-context";
import type { MetaRecord } from "./storage/idb";
import type { VaultWire } from "./storage/vault";

export const LOCK_NAME = "foxpad-vault";
export const CHANNEL_NAME = "foxpad";

/** A change of this device's vault key. Always executed by the leader; every tab reloads afterwards. */
export type VaultChange =
  /** link: device had no docs (or only the untouched Welcome doc) · merge: keep local docs · replace: delete them */
  | { kind: "pair"; vaultKey: string; mode: "link" | "merge" | "replace"; keepPrevious: boolean }
  | { kind: "switch-back" };

export type TabMessage =
  | VaultWire
  /** leader → all: sync status (followers show it) */
  | { t: "status"; status: SyncStatus }
  /** follower → leader: please send the sync status */
  | { t: "hello" }
  /** follower → leader: write these preferences to meta */
  | { t: "meta"; patch: Partial<MetaRecord> }
  /** follower → leader: perform a vault-key change */
  | { t: "vault-op"; op: VaultChange }
  /** The vault key on this device changed: every tab reloads. */
  | { t: "vault-changed" }
  /** Leader → followers: relay rejected this client as below MIN_PROTOCOL_VERSION. */
  | { t: "update-required"; minProtocolVersion?: number; appBuild?: string };

let shared: BroadcastChannel | null | undefined;

/** This tab's single channel instance (a channel never receives its own messages, so this tab doesn't either). */
export function tabChannel(): BroadcastChannel | null {
  if (shared === undefined) shared = typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL_NAME) : null;
  return shared;
}

export function postTabMessage(msg: TabMessage): void {
  tabChannel()?.postMessage(msg);
}

export function announceVaultChanged(): void {
  postTabMessage({ t: "vault-changed" });
}
