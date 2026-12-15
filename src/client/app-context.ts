/**
 * Shared application context passed from main.ts (app shell) to feature modules
 * (settings, publishing, palette). Keeps UI modules decoupled from bootstrap details.
 */
import type { FoxpadDB } from "./storage/idb";
import type { Vault } from "./storage/vault";
import type { VaultKeys } from "./crypto/e2ee";
import type { SyncStatus } from "./sync/client";
import type { VaultChange } from "./tabs";

export type { SyncStatus };

/** Read-only view of sync status (the leader tab's SyncClient, relayed to other tabs). */
export interface SyncStatusSource {
  readonly status: SyncStatus;
  onStatus(cb: (s: SyncStatus) => void): () => void;
}

export type Theme = "system" | "light" | "dark";
export type FontChoice = "sans" | "serif" | "system";

export interface AppContext {
  readonly db: FoxpadDB;
  readonly vault: Vault;
  readonly keys: VaultKeys;
  /** Raw 32-byte vault key (for the pairing QR/link). */
  readonly vaultKey: Uint8Array;
  /** Sync status. "local" means sync is turned off on this device (the leader runs no SyncClient). */
  readonly sync: SyncStatusSource | null;
  /**
   * Turn sync on/off for this device (persisted in meta.syncEnabled). The leader tab starts/stops its SyncClient;
   * a follower forwards the request to the leader.
   */
  setSyncEnabled?(on: boolean): Promise<void>;
  /** Switch this device's vault key (runs in the leader tab; every tab reloads). */
  changeVault?(op: VaultChange): Promise<void>;
  /** Currently open document id, or null. */
  activeDocId(): string | null;
  openDoc(id: string): Promise<void>;
  /** Markdown of a doc (loaded or not). */
  docMarkdown(id: string): Promise<string>;
  setTheme(t: Theme): void;
  setFont(f: FontChoice): void;
  setVimMode(on: boolean): void;
  setAutoPunctuation(on: boolean): void;
  setWordCount(on: boolean): void;
  /** Small non-blocking notification in a corner. */
  toast(message: string): void;
}
