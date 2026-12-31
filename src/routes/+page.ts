/** File: src/routes/+page.ts
 * Purpose: Root route load — redirect to the dashboard overview.
 * Backlinks: src/routes/(dashboard)/overview/+page.svelte
 * Last: 2025-12-30 */
import { redirect } from '@sveltejs/kit';
export function load() {
  redirect(307, '/overview');
}
