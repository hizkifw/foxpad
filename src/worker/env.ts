import type { VaultSyncDO } from "./vault-sync-do";

export interface Env {
  ASSETS: Fetcher;
  VAULT_SYNC: DurableObjectNamespace<VaultSyncDO>;
  PUBLISHED: KVNamespace;
  /**
   * Workers Rate Limiting bindings (`ratelimits` in wrangler.jsonc), keyed by client IP. Optional: when a
   * binding is absent (tests, older local setups) the corresponding limit is simply not enforced.
   */
  PUBLISH_LIMITER?: RateLimit;
  SYNC_LIMITER?: RateLimit;
  /**
   * Optional numeric overrides (wrangler `vars`) for the per-vault limits in vault-sync-do.ts. Unset in
   * production (the built-in defaults apply); the test config lowers them so limits can be exercised quickly.
   */
  VAULT_QUOTA_BYTES?: string;
  VAULT_QUOTA_ROWS?: string;
  AUTH_TIMEOUT_MS?: string;
}
