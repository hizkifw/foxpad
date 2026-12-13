# Foxpad

An offline-first Markdown editor with optional end-to-end encrypted sync and publishing, built on Cloudflare Workers.

## Features

- **Offline-first** — documents live in IndexedDB, save as you type, and work without a connection.
- **GFM Markdown** — rich ProseMirror editing with Markdown shortcuts, tables, checklists, code blocks, and `.md` import/export (plus full `.zip` backup).
- **Opt-in E2EE sync** — local-only by default. Link another device via QR code or pairing link to sync Yjs updates end-to-end encrypted through a Cloudflare Durable Object relay.
- **Publishing** — share documents as private end-to-end encrypted links (`/s/:slug#key`, decrypted in the browser) or server-rendered public pages (`/p/:slug`).
- **Installable PWA** — zero-framework TypeScript client with dark/light themes, keyboard palette, and multi-tab support.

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

## Architecture

- `src/client/` — ProseMirror + Yjs editor, Web Crypto E2EE, IndexedDB vault, sync client, and vanilla DOM UI.
- `src/worker/` — Cloudflare Worker, `VaultSyncDO` SQLite-backed Durable Object relay, and KV-backed publishing routes.
- `src/shared/` — wire protocol types and base64url helpers.

See [CONTRACTS.md](CONTRACTS.md) for module interfaces and protocol details.
