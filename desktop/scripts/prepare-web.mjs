#!/usr/bin/env node
// Copy the static export (web/out, from `AULA_STATIC_EXPORT=1 bun run build`)
// into desktop/renderer/ and make it self-contained:
// - web/src/app/layout.tsx links Google Fonts. The desktop app loads nothing
//   remote, so that URL is pointed at a local, empty stylesheet; the CSS
//   falls back to a locally installed Inter or system-ui. The URL is
//   rewritten in the HTML and in the RSC payloads (inline scripts and .txt)
//   so the markup React hydrates matches the payload.
// - Fails if any other remote URL is still loaded by markup.
//
// Usage: node scripts/prepare-web.mjs [path/to/web/out]

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.resolve(process.argv[2] ?? path.join(desktopDir, '..', 'web', 'out'));
const dest = path.join(desktopDir, 'renderer');

if (!existsSync(path.join(src, 'index.html'))) {
  console.error(`prepare-web: ${src}/index.html not found. Run "bun run build:web" first.`);
  process.exit(1);
}

rmSync(dest, { recursive: true, force: true });
cpSync(src, dest, { recursive: true });

const FONT_CSS = '/_desktop/fonts.css';
mkdirSync(path.join(dest, '_desktop'), { recursive: true });
writeFileSync(
  path.join(dest, FONT_CSS),
  '/* Desktop build: Google Fonts is not loaded (no remote content).\n' +
    "   body uses 'Inter' if installed locally, else system-ui. */\n",
);

// "?" survives HTML-escaping and JSON-in-JS escaping, so matching up to it
// rewrites every encoding of the URL; the query string is ignored by the
// app:// handler.
const GOOGLE_FONTS = /https:\/\/fonts\.googleapis\.com\/css2\?/g;
// Markup that would make the page load something remote.
const REMOTE_LOAD = [
  /\b(?:src|href|srcset|poster|data)\s*=\s*["']?\s*(?:https?:)?\/\//i,
  /\\?"(?:src|href)\\?"\s*:\s*\\?"(?:https?:)?\/\//i,
  /fonts\.(?:googleapis|gstatic)\.com/i,
];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

let rewritten = 0;
const problems = [];
for (const file of walk(dest)) {
  if (!/\.(html|txt)$/.test(file)) continue;
  const before = readFileSync(file, 'utf8');
  const after = before.replace(GOOGLE_FONTS, `${FONT_CSS}?`);
  if (after !== before) {
    writeFileSync(file, after);
    rewritten++;
  }
  for (const re of REMOTE_LOAD) {
    const m = after.match(re);
    if (m) problems.push(`${path.relative(dest, file)}: ${m[0]}`);
  }
}

if (problems.length) {
  console.error('prepare-web: remote references left in the export:\n  ' + problems.join('\n  '));
  process.exit(1);
}
console.log(`prepare-web: ${path.relative(desktopDir, dest)}/ ready from ${src} (${rewritten} files rewritten)`);
