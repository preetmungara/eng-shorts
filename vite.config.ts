import { readFileSync, rmSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';

function readCheckpoint(): Record<string, unknown> {
  for (const path of ['data/shorts.json', 'public/shorts.json']) {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch {
      // The next path, or no checkpoint at all.
    }
  }
  return {};
}

// ponytail: file:// blocks module scripts and fetch. `vite build --mode file` inlines the catalog. The web build does not.
function fileCatalog(): string {
  const articles = JSON.parse(readFileSync('public/articles.json', 'utf8')) as { id: string; short?: unknown }[];
  const shorts = readCheckpoint();
  for (const a of articles) if (a.short == null && shorts[a.id]) a.short = shorts[a.id];
  return JSON.stringify(articles).replace(/</g, '\\u003c');
}

function dropCheckpoint(): Plugin {
  return {
    name: 'drop-checkpoint',
    apply: 'build',
    closeBundle() {
      rmSync('dist/shorts.json', { force: true });
    },
  };
}

function fileOpen(): Plugin {
  return {
    name: 'file-open',
    apply: 'build',
    transformIndexHtml(html) {
      const json = fileCatalog();
      return html
        .replaceAll(' type="module"', '')
        .replaceAll(' crossorigin', '')
        .replace(/<link rel="modulepreload"[^>]*>/g, '')
        .replace(/<script src="\.\/assets\//, '<script defer src="./assets/')
        .replace('</body>', `<script type="application/json" id="articles-data">${json}</script></body>`);
    },
  };
}

const fileBuild = process.argv.includes('--mode') && process.argv[process.argv.indexOf('--mode') + 1] === 'file';

export default defineConfig({
  base: './',
  plugins: [preact(), dropCheckpoint(), ...(fileBuild ? [fileOpen()] : [])],
  ...(fileBuild
    ? { build: { modulePreload: false, rollupOptions: { output: { format: 'iife' as const, name: 'EngShorts', inlineDynamicImports: true } } } }
    : {}),
});
