/**
 * Help and diagnostics (docs/01-DESIGN.md section 8.5): a menu in the command bar with the
 * diagnostics package, the log folder, the log detail, the activity history switch (and clearing
 * it) and the version info; and the export dialog, where the person picks the range and looks
 * through every redacted file before saving one zip. Nothing here is part of the creative work.
 */
import {
  Button,
  Caption1,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Menu,
  MenuDivider,
  MenuGroup,
  MenuGroupHeader,
  MenuItem,
  MenuItemCheckbox,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Radio,
  RadioGroup,
  Spinner,
  Tooltip,
  makeStyles,
  tokens,
} from '@fluentui/react-components';
import { ArrowDownload16Regular, ArrowDownload20Regular, Copy20Regular, Delete20Regular, Folder20Regular, QuestionCircle20Regular } from '@fluentui/react-icons';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import type { ExportItem, ExportPreview, ExportRange, PreparedExport, Settings } from '../../../shared/api';
import { type MessageKey, useI18n } from '../i18n';

const api = window.aulve;

const useStyles = makeStyles({
  anchor: { position: 'relative', display: 'flex' },
  status: {
    position: 'absolute',
    top: 'calc(100% + 4px)',
    right: 0,
    whiteSpace: 'nowrap',
    padding: `2px ${tokens.spacingHorizontalS}`,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackgroundInverted,
    color: tokens.colorNeutralForegroundInverted,
    fontSize: tokens.fontSizeBase200,
    zIndex: 10,
    pointerEvents: 'none',
  },
  wide: { width: 'min(1100px, 96vw)', maxWidth: '96vw' },
  content: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, maxHeight: '72vh', overflowY: 'auto' },
  meta: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere' },
  range: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: tokens.spacingHorizontalS },
  split: { display: 'grid', gridTemplateColumns: 'minmax(260px, 2fr) 3fr', gap: tokens.spacingHorizontalM, minHeight: 0, height: '52vh' },
  list: { overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '2px', paddingRight: tokens.spacingHorizontalXS },
  group: { marginTop: tokens.spacingVerticalS, fontWeight: tokens.fontWeightSemibold },
  item: {
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXS,
    minWidth: 0,
    borderRadius: tokens.borderRadiusSmall,
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover },
  },
  itemOn: { backgroundColor: tokens.colorNeutralBackground1Selected },
  path: { flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
  size: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200, flexShrink: 0 },
  preview: {
    overflow: 'auto',
    margin: 0,
    padding: tokens.spacingVerticalS,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground3,
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  image: { maxWidth: '100%', height: 'auto', borderRadius: tokens.borderRadiusMedium },
  error: { color: tokens.colorPaletteRedForeground1, overflowWrap: 'anywhere' },
});

const sizeText = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** The help menu of the command bar. */
export function HelpMenu({
  settings,
  onSettings,
  hasProject,
  open,
  onOpenChange,
  trigger,
}: {
  settings: Settings;
  onSettings: (s: Settings) => void;
  hasProject: boolean;
  /** Controlled by the menu bar (Alt+H). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The menu bar's title button; an icon button when left out. */
  trigger?: ReactElement;
}) {
  const styles = useStyles();
  const { t } = useI18n();
  const [exporting, setExporting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(null), 2500);
    return () => clearTimeout(timer);
  }, [status]);

  const checked = { detail: [settings.logging.detail], activity: settings.activity.enabled ? ['on'] : [] };
  const onCheck = async (name: string, values: string[]) => {
    if (name === 'detail') onSettings(await api.settings.update({ logging: { detail: values[0] === 'verbose' ? 'verbose' : 'standard' } }));
    if (name === 'activity') onSettings(await api.settings.update({ activity: { enabled: values.includes('on') } }));
  };
  const copyVersion = async () => {
    const info = await api.app.info();
    await navigator.clipboard.writeText(`Aulve ${info.version} · Electron ${info.electron} · ${info.platform}-${info.arch}${info.packaged ? '' : ' (dev)'}`);
    setStatus(t('help.versionCopied'));
  };
  const clear = async () => {
    setClearing(false);
    const r = await api.diagnostics.clearActivity();
    setStatus(r.ok ? t('help.cleared') : `${r.error.code}: ${r.error.message}`);
  };

  return (
    <span className={styles.anchor}>
      <Menu
        checkedValues={checked}
        onCheckedValueChange={(_e, d) => void onCheck(d.name, d.checkedItems)}
        positioning="below-start"
        {...(open !== undefined && { open, onOpenChange: (_e: unknown, d: { open: boolean }) => onOpenChange?.(d.open) })}
      >
        <MenuTrigger disableButtonEnhancement>
          {trigger ?? (
            <Tooltip content={t('help.button')} relationship="label">
              <Button appearance="subtle" size="small" icon={<QuestionCircle20Regular />} data-testid="cmd-help" />
            </Tooltip>
          )}
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            <MenuItem icon={<ArrowDownload20Regular />} onClick={() => setExporting(true)} data-testid="menu-export-diagnostics">
              {t('help.export')}
            </MenuItem>
            <MenuItem icon={<Folder20Regular />} onClick={() => void api.diagnostics.revealLogs()} data-testid="menu-reveal-logs">
              {t('help.revealLogs')}
            </MenuItem>
            <MenuDivider />
            <MenuGroup>
              <MenuGroupHeader>{t('help.detail')}</MenuGroupHeader>
              <MenuItemRadio name="detail" value="standard" data-testid="menu-detail-standard">
                {t('help.detail.standard')}
              </MenuItemRadio>
              <MenuItemRadio name="detail" value="verbose" data-testid="menu-detail-verbose">
                {t('help.detail.verbose')}
              </MenuItemRadio>
            </MenuGroup>
            <MenuDivider />
            <MenuItemCheckbox name="activity" value="on" data-testid="menu-activity">
              {t('help.activity')}
            </MenuItemCheckbox>
            <MenuItem icon={<Delete20Regular />} disabled={!hasProject} onClick={() => setClearing(true)} data-testid="menu-clear-activity">
              {t('help.clearActivity')}
            </MenuItem>
            <MenuDivider />
            <MenuItem icon={<Copy20Regular />} onClick={() => void copyVersion()} data-testid="menu-copy-version">
              {t('help.copyVersion')}
            </MenuItem>
          </MenuList>
        </MenuPopover>
      </Menu>
      {status && (
        <span className={styles.status} role="status" data-testid="help-status">
          {status}
        </span>
      )}
      {exporting && <ExportDialog onClose={() => setExporting(false)} />}
      {clearing && (
        <Dialog open onOpenChange={(_e, d) => !d.open && setClearing(false)}>
          <DialogSurface data-testid="clear-activity-dialog">
            <DialogBody>
              <DialogTitle>{t('help.clearTitle')}</DialogTitle>
              <DialogContent>{t('help.clearBody')}</DialogContent>
              <DialogActions>
                <Button onClick={() => setClearing(false)}>{t('help.cancel')}</Button>
                <Button appearance="primary" onClick={() => void clear()} data-testid="clear-activity-confirm">
                  {t('help.clearConfirm')}
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      )}
    </span>
  );
}

const GROUPS: ExportItem['group'][] = ['notes', 'system', 'logs', 'activity', 'project', 'analysis', 'images'];
const RANGES: ExportRange[] = ['current', 'previous', '24h', '7d'];
/** Groups that hold the person's own content (the hint is shown above the first of them). */
const OWN_CONTENT = new Set<ExportItem['group']>(['activity', 'project', 'analysis', 'images']);

function ExportDialog({ onClose }: { onClose: () => void }) {
  const styles = useStyles();
  const { t } = useI18n();
  const [range, setRange] = useState<ExportRange>('current');
  // The gathered list and the range it was gathered for: right after the range changes, the old list
  // is not shown as ready (saving then would export the old range).
  const [gathered, setGathered] = useState<{ range: ExportRange; value: PreparedExport } | null>(null);
  const prepared = gathered?.range === range ? gathered.value : null;
  const [kept, setKept] = useState<Set<string>>(new Set());
  const [shown, setShown] = useState<string | null>(null);
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setGathered(null);
    setShown(null);
    setError(null);
    void api.diagnostics.prepareExport(range).then((r) => {
      if (!live) return;
      if (!r.ok) return setError(`${r.error.code}: ${r.error.message}`);
      setGathered({ range, value: r.value });
      setKept(new Set(r.value.items.filter((i) => i.included).map((i) => i.id)));
    });
    return () => {
      live = false;
    };
  }, [range]);

  useEffect(() => {
    setPreview(null);
    if (!prepared || !shown) return;
    let live = true;
    void api.diagnostics.previewExport(prepared.id, shown).then((r) => {
      if (live) r.ok ? setPreview(r.value) : setError(`${r.error.code}: ${r.error.message}`);
    });
    return () => {
      live = false;
    };
  }, [prepared, shown]);

  const groups = useMemo(() => GROUPS.map((g) => ({ g, items: prepared?.items.filter((i) => i.group === g) ?? [] })).filter((x) => x.items.length > 0), [prepared]);
  const firstOwn = groups.find((x) => OWN_CONTENT.has(x.g))?.g;
  const chosen = prepared?.items.filter((i) => kept.has(i.id)) ?? [];
  const toggle = (ids: string[], on: boolean) =>
    setKept((k) => {
      const next = new Set(k);
      for (const id of ids) on ? next.add(id) : next.delete(id);
      return next;
    });
  const save = async () => {
    if (!prepared) return;
    setBusy(true);
    setError(null);
    const r = await api.diagnostics.saveExport(prepared.id, [...kept]);
    setBusy(false);
    if (!r.ok) setError(`${r.error.code}: ${r.error.message}`);
    else if (r.value) setSaved(r.value.path);
  };

  return (
    <Dialog open onOpenChange={(_e, d) => !d.open && onClose()}>
      <DialogSurface className={styles.wide} data-testid="diag-export-dialog" data-ready={prepared ? 'true' : 'false'}>
        <DialogBody>
          <DialogTitle>{t('export.title')}</DialogTitle>
          <DialogContent className={styles.content}>
            <Caption1 className={styles.meta}>{t('export.intro')}</Caption1>
            <div className={styles.range}>
              <Caption1>{t('export.range')}</Caption1>
              <RadioGroup layout="horizontal" value={range} onChange={(_e, d) => setRange(d.value as ExportRange)}>
                {RANGES.map((r) => (
                  <Radio key={r} value={r} label={t(`export.range.${r}` as MessageKey)} data-testid={`diag-export-range-${r}`} />
                ))}
              </RadioGroup>
            </div>
            {!prepared && !error && <Spinner size="small" label={t('export.preparing')} />}
            {prepared && (
              <div className={styles.split}>
                <div className={styles.list} data-testid="diag-export-items">
                  {groups.map(({ g, items }) => {
                    const on = items.filter((i) => kept.has(i.id)).length;
                    return (
                      <div key={g}>
                        {g === firstOwn && <Caption1 className={styles.meta}>{t('export.projectHint')}</Caption1>}
                        <Checkbox
                          className={styles.group}
                          checked={on === 0 ? false : on === items.length ? true : 'mixed'}
                          onChange={(_e, d) => toggle(items.map((i) => i.id), d.checked === true)}
                          label={`${t(`export.group.${g}` as MessageKey)} (${on}/${items.length})`}
                          data-testid={`diag-export-group-${g}`}
                        />
                        {items.map((i) => (
                          <div
                            key={i.id}
                            className={`${styles.item} ${shown === i.id ? styles.itemOn : ''}`}
                            onClick={() => setShown(i.id)}
                            data-testid="diag-export-item"
                            data-path={i.path}
                            data-kept={kept.has(i.id) ? 'true' : 'false'}
                          >
                            <Checkbox checked={kept.has(i.id)} onChange={(_e, d) => toggle([i.id], d.checked === true)} onClick={(e) => e.stopPropagation()} aria-label={i.path} />
                            <span className={styles.path} title={i.path}>
                              {i.path}
                            </span>
                            <span className={styles.size}>{sizeText(i.bytes)}</span>
                          </div>
                        ))}
                      </div>
                    );
                  })}
                  {prepared.skipped.length > 0 && (
                    <details>
                      <summary>
                        <Caption1>{t('export.skipped', { n: String(prepared.skipped.length) })}</Caption1>
                      </summary>
                      {prepared.skipped.map((s) => (
                        <Caption1 key={s} className={styles.meta} block>
                          {s}
                        </Caption1>
                      ))}
                    </details>
                  )}
                </div>
                <div className={styles.list} data-testid="diag-export-preview">
                  {!shown && <Caption1 className={styles.meta}>{t('export.pick')}</Caption1>}
                  {shown && !preview && <Spinner size="tiny" />}
                  {preview?.kind === 'text' && (
                    <>
                      <pre className={styles.preview}>{preview.text}</pre>
                      {preview.truncated && <Caption1 className={styles.meta}>{t('export.truncated')}</Caption1>}
                    </>
                  )}
                  {preview?.kind === 'image' && <img className={styles.image} src={preview.dataUrl} alt={shown ?? ''} />}
                </div>
              </div>
            )}
            {error && <Caption1 className={styles.error}>{error}</Caption1>}
            {saved && (
              <Caption1 className={styles.meta} data-testid="diag-export-saved">
                {t('export.saved', { path: saved })}
              </Caption1>
            )}
          </DialogContent>
          <DialogActions fluid>
            <Caption1 className={styles.meta}>{t('export.selected', { n: String(chosen.length), size: sizeText(chosen.reduce((n, i) => n + i.bytes, 0)) })}</Caption1>
            <Button onClick={onClose} data-testid="diag-export-close">
              {t('export.close')}
            </Button>
            <Button appearance="primary" icon={<ArrowDownload16Regular />} disabled={!prepared || busy || chosen.length === 0} onClick={() => void save()} data-testid="diag-export-save">
              {t('export.save')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
