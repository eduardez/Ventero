/**
 * File: vite.config.ts
 * Purpose: Vite + SvelteKit 3 configuration (adapter-node, path aliases, Tailwind).
 * Backlinks: svelte.config.js (removed), src/app.css, src/routes/**
 * Last: 2025-12-30
 */

import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter(),
      alias: {
        $lib: 'src/lib',
        $components: 'src/lib/components',
        $ui: 'src/lib/components/ui',
        $aspa: 'src/lib/components/aspa',
        $geist: 'src/lib/components/geist',
      },
    }),
  ],
  server: {
    port: 5173,
    host: true,
  },
});
