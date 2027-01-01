/**
 * File: tailwind.config.ts
 * Purpose: Tailwind CSS config — maps token classes (bg-background, text-primary, …) to app.css variables.
 * Backlinks: src/app.css, src/lib/components/ui/*, src/lib/components/aspa/*
 */
import type { Config } from 'tailwindcss';

const token = (name: string) => `color-mix(in oklch, var(--${name}) calc(<alpha-value> * 100%), transparent)`;

export default {
  // Dark editorial is the :root default; .light opts out, so dark: variants key off it.
  darkMode: ['class', ':root:not(.light)'],
  content: ['./src/**/*.{html,js,svelte,ts}'],
  theme: {
    extend: {
      colors: {
        border: token('border'),
        input: token('input'),
        ring: token('ring'),
        background: token('background'),
        foreground: token('foreground'),
        primary: { DEFAULT: token('primary'), foreground: token('primary-foreground') },
        secondary: { DEFAULT: token('secondary'), foreground: token('secondary-foreground') },
        muted: { DEFAULT: token('muted'), foreground: token('muted-foreground') },
        accent: { DEFAULT: token('accent'), foreground: token('accent-foreground') },
        destructive: {
          DEFAULT: token('destructive'),
          foreground: token('destructive-foreground'),
          soft: token('destructive-soft'),
        },
        success: { DEFAULT: token('success'), foreground: token('success-foreground'), soft: token('success-soft') },
        warning: { DEFAULT: token('warning'), foreground: token('warning-foreground'), soft: token('warning-soft') },
        info: { DEFAULT: token('info'), foreground: token('info-foreground') },
        card: { DEFAULT: token('card'), foreground: token('card-foreground') },
        popover: { DEFAULT: token('popover'), foreground: token('popover-foreground') },
        overlay: token('overlay'),
        sidebar: { DEFAULT: token('sidebar'), foreground: token('sidebar-foreground'), border: token('sidebar-border') },
      },
      fontFamily: {
        sans: ['"Figtree Variable"', 'ui-rounded', '-apple-system', 'BlinkMacSystemFont', 'system-ui', 'sans-serif'],
        display: ['"Figtree Variable"', 'ui-rounded', '-apple-system', 'BlinkMacSystemFont', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono Variable"', 'ui-monospace', 'monospace'],
      },
      borderColor: {
        DEFAULT: token('border'),
      },
      borderRadius: {
        control: '0.75rem',
        card: '1.25rem',
        floating: '1.5rem',
        modal: '1.5rem',
        pill: '9999px',
      },
      opacity: {
        8: '0.08',
        12: '0.12',
        16: '0.16',
        68: '0.68',
        92: '0.92',
      },
      transitionTimingFunction: {
        enter: 'cubic-bezier(0, 0, 0.2, 1)',
        exit: 'cubic-bezier(0.4, 0, 1, 1)',
      },
    },
  },
  plugins: [],
} satisfies Config;
