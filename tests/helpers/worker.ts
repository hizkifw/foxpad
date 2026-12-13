/**
 * Starts the real Worker (+ VaultSyncDO) in workerd via wrangler's `unstable_startWorker`, using the test config
 * tests/fixtures/wrangler.test.jsonc (in-memory storage, random port).
 */
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

export type TestWorker = Awaited<ReturnType<typeof unstable_startWorker>>;

export async function startTestWorker(): Promise<{ worker: TestWorker; base: URL }> {
  const worker = await unstable_startWorker({
    config: fileURLToPath(new URL("../fixtures/wrangler.test.jsonc", import.meta.url)),
    dev: {
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      persist: false,
      watch: false,
      logLevel: "warn",
    },
  });
  const base = await worker.url;
  return { worker, base };
}

/** ws(s) URL for a path on the test worker. */
export function wsUrl(base: URL, path: string): string {
  const url = new URL(path, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
