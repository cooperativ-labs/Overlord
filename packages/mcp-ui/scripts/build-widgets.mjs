// Builds every production widget under widgets/<name>/ into ONE self-contained HTML
// file, dist/<name>.html, with scripts and styles inlined. The hosted MCP server
// (mcp/widgets.ts) serves those files as text/html;profile=mcp-app resources, so
// a built file must make no request of its own: the resource CSP is empty. The
// build fails if any output still references an external script, stylesheet,
// font, image or frame.
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const widgetsRoot = path.join(packageRoot, 'widgets');
const distRoot = path.join(packageRoot, 'dist');
const stagingRoot = path.join(distRoot, '.build');

/** Widgets only the preview server shows; built with `--preview` or by name. */
const DEV_ONLY_WIDGETS = new Set(['placeholder']);

const args = process.argv.slice(2);
const preview = args.includes('--preview');
const only = args.filter(arg => arg !== '--preview');
const widgets = readdirSync(widgetsRoot)
  .filter(name => statSync(path.join(widgetsRoot, name)).isDirectory())
  .filter(name => (only.length > 0 ? only.includes(name) : preview || !DEV_ONLY_WIDGETS.has(name)))
  .sort();

if (widgets.length === 0) throw new Error('No widgets to build.');

/** Anything that would make the browser fetch from elsewhere. */
const EXTERNAL_REFERENCES = [
  /<script\b[^>]*\bsrc\s*=/i,
  /<link\b[^>]*\brel\s*=\s*["']?(stylesheet|preload|modulepreload|icon)/i,
  /<iframe\b/i,
  /@import\s+(url\()?["']?(https?:)?\/\//i,
  /url\(\s*["']?(https?:)?\/\//i,
  /<img\b[^>]*\bsrc\s*=\s*["']?(https?:)?\/\//i
];

rmSync(distRoot, { recursive: true, force: true });
mkdirSync(distRoot, { recursive: true });

const manifest = {};
for (const name of widgets) {
  const root = path.join(widgetsRoot, name);
  const outDir = path.join(stagingRoot, name);
  await build({
    configFile: false,
    root,
    base: './',
    logLevel: 'warn',
    plugins: [react(), tailwindcss(), viteSingleFile({ removeViteModuleLoader: true })],
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      outDir,
      emptyOutDir: true,
      target: 'es2022',
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      cssCodeSplit: false,
      reportCompressedSize: false,
      rollupOptions: {
        onwarn(warning, warn) {
          // zod ships comments Rollup cannot place; they are dropped harmlessly.
          if (warning.code === 'INVALID_ANNOTATION') return;
          warn(warning);
        }
      }
    }
  });
  const html = readFileSync(path.join(outDir, 'index.html'), 'utf8');
  for (const pattern of EXTERNAL_REFERENCES) {
    if (pattern.test(html)) {
      throw new Error(
        `Widget ${name} references an external resource (${pattern}); widgets must be self-contained.`
      );
    }
  }
  writeFileSync(path.join(distRoot, `${name}.html`), html);
  manifest[name] = {
    file: `${name}.html`,
    bytes: Buffer.byteLength(html),
    sha256: createHash('sha256').update(html).digest('hex')
  };
  console.log(`Built dist/${name}.html (${(Buffer.byteLength(html) / 1024).toFixed(1)} KiB)`);
}

rmSync(stagingRoot, { recursive: true, force: true });
writeFileSync(path.join(distRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
