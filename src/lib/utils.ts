/** File: src/lib/utils.ts
 * Purpose: Small class-name merge helper shared by UI components.
 * Backlinks: src/lib/components/ui/*.svelte, src/lib/components/aspa/*.svelte
 * Last: 2025-12-30
 */
export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}
