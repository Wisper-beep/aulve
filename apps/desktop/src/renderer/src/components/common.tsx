import { Caption1, Tooltip } from '@fluentui/react-components';
import type { ReactElement, ReactNode } from 'react';
import { useI18n } from '../i18n';
import { useShellStyles } from '../styles';

export function Field({ label, children }: { label: string; children: ReactNode }) {
  const styles = useShellStyles();
  return (
    <>
      <Caption1 className={styles.fieldLabel}>{label}</Caption1>
      <Caption1 className={styles.fieldValue}>{children}</Caption1>
    </>
  );
}

export function ComingSoon({ milestone, children }: { milestone: string; children: ReactElement }) {
  const { t } = useI18n();
  return (
    <Tooltip content={t('cmd.comingIn', { milestone })} relationship="description">
      {children}
    </Tooltip>
  );
}

/** [num, den] seconds -> "12.345 s". */
export function formatDuration(value: [number, number] | null | undefined): string {
  if (!value) return '—';
  return `${(value[0] / value[1]).toFixed(3)} s`;
}

/** [num, den] fps -> "29.97 (30000/1001)" or "30". */
export function formatFps(value: [number, number] | null | undefined): string {
  if (!value) return '—';
  const [n, d] = value;
  if (d === 1) return String(n);
  return `${(n / d).toFixed(3).replace(/0+$/, '').replace(/\.$/, '')} (${n}/${d})`;
}
