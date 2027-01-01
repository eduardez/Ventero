/**
 * File: src/lib/nav.ts
 * Purpose: Navigation groups and active-state helpers for desktop rail and mobile nav.
 * Backlinks: src/lib/components/aspa/sidebar.svelte, src/lib/components/aspa/mobile-nav.svelte
 */

export interface NavItem {
  href: string;
  label: string;
  icon: string;
}

export interface NavGroup {
  id: string;
  label: string;
  icon: string;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: 'operations',
    label: 'Operations',
    icon: 'overview',
    items: [
      { href: '/overview', label: 'Overview', icon: 'overview' },
      { href: '/workers', label: 'Workers', icon: 'workers' },
      { href: '/nodes', label: 'Nodes', icon: 'workers' },
      { href: '/enroll', label: 'Enroll', icon: 'workers' },
      { href: '/jobs', label: 'Jobs', icon: 'jobs' },
    ],
  },
  {
    id: 'scheduling',
    label: 'Scheduling',
    icon: 'queues',
    items: [{ href: '/queues', label: 'Queues', icon: 'queues' }],
  },
  {
    id: 'integrations',
    label: 'Integrations',
    icon: 'integrations',
    items: [{ href: '/integrations', label: 'Integrations', icon: 'integrations' }],
  },
  {
    id: 'administration',
    label: 'Administration',
    icon: 'settings',
    items: [
      { href: '/users', label: 'Users', icon: 'users' },
      { href: '/settings', label: 'Settings', icon: 'settings' },
      { href: '/audit', label: 'Audit', icon: 'audit' },
    ],
  },
  {
    id: 'development',
    label: 'Development',
    icon: 'playground',
    items: [{ href: '/playground', label: 'API Playground', icon: 'playground' }],
  },
];

export function isActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(href + '/');
}

export function findCurrentModule(pathname: string): NavGroup | undefined {
  return NAV_GROUPS.find((group) => group.items.some((item) => isActive(pathname, item.href)));
}

export function navGroupFor(pathname: string): NavGroup {
  return findCurrentModule(pathname) ?? NAV_GROUPS[0];
}

