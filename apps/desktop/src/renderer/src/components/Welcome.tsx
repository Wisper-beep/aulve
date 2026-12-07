import { Body1, Button, Caption1, Subtitle2, Title2, Tooltip, makeStyles, tokens } from '@fluentui/react-components';
import { Dismiss16Regular, Folder20Regular, FolderAdd20Regular, FolderOpen20Regular } from '@fluentui/react-icons';
import type { OpenProject, Result, Settings } from '../../../shared/api';
import logoUrl from '../assets/logo.png';
import { type MessageKey, useI18n } from '../i18n';
import { folderName } from './common';

const useStyles = makeStyles({
  welcome: { width: 'min(760px, 100%)', display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXL, textAlign: 'left', color: tokens.colorNeutralForeground1 },
  hero: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalL },
  logo: { borderRadius: tokens.borderRadiusXLarge, boxShadow: tokens.shadow16, flexShrink: 0 },
  heroText: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
  tagline: { color: tokens.colorNeutralForeground2 },
  actions: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalM, alignItems: 'center' },
  note: { color: tokens.colorNeutralForeground3, maxWidth: '560px' },
  columns: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: tokens.spacingHorizontalXXL },
  column: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  steps: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM },
  step: { display: 'grid', gridTemplateColumns: '28px 1fr', columnGap: tokens.spacingHorizontalM, alignItems: 'start' },
  stepNo: {
    width: '24px',
    height: '24px',
    borderRadius: tokens.borderRadiusCircular,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: tokens.colorNeutralForegroundOnBrand,
    backgroundColor: tokens.colorBrandBackground,
  },
  stepText: { display: 'flex', flexDirection: 'column', gap: '2px' },
  muted: { color: tokens.colorNeutralForeground3 },
  recentList: { display: 'flex', flexDirection: 'column', gap: '2px' },
  recentItem: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, minWidth: 0 },
  recentButton: { justifyContent: 'flex-start', flexGrow: 1, minWidth: 0, height: 'auto', paddingTop: tokens.spacingVerticalXS, paddingBottom: tokens.spacingVerticalXS },
  recentText: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, textAlign: 'left' },
  recentName: { fontWeight: tokens.fontWeightSemibold, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  recentPath: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200, fontWeight: tokens.fontWeightRegular, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
});

const STEPS: Array<[MessageKey, MessageKey]> = [
  ['welcome.step1', 'welcome.step1Body'],
  ['welcome.step2', 'welcome.step2Body'],
  ['welcome.step3', 'welcome.step3Body'],
];

export function Welcome({
  settings,
  onResult,
  onSettings,
}: {
  settings: Settings;
  onResult: (p: Promise<Result<OpenProject> | null>) => Promise<void>;
  onSettings: (s: Settings) => void;
}) {
  const styles = useStyles();
  const { t } = useI18n();
  const api = window.aulve;
  return (
    <div className={styles.welcome} data-testid="welcome">
      <div className={styles.hero}>
        <img src={logoUrl} alt="" width={64} height={64} className={styles.logo} />
        <div className={styles.heroText}>
          <Title2>{t('welcome.title')}</Title2>
          <Body1 className={styles.tagline}>{t('app.tagline')}</Body1>
        </div>
      </div>
      <div className={styles.actions}>
        <Button appearance="primary" size="large" icon={<FolderAdd20Regular />} onClick={() => void onResult(api.project.createInteractive())}>
          {t('cmd.newProject')}
        </Button>
        <Button size="large" icon={<FolderOpen20Regular />} onClick={() => void onResult(api.project.openInteractive())}>
          {t('cmd.openProject')}
        </Button>
      </div>
      <Caption1 className={styles.note}>{t('welcome.body')}</Caption1>
      <div className={styles.columns}>
        <section className={styles.column}>
          <Subtitle2>{t('welcome.start')}</Subtitle2>
          <ol className={styles.steps}>
            {STEPS.map(([title, body], k) => (
              <li key={title} className={styles.step}>
                <span className={styles.stepNo}>{k + 1}</span>
                <span className={styles.stepText}>
                  <Body1>{t(title)}</Body1>
                  <Caption1 className={styles.muted}>{t(body)}</Caption1>
                </span>
              </li>
            ))}
          </ol>
        </section>
        <section className={styles.column}>
          <Subtitle2>{t('welcome.recent')}</Subtitle2>
          <div className={styles.recentList}>
            {settings.recentProjects.length === 0 && <Caption1 className={styles.muted}>{t('welcome.noRecent')}</Caption1>}
            {settings.recentProjects.map((dir) => (
              <div key={dir} className={styles.recentItem}>
                <Button appearance="subtle" icon={<Folder20Regular />} className={styles.recentButton} title={dir} onClick={() => void onResult(api.project.open(dir))}>
                  <span className={styles.recentText}>
                    <span className={styles.recentName}>{folderName(dir)}</span>
                    <span className={styles.recentPath}>{dir}</span>
                  </span>
                </Button>
                <Tooltip content={t('welcome.forget')} relationship="label">
                  <Button appearance="subtle" icon={<Dismiss16Regular />} onClick={() => void api.project.forgetRecent(dir).then(onSettings)} />
                </Tooltip>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
