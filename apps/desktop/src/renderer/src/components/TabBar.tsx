/**
 * Tabs over the main area (docs/01-DESIGN.md section 18, workspace): media, briefs and analysis
 * results, each its own tab. The marker
 * under the active tab slides over and stretches on the way (global.css, .aulve-liquid). A middle
 * click or the cross closes a tab; Ctrl+W and Ctrl+Tab are handled by the window.
 */
import { makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { Dismiss12Regular } from '@fluentui/react-icons';
import { type ReactElement, type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';

const useStyles = makeStyles({
  bar: {
    position: 'relative',
    display: 'flex',
    alignItems: 'stretch',
    height: '34px',
    flexShrink: 0,
    overflowX: 'auto',
    overflowY: 'hidden',
    scrollbarWidth: 'thin',
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  tab: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    maxWidth: '220px',
    flexShrink: 0,
    padding: `0 6px 0 ${tokens.spacingHorizontalM}`,
    border: 'none',
    borderRight: `1px solid ${tokens.colorNeutralStroke3}`,
    backgroundColor: 'transparent',
    color: tokens.colorNeutralForeground3,
    cursor: 'pointer',
    fontSize: tokens.fontSizeBase200,
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundHover, color: tokens.colorNeutralForeground1 },
    ':focus-visible': { outline: `2px solid ${tokens.colorStrokeFocus2}`, outlineOffset: '-2px' },
  },
  active: { backgroundColor: tokens.colorNeutralBackground1, color: tokens.colorNeutralForeground1, ':hover': { backgroundColor: tokens.colorNeutralBackground1 } },
  icon: { display: 'flex', flexShrink: 0 },
  iconActive: { color: tokens.colorBrandForeground1 },
  label: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  id: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground3 },
  close: {
    display: 'flex',
    padding: '3px',
    borderRadius: tokens.borderRadiusSmall,
    color: tokens.colorNeutralForeground3,
    opacity: 0,
    ':hover': { backgroundColor: tokens.colorSubtleBackgroundPressed, color: tokens.colorNeutralForeground1 },
  },
  closeShown: { opacity: 1 },
  marker: {
    position: 'absolute',
    left: 0,
    bottom: 0,
    height: '2px',
    pointerEvents: 'none',
    transitionProperty: 'translate, width',
    transitionDuration: 'var(--aulve-mid)',
    transitionTimingFunction: 'var(--aulve-ease-spring)',
  },
  trailing: {
    position: 'sticky',
    right: 0,
    marginLeft: 'auto',
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
    padding: `0 ${tokens.spacingHorizontalXS}`,
    backgroundColor: tokens.colorNeutralBackground2,
    borderLeft: `1px solid ${tokens.colorNeutralStroke3}`,
  },
  markerFill: { display: 'block', width: '100%', height: '100%', borderRadius: '2px', backgroundColor: tokens.colorBrandBackground },
});

/** One tab: `key` is a media id, `brief:<id>` or `result:<file>`. */
export interface TabItem {
  key: string;
  label: string;
  /** A short id beside the label (m1, b-0002). */
  sub?: string;
  icon: ReactElement;
  title?: string;
}

export interface TabBarProps {
  tabs: TabItem[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  /** Controls at the right end (the split button). */
  trailing?: ReactNode;
}

export function TabBar({ tabs, activeId, onSelect, onClose, trailing }: TabBarProps) {
  const styles = useStyles();
  const { t } = useI18n();
  const barRef = useRef<HTMLDivElement>(null);
  const [marker, setMarker] = useState<{ x: number; w: number; n: number } | null>(null);
  const [hover, setHover] = useState<string | null>(null);

  // Measure the active tab; a new position restarts the stretch (the key changes).
  useLayoutEffect(() => {
    const el = barRef.current?.querySelector<HTMLElement>(`[data-tab="${activeId ?? ''}"]`);
    if (!el) return setMarker(null);
    setMarker((m) => (m && m.x === el.offsetLeft && m.w === el.offsetWidth ? m : { x: el.offsetLeft, w: el.offsetWidth, n: (m?.n ?? 0) + 1 }));
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  if (tabs.length === 0) return null;
  return (
    <div className={styles.bar} ref={barRef} role="tablist" data-testid="tab-bar">
      {tabs.map((tab) => {
        const active = tab.key === activeId;
        return (
          <div
            key={tab.key}
            role="tab"
            tabIndex={0}
            aria-selected={active}
            className={mergeClasses(styles.tab, active && styles.active, 'aulve-appear')}
            title={tab.title ?? tab.label}
            onClick={() => onSelect(tab.key)}
            onAuxClick={(e) => e.button === 1 && onClose(tab.key)}
            onKeyDown={(e) => e.key === 'Enter' && onSelect(tab.key)}
            onMouseEnter={() => setHover(tab.key)}
            onMouseLeave={() => setHover((h) => (h === tab.key ? null : h))}
            data-tab={tab.key}
            data-testid={`tab-${tab.key}`}
          >
            <span className={mergeClasses(styles.icon, active && styles.iconActive)}>{tab.icon}</span>
            <span className={styles.label}>{tab.label}</span>
            {tab.sub && <span className={styles.id}>{tab.sub}</span>}
            <span
              role="button"
              tabIndex={-1}
              aria-label={t('tabs.close')}
              title={t('tabs.close')}
              className={mergeClasses(styles.close, (active || hover === tab.key) && styles.closeShown, 'aulve-press')}
              onClick={(e) => {
                e.stopPropagation();
                onClose(tab.key);
              }}
              data-testid={`tab-close-${tab.key}`}
            >
              <Dismiss12Regular />
            </span>
          </div>
        );
      })}
      {trailing && <span className={styles.trailing}>{trailing}</span>}
      {marker && (
        // The outer marker slides (translate); the inner one, new on each move, stretches once.
        <span className={styles.marker} style={{ translate: `${marker.x}px 0`, width: `${marker.w}px` }} aria-hidden>
          <span key={marker.n} className={mergeClasses(styles.markerFill, 'aulve-liquid-h')} />
        </span>
      )}
    </div>
  );
}
