import { defineConfig, transformWithOxc, type Plugin } from "vite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const clientDir = resolve(import.meta.dirname, "src/client");
const sharedDir = resolve(import.meta.dirname, "src/shared");
const publicDir = resolve(clientDir, "public");
const viewerHtml = resolve(clientDir, "viewer.html");

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    if (name.startsWith(".")) return [];
    const full = join(dir, name);
    return statSync(full).isDirectory() ? listFiles(full) : [full];
  });
}

/** Deterministic content hash of client + shared sources so client JS, sw.js, and version.json share one build id. */
function computeAppBuild(): string {
  const hash = createHash("sha256");
  for (const dir of [clientDir, sharedDir]) {
    for (const file of listFiles(dir).sort()) {
      const rel = relative(import.meta.dirname, file).split("\\").join("/");
      if (rel.endsWith("/robots.txt") || /\/public\/og-/.test(rel)) continue;
      hash.update(rel);
      hash.update(readFileSync(file));
    }
  }
  const lock = resolve(import.meta.dirname, "package-lock.json");
  if (existsSync(lock)) hash.update(readFileSync(lock));
  return hash.digest("hex").slice(0, 12);
}

/**
 * Builds src/client/sw.ts into /sw.js (classic script), emits /version.json for the Worker to report the
 * latest build id, and injects the precache list + shared build hash into /sw.js.
 */
function foxpadServiceWorker(appBuild: string): Plugin {
  const swSrc = resolve(clientDir, "sw.ts");
  return {
    name: "foxpad-sw",
    apply: "build",
    enforce: "post",
    async generateBundle(_opts, bundle) {
      const urls = new Set<string>(["/"]);
      const appCss = new Set<string>();
      const viewerOnly = new Set<string>(["viewer.html"]);
      for (const [, out] of Object.entries(bundle)) {
        if (out.type !== "chunk") continue;
        const css = (out as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata?.importedCss;
        if (out.isEntry && out.name === "viewer") {
          viewerOnly.add(out.fileName);
          if (css) for (const c of css) viewerOnly.add(c);
        } else if (css) {
          for (const c of css) appCss.add(c);
        }
      }
      for (const c of appCss) viewerOnly.delete(c);
      for (const [fileName] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
        if (fileName.endsWith(".map") || viewerOnly.has(fileName) || fileName.startsWith(".vite/")) continue;
        if (fileName === "index.html") continue; // served (and cached) as "/"
        urls.add(`/${fileName}`);
      }
      for (const file of listFiles(publicDir).sort()) {
        const rel = relative(publicDir, file).split("\\").join("/");
        if (rel === "sw.js" || rel === "_headers" || rel === "_redirects" || rel === "version.json") continue;
        if (rel === "robots.txt" || rel.startsWith("og-")) continue; // crawler-facing files; don't download them into every client
        urls.add(`/${rel}`);
      }
      const source = readFileSync(swSrc, "utf8");
      const { code } = await transformWithOxc(source, swSrc, { lang: "ts" });
      const body = code.replace(/^\s*export\s*\{\s*\};?\s*$/m, "");
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: JSON.stringify({ build: appBuild }),
      });
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source:
          `/* Foxpad service worker — build ${appBuild} */\n` +
          `const __FP_BUILD__ = ${JSON.stringify(appBuild)};\n` +
          `const __FP_PRECACHE__ = ${JSON.stringify([...urls])};\n` +
          body,
      });
    },
  };
}

/**
 * Allows the tiny synchronous boot-theme inline `<script data-fp-boot>` in index.html under strict CSP by
 * computing its exact SHA-256 hash and injecting it into `script-src` (in both dev and build).
 */
function foxpadBootCsp(): Plugin {
  return {
    name: "foxpad-boot-csp",
    transformIndexHtml(html) {
      const m = /<script\s+data-fp-boot>([\s\S]*?)<\/script>/.exec(html);
      if (!m) return html;
      const digest = createHash("sha256").update(m[1], "utf8").digest("base64");
      return html.replace("script-src 'self'", `script-src 'self' 'sha256-${digest}'`);
    },
  };
}

// Client PWA build. Output goes to dist/client, served by the Worker's static assets binding.
export default defineConfig(({ command }) => {
  const appBuild = command === "build" ? computeAppBuild() : "dev";
  return {
    root: clientDir,
    publicDir,
    define: {
      __FP_APP_BUILD__: JSON.stringify(appBuild),
    },
    plugins: [foxpadBootCsp(), foxpadServiceWorker(appBuild)],
    build: {
      outDir: resolve(import.meta.dirname, "dist/client"),
      emptyOutDir: true,
      rolldownOptions: {
        input: {
          main: resolve(clientDir, "index.html"),
          // The private-share viewer (/s/:slug) is optional so the shell builds on its own.
          ...(existsSync(viewerHtml) ? { viewer: viewerHtml } : {}),
        },
      },
    },
    server: {
      // `npm run dev` = UI-only dev server (no sync). Use `npm run dev:worker` for the full stack.
      port: 5173,
    },
  };
});
