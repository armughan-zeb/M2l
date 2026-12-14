/**
 * Vidnets Studio Official Design Tokens
 * Matches src/landing.css + saas-demo-remotion obsidian & sky-violet palette.
 */
export const vidnetsTokens = {
  bg: {
    base: '#050508',
    shell: '#070a12',
    glowCenter: '#12101e',
    surfaceGlass: 'rgba(14, 20, 36, 0.78)',
    surfaceDeep: 'rgba(6, 9, 17, 0.76)',
  },
  accent: '#7c5cff', // Vidnets violet
  accentMid: '#38bdf8', // Vidnets sky blue
  accent2: '#00e0ff', // Electric cyan
  indigo: '#818cf8',
  success: '#34d399',
  warning: '#fbbf24',
  danger: '#ef4444',
  text: '#ededf2',
  textBright: '#ffffff',
  textDim: 'rgba(237, 237, 242, 0.70)',
  textMuted: '#94a3b8',
  surface: '#101018',
  surfaceCard: '#0c111d',
  surfaceBorder: 'rgba(255, 255, 255, 0.11)',
  font: `'Plus Jakarta Sans', 'Inter', 'SF Pro Display', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`,
  fontDisplay: `'Space Grotesk', 'Plus Jakarta Sans', 'Inter', sans-serif`,
  fontMono: `'JetBrains Mono', 'Cascadia Code', Consolas, monospace`,
} as const;
