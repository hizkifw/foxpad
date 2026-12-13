#!/usr/bin/env node
/**
 * CI helper: makes sure the PUBLISHED KV namespace exists in the Cloudflare account and writes its id
 * into wrangler.jsonc (replacing the all-zero placeholder) for this deploy only. Idempotent.
 *
 * Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, optional KV_NAMESPACE_TITLE (default "foxpad-published").
 * If KV_PUBLISHED_ID is set, that id is used as-is and no API calls are made.
 */
import { readFileSync, writeFileSync } from "node:fs";

const PLACEHOLDER = "00000000000000000000000000000000";
const file = new URL("../wrangler.jsonc", import.meta.url);
const title = process.env.KV_NAMESPACE_TITLE || "foxpad-published";

async function cf(path, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.success) {
    throw new Error(`Cloudflare API ${init.method || "GET"} ${path} failed (${res.status}): ${JSON.stringify(body.errors ?? body)}`);
  }
  return body;
}

async function resolveId() {
  if (process.env.KV_PUBLISHED_ID) return process.env.KV_PUBLISHED_ID;
  for (const v of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
    if (!process.env[v]) throw new Error(`${v} is not set`);
  }
  for (let page = 1; ; page++) {
    const { result, result_info } = await cf(`/storage/kv/namespaces?per_page=100&page=${page}`);
    const hit = result.find((ns) => ns.title === title);
    if (hit) return hit.id;
    if (!result_info || page >= result_info.total_pages) break;
  }
  const { result } = await cf(`/storage/kv/namespaces`, { method: "POST", body: JSON.stringify({ title }) });
  console.log(`Created KV namespace "${title}"`);
  return result.id;
}

const id = await resolveId();
const src = readFileSync(file, "utf8");
if (!src.includes(PLACEHOLDER)) {
  console.log("wrangler.jsonc has no KV placeholder; leaving it unchanged.");
} else {
  writeFileSync(file, src.replaceAll(PLACEHOLDER, id));
  console.log(`Using KV namespace "${title}" (${id}) for binding PUBLISHED.`);
}
