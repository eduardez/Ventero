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
  // DB-backed test files share one PostgreSQL; parallel files race delivery
  // leases and run rows. Serial execution keeps `bun run test` deterministic.
  test: {
    fileParallelism: false,
  },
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
