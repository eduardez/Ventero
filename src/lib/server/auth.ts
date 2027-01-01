/**
 * File: src/lib/server/auth.ts
 * Purpose: Barrel re-export for the authentication layer (session, Discord OAuth2, RBAC).
 * Backlinks: src/routes/**, src/hooks.server.ts, src/lib/server/auth/**
 * Last: 2025-12-30
 */

export * from './auth/session';
export * from './auth/discord';
export * from './auth/rbac';
export { safeEqual } from './discord/signature';
