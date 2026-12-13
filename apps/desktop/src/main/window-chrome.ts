/**
 * The window has no system title bar: the window's own top bar takes its place (docs/01-DESIGN.md
 * section 18). On Windows and Linux the system draws its window buttons over the bar's right end
 * (title bar overlay), in the bar's colours; on macOS the traffic lights sit at its left end.
 */
import type { BrowserWindowConstructorOptions, TitleBarOverlayOptions } from 'electron';

/** Height of the top bar in the window (styles.ts, the shell's first grid row). */
export const TITLE_BAR_HEIGHT = 44;

/** Fluent's neutral background 3 and a quiet foreground, per theme. */
export function titleBarOverlay(theme: 'dark' | 'light'): TitleBarOverlayOptions {
  return theme === 'dark'
    ? { color: '#141414', symbolColor: '#d6d6d6', height: TITLE_BAR_HEIGHT - 1 }
    : { color: '#f5f5f5', symbolColor: '#424242', height: TITLE_BAR_HEIGHT - 1 };
}

export function titleBarOptions(theme: 'dark' | 'light'): BrowserWindowConstructorOptions {
  if (process.platform === 'darwin') return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 14 } };
  return { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay(theme) };
}
