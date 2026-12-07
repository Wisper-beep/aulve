/**
 * Aulve's Fluent themes: the brand ramp is the violet of the logo (OKLCH hue
 * 286, shade 80 = #6c48ea), so primary buttons, focus, selection and the
 * waveform match the app icon. The logo's orange is the accent for the one
 * thing that needs the eye most: the playhead.
 */
import { type BrandVariants, type Theme, createDarkTheme, createLightTheme } from '@fluentui/react-components';

const brand: BrandVariants = {
  10: '#07021e',
  20: '#110436',
  30: '#1d0751',
  40: '#29096d',
  50: '#38118e',
  60: '#4720ab',
  70: '#5932cd',
  80: '#6c48ea',
  90: '#7b62f5',
  100: '#8c7cf9',
  110: '#9e94fd',
  120: '#b1acfe',
  130: '#c2bfff',
  140: '#d3d2ff',
  150: '#e2e1fe',
  160: '#f0f0fe',
};

/** The logo's orange. */
export const ACCENT = '#fd923e';

export const lightTheme: Theme = createLightTheme(brand);

const dark = createDarkTheme(brand);
// Fluent's advice for dark themes: lighter brand foregrounds, so text and icons stay readable.
export const darkTheme: Theme = {
  ...dark,
  colorBrandForeground1: brand[110],
  colorBrandForeground2: brand[120],
  colorBrandForegroundLink: brand[110],
  colorBrandForegroundLinkHover: brand[120],
  colorBrandForegroundLinkPressed: brand[100],
  colorNeutralForeground2BrandHover: brand[110],
  colorNeutralForeground2BrandPressed: brand[100],
  colorNeutralForeground2BrandSelected: brand[110],
  colorCompoundBrandForeground1: brand[110],
  colorCompoundBrandStroke: brand[110],
};
