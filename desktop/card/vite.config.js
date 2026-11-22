import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The Electron window loads dist/index.html from disk, so every path must be relative.
// The strict CSP is added only for the build: Vite's dev server injects an inline script
// (React Fast Refresh) that the CSP would block when you preview the card in a browser.
const csp = {
  name: 'lysten-csp',
  apply: 'build',
  transformIndexHtml: () => [{
    tag: 'meta',
    attrs: { 'http-equiv': 'Content-Security-Policy', content: "default-src 'none'; img-src 'self' data:; style-src 'self'; script-src 'self'" },
    injectTo: 'head-prepend',
  }],
};

export default defineConfig({
  base: './',
  plugins: [react(), csp],
  build: { outDir: 'dist', emptyOutDir: true, assetsInlineLimit: 0, target: 'chrome120' },
});
