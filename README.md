# Foxpad

An offline-first Markdown editor with optional end-to-end encrypted sync and publishing, built on Cloudflare Workers.

**Try it live:** [foxpad.ragtag.workers.dev](https://foxpad.ragtag.workers.dev/)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshot-light.png">
  <img alt="Foxpad editor showing a Markdown document with sidebar, checklist, and table" src="docs/screenshot-light.png">
</picture>

## Features

- **Offline-first** — documents live in IndexedDB, save as you type, and work without a connection.
- **GFM Markdown** — rich ProseMirror editing with Markdown shortcuts, tables, checklists, code blocks, and `.md` import/export (plus full `.zip` backup).
- **Opt-in E2EE sync** — local-only by default. Link another device via QR code or pairing link to sync Yjs updates end-to-end encrypted through a Cloudflare Durable Object relay.
- **Publishing** — share documents as private end-to-end encrypted links (`/s/:slug#key`, decrypted in the browser) or server-rendered public pages (`/p/:slug`).
- **Installable PWA** — zero-framework TypeScript client with dark/light themes, keyboard command palette, and multi-tab support.

## Development

```bash
npm install
npm run dev          # Vite dev server (client only)
npm run dev:worker   # Build client + run Cloudflare Worker locally
```

## Scripts

```bash
npm run typecheck    # Type-check client and worker
npm test             # Run unit and worker integration tests
npm run test:e2e     # Run Playwright end-to-end suite
npm run deploy       # Build and deploy with Wrangler
```

## Deploying

1. Create a Workers KV namespace for published documents and put its ID in [`wrangler.jsonc`](wrangler.jsonc):
   ```bash
   npx wrangler kv namespace create PUBLISHED
   ```
2. Build and deploy:
   ```bash
   npm run deploy
   ```

For automated deploys via GitHub Actions (see [`.github/workflows/ci.yml`](.github/workflows/ci.yml)), configure `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets in the `production` environment; `scripts/ensure-kv.mjs` will automatically look up or create the `PUBLISHED` KV namespace.

## Architecture

- `src/client/` — ProseMirror + Yjs editor, Web Crypto E2EE, IndexedDB vault, sync client, and vanilla DOM UI.
- `src/worker/` — Cloudflare Worker, `VaultSyncDO` SQLite-backed Durable Object relay, and KV-backed publishing routes.
- `src/shared/` — wire protocol types and base64url helpers.

See [CONTRACTS.md](CONTRACTS.md) for module interfaces and protocol details.
