import { makeStyles, tokens } from '@fluentui/react-components';

/**
 * Layout and shared pieces of the workbench. Surfaces go from dark to light
 * as they get closer to the work: window frame (Background3), side panels and
 * inspector (Background2), preview and timeline (Background1).
 */
export const useShellStyles = makeStyles({
  shell: {
    display: 'grid',
    gridTemplateRows: '44px minmax(0, 1fr) 24px',
    gridTemplateColumns: '48px auto minmax(0, 1fr) auto',
    gridTemplateAreas: '"cmd cmd cmd cmd" "nav panel main inspector" "status status status status"',
    height: '100vh',
    backgroundColor: tokens.colorNeutralBackground3,
    color: tokens.colorNeutralForeground1,
  },

  // Command bar: brand, project switcher, the main action, app settings.
  cmd: {
    gridArea: 'cmd',
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXS,
    paddingLeft: tokens.spacingHorizontalM,
    paddingRight: tokens.spacingHorizontalS,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground3,
    minWidth: 0,
  },
  logo: { display: 'block', flexShrink: 0 },
  brand: { fontWeight: tokens.fontWeightSemibold, fontSize: tokens.fontSizeBase400, marginLeft: tokens.spacingHorizontalXS, marginRight: tokens.spacingHorizontalXS, flexShrink: 0 },
  cmdSlash: { color: tokens.colorNeutralForeground4, flexShrink: 0 },
  projectButton: { maxWidth: '320px', minWidth: 0, fontWeight: tokens.fontWeightRegular },
  projectName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  spacer: { flexGrow: 1 },
  cmdDivider: { width: '1px', height: '20px', backgroundColor: tokens.colorNeutralStroke2, marginLeft: tokens.spacingHorizontalS, marginRight: tokens.spacingHorizontalXS, flexShrink: 0 },
  kbd: {
    marginLeft: tokens.spacingHorizontalS,
    padding: `0 ${tokens.spacingHorizontalXS}`,
    borderRadius: tokens.borderRadiusSmall,
    backgroundColor: 'rgba(255, 255, 255, 0.18)',
    fontSize: tokens.fontSizeBase100,
    fontWeight: tokens.fontWeightRegular,
    lineHeight: tokens.lineHeightBase200,
  },

  // Left rail: one button per side panel.
  nav: {
    gridArea: 'nav',
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: tokens.spacingVerticalS,
    paddingTop: tokens.spacingVerticalM,
    borderRight: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground3,
  },
  navSlot: { position: 'relative', display: 'flex' },
  navSlotActive: {},
  // The active view's marker: slides between the buttons and stretches on the way (global.css).
  navMarker: {
    position: 'absolute',
    left: '2px',
    top: 0,
    width: '3px',
    pointerEvents: 'none',
    transitionProperty: 'translate, height',
    transitionDuration: 'var(--aulve-mid)',
    transitionTimingFunction: 'var(--aulve-ease-spring)',
  },
  navMarkerFill: { display: 'block', width: '100%', height: '100%', borderRadius: tokens.borderRadiusCircular, backgroundColor: tokens.colorBrandBackground },
  navButton: { color: tokens.colorNeutralForeground3 },
  navActive: { color: tokens.colorBrandForeground1, backgroundColor: tokens.colorSubtleBackgroundSelected },
  navBadge: { position: 'absolute', top: '-2px', right: '-4px', pointerEvents: 'none' },

  // The media list on top of the file tree in the files view.
  mediaSection: { display: 'flex', flexDirection: 'column', flexShrink: 0, maxHeight: '42%', minHeight: '96px', borderBottom: `1px solid ${tokens.colorNeutralStroke2}` },

  // Side panel (media or briefs), resizable.
  panel: {
    gridArea: 'panel',
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    borderRight: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  panelHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalS,
    height: '40px',
    flexShrink: 0,
    paddingLeft: tokens.spacingHorizontalM,
    paddingRight: tokens.spacingHorizontalS,
  },
  panelTitle: { flexGrow: 1, fontWeight: tokens.fontWeightSemibold, fontSize: tokens.fontSizeBase300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  count: { color: tokens.colorNeutralForeground3, fontWeight: tokens.fontWeightRegular, marginLeft: tokens.spacingHorizontalXS },
  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: tokens.spacingVerticalS,
    margin: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalM}`,
    padding: `${tokens.spacingVerticalL} ${tokens.spacingHorizontalM}`,
    border: `1px dashed ${tokens.colorNeutralStroke1}`,
    borderRadius: tokens.borderRadiusLarge,
    color: tokens.colorNeutralForeground3,
    textAlign: 'center',
  },
  emptyIcon: { fontSize: '28px', color: tokens.colorNeutralForeground4 },

  // Preview over timeline; the timeline is resizable.
  main: {
    gridArea: 'main',
    display: 'flex',
    flexDirection: 'column',
    gap: '1px',
    minWidth: 0,
    minHeight: 0,
    backgroundColor: tokens.colorNeutralStroke2,
  },
  /** The focused pane and, in a split, the companion beside it; lines between their timelines on top. */
  panes: { position: 'relative', flexGrow: 1, minHeight: 0, display: 'flex', gap: '1px' },
  focusPane: { position: 'relative', flex: '1 1 0', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '1px' },
  /** In a split, a line in the brand colour on top of the focused pane. */
  focusPaneSplit: {
    '::before': { content: '""', position: 'absolute', left: 0, right: 0, top: 0, height: '2px', backgroundColor: tokens.colorBrandBackground, zIndex: 3, pointerEvents: 'none' },
  },
  companion: { order: 1, backgroundColor: tokens.colorNeutralBackground1 },
  mainTop: { flexGrow: 1, minHeight: '120px', display: 'flex', flexDirection: 'column' },
  /** A brief or an analysis result in a tab: takes the preview's and the timeline's room. */
  page: { flexGrow: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflowY: 'auto', backgroundColor: tokens.colorNeutralBackground1 },
  pageInner: { width: '100%', maxWidth: '880px', margin: '0 auto', padding: `${tokens.spacingVerticalM} ${tokens.spacingHorizontalL}`, boxSizing: 'border-box' },
  mainBottom: { position: 'relative', flexShrink: 0, display: 'flex', flexDirection: 'column', minHeight: '120px' },
  pane: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, backgroundColor: tokens.colorNeutralBackground1 },
  paneHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXXS,
    height: '36px',
    flexShrink: 0,
    paddingLeft: tokens.spacingHorizontalS,
    paddingRight: tokens.spacingHorizontalS,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    color: tokens.colorNeutralForeground3,
    minWidth: 0,
    overflow: 'hidden',
  },
  paneBody: {
    flexGrow: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: tokens.spacingHorizontalXXL,
    color: tokens.colorNeutralForeground3,
    textAlign: 'center',
    minHeight: 0,
    overflowY: 'auto',
  },
  /** A run of header text that gives way first when the header gets narrow. */
  shrink: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  headerGroup: { display: 'flex', alignItems: 'center', flexShrink: 0 },

  // Inspector, resizable.
  inspector: {
    gridArea: 'inspector',
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    borderLeft: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  inspectorScroll: {
    flexGrow: 1,
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalL,
    padding: `${tokens.spacingVerticalM} ${tokens.spacingHorizontalL} ${tokens.spacingVerticalXL}`,
    overflowY: 'auto',
    overflowX: 'hidden',
    minWidth: 0,
  },
  section: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0 },
  sectionTitle: { fontWeight: tokens.fontWeightSemibold, fontSize: tokens.fontSizeBase300 },
  /** Small caption above a group of fields. */
  label: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  divider: { flexGrow: 0 },
  fields: { display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', columnGap: tokens.spacingHorizontalM, rowGap: tokens.spacingVerticalXS, minWidth: 0 },
  fieldLabel: { color: tokens.colorNeutralForeground3 },
  fieldValue: { overflowWrap: 'anywhere', minWidth: 0 },

  status: {
    gridArea: 'status',
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalL,
    paddingLeft: tokens.spacingHorizontalM,
    paddingRight: tokens.spacingHorizontalM,
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground3,
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    minWidth: 0,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
  },
  statusItem: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS },
  ok: { color: tokens.colorPaletteGreenForeground1 },
  bad: { color: tokens.colorPaletteRedForeground1 },
  toast: { gridArea: 'main', alignSelf: 'start', justifySelf: 'center', width: 'min(720px, calc(100% - 24px))', marginTop: tokens.spacingVerticalS, zIndex: 10, minWidth: 0 },
  mono: { fontFamily: tokens.fontFamilyMonospace },
});
