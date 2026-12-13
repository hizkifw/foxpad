import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { FoxpadDB, hasSyncedBefore, syncEnabledOf, type MetaRecord } from "../src/client/storage/idb";
import { Vault } from "../src/client/storage/vault";
import { applyVaultChange } from "../src/client/ui/settings";

const dbs: FoxpadDB[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
async function freshDb(): Promise<FoxpadDB> {
  const db = await FoxpadDB.open(`sync-setting-${Math.random()}`);
  dbs.push(db);
  return db;
}

describe("syncEnabledOf (local-only by default + migration)", () => {
  const meta = (m: Partial<MetaRecord>): MetaRecord => ({ lastSeenSeq: 0, ...m });

  it("a fresh device is local-only", () => {
    expect(syncEnabledOf(meta({}))).toEqual({ enabled: false, migrated: false });
  });

  it("an explicit flag wins", () => {
    expect(syncEnabledOf(meta({ syncEnabled: true }))).toEqual({ enabled: true, migrated: false });
    expect(syncEnabledOf(meta({ syncEnabled: false, syncedOnce: true, lastSeenSeq: 9 }))).toEqual({ enabled: false, migrated: false });
  });

  it("devices that synced before the flag existed stay enabled (migrated)", () => {
    expect(syncEnabledOf(meta({ syncedOnce: true }))).toEqual({ enabled: true, migrated: true });
    expect(syncEnabledOf(meta({ lastSeenSeq: 3 }))).toEqual({ enabled: true, migrated: true });
    expect(hasSyncedBefore(meta({}))).toBe(false);
  });

  it("FoxpadDB round-trips the flag", async () => {
    const db = await freshDb();
    expect((await db.getMeta()).syncEnabled).toBeUndefined();
    await db.setMeta({ syncEnabled: true });
    expect((await db.getMeta()).syncEnabled).toBe(true);
    await db.setMeta({ syncEnabled: false });
    expect((await db.getMeta()).syncEnabled).toBe(false);
  });
});

describe("pairing turns sync on", () => {
  const key = "A".repeat(43);

  for (const mode of ["link", "merge", "replace"] as const) {
    it(`${mode}: syncEnabled=true in the same meta update`, async () => {
      const db = await freshDb();
      await db.setMeta({ vaultKey: "B".repeat(43), theme: "dark" });
      await db.addOutbox("doc", new Uint8Array([1, 2, 3]));
      const vault = await Vault.open(db);
      await applyVaultChange({ db, vault }, { kind: "pair", vaultKey: key, mode, keepPrevious: false });
      const m = await db.getMeta();
      expect(m.vaultKey).toBe(key);
      expect(m.syncEnabled).toBe(true);
      expect(m.syncedOnce).toBe(false);
      expect(m.lastSeenSeq).toBe(0);
      expect(m.theme).toBe("dark");
    });
  }
});
