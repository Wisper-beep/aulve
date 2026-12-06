import { Body1, Button, Caption1, Subtitle2, Title2, Tooltip, makeStyles, tokens } from '@fluentui/react-components';
import { Dismiss16Regular, Folder20Regular, FolderAdd20Regular, FolderOpen20Regular } from '@fluentui/react-icons';
import type { OpenProject, Result, Settings } from '../../../shared/api';
import logoUrl from '../assets/logo.png';
import { useI18n } from '../i18n';

const useStyles = makeStyles({
  welcome: { maxWidth: '640px', display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalL, textAlign: 'left', color: tokens.colorNeutralForeground1 },
  actions: { display: 'flex', gap: tokens.spacingHorizontalS },
  recentList: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS },
  recentItem: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS },
  recentButton: { justifyContent: 'flex-start', flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
});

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
    <div className={styles.welcome}>
      <img src={logoUrl} alt="" width={64} height={64} />
      <Title2>{t('welcome.title')}</Title2>
      <Body1>{t('app.tagline')}</Body1>
      <Body1>{t('welcome.body')}</Body1>
      <div className={styles.actions}>
        <Button appearance="primary" icon={<FolderAdd20Regular />} onClick={() => void onResult(api.project.createInteractive())}>
          {t('cmd.newProject')}
        </Button>
        <Button icon={<FolderOpen20Regular />} onClick={() => void onResult(api.project.openInteractive())}>
          {t('cmd.openProject')}
        </Button>
      </div>
      <Subtitle2>{t('welcome.recent')}</Subtitle2>
      <div className={styles.recentList}>
        {settings.recentProjects.length === 0 && <Caption1>{t('welcome.noRecent')}</Caption1>}
        {settings.recentProjects.map((dir) => (
          <div key={dir} className={styles.recentItem}>
            <Button appearance="subtle" icon={<Folder20Regular />} className={styles.recentButton} title={dir} onClick={() => void onResult(api.project.open(dir))}>
              {dir}
            </Button>
            <Tooltip content={t('welcome.forget')} relationship="label">
              <Button appearance="subtle" icon={<Dismiss16Regular />} onClick={() => void api.project.forgetRecent(dir).then(onSettings)} />
            </Tooltip>
          </div>
        ))}
      </div>
    </div>
  );
}
