import { Caption1 } from '@fluentui/react-components';
import type { ReactNode } from 'react';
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

/** Last part of a folder path. */
export function folderName(dir: string): string {
  return dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir;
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
