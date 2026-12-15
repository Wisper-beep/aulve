/**
 * Confirm a deletion (docs/01-DESIGN.md section 18): what goes with it, what stays, and whether a
 * media's file goes to the recycle bin too. The plan comes from the main process (deletion.ts).
 */
import { useState } from 'react';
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
  MessageBar,
  MessageBarBody,
  makeStyles,
  tokens,
} from '@fluentui/react-components';
import { Delete20Regular } from '@fluentui/react-icons';
import type { DeletePlan } from '../../../shared/api.js';
import { useI18n } from '../i18n.js';

const useStyles = makeStyles({
  content: { display: 'flex', flexDirection: 'column', gap: '10px' },
  list: { margin: 0, paddingLeft: '1.2em', display: 'flex', flexDirection: 'column', gap: '4px' },
  path: { color: tokens.colorNeutralForeground3, wordBreak: 'break-all' },
  note: { color: tokens.colorNeutralForeground3 },
  danger: {
    backgroundColor: tokens.colorPaletteRedBackground3,
    color: tokens.colorNeutralForegroundOnBrand,
    ':hover': { backgroundColor: tokens.colorPaletteRedForeground1, color: tokens.colorNeutralForegroundOnBrand },
    ':hover:active': { backgroundColor: tokens.colorPaletteRedForeground1, color: tokens.colorNeutralForegroundOnBrand },
  },
});

export function DeleteDialog({ plan, busy, onConfirm, onCancel }: { plan: DeletePlan; busy: boolean; onConfirm: (deleteFile: boolean) => void; onCancel: () => void }) {
  const styles = useStyles();
  const { t } = useI18n();
  const [deleteFile, setDeleteFile] = useState(plan.file?.byDefault ?? false);
  const target = plan.target;
  const list = (ids: readonly string[]) => ids.join(t('list.sep'));
  const lines: Array<{ key: string; text: string }> = [];
  let title: string;
  switch (target.kind) {
    case 'media':
      title = t('del.title.media', { name: plan.name });
      if (plan.annotations) lines.push({ key: 'annotations', text: t('del.media.annotations', { n: String(plan.annotations) }) });
      lines.push({ key: 'analyses', text: t('del.media.analyses') });
      if (plan.links) lines.push({ key: 'links', text: t('del.media.links', { n: String(plan.links) }) });
      if (plan.briefs?.length) lines.push({ key: 'briefs', text: t('del.media.briefs', { list: list(plan.briefs) }) });
      if (plan.pieces?.length) lines.push({ key: 'pieces', text: t('del.media.pieces', { list: list(plan.pieces) }) });
      if (plan.file && !plan.file.inside) lines.push({ key: 'outside', text: t('del.media.outside') });
      break;
    case 'brief':
      title = t('del.title.brief', { id: target.id, name: plan.name });
      if (plan.interpretation) lines.push({ key: 'interpretation', text: t('del.brief.interpretation') });
      break;
    case 'piece':
      title = t('del.title.piece', { name: plan.name });
      if (plan.renders) lines.push({ key: 'renders', text: t('del.piece.renders', { n: String(plan.renders) }) });
      break;
    case 'render':
      title = t('del.title.render', { name: plan.name });
      lines.push({ key: 'record', text: t('del.render.record') });
      if (plan.media) lines.push({ key: 'media', text: t('del.render.media', { media: plan.media, n: String(plan.annotations ?? 0) }) });
      break;
    default:
      title = t(plan.files !== undefined ? 'del.title.folder' : 'del.title.file', { name: plan.name });
      if (plan.files) lines.push({ key: 'files', text: t('del.folder.files', { n: String(plan.files) }) });
  }
  const sent = target.kind === 'brief' && plan.status && plan.status !== 'draft';
  return (
    <Dialog open onOpenChange={(_e, d) => !d.open && !busy && onCancel()} modalType="modal">
      <DialogSurface data-testid="delete-dialog" data-kind={target.kind} style={{ maxWidth: '520px' }}>
        <DialogBody>
          <DialogTitle>{title}</DialogTitle>
          <DialogContent className={styles.content}>
            {sent && (
              <MessageBar intent="warning" data-testid="delete-sent">
                <MessageBarBody>{t('del.brief.sent')}</MessageBarBody>
              </MessageBar>
            )}
            {lines.length > 0 && (
              <ul className={styles.list} data-testid="delete-effects">
                {lines.map((l) => (
                  <li key={l.key} data-effect={l.key}>
                    {l.text}
                  </li>
                ))}
              </ul>
            )}
            {plan.file?.inside && (
              <div>
                <Checkbox checked={deleteFile} onChange={(_e, d) => setDeleteFile(d.checked === true)} label={t('del.media.file')} disabled={busy} data-testid="delete-file" />
                <Caption1 className={styles.path} style={{ display: 'block', paddingLeft: '30px' }}>
                  {plan.file.path}
                </Caption1>
              </div>
            )}
            <Caption1 className={styles.note}>{t('del.note')}</Caption1>
          </DialogContent>
          <DialogActions>
            <Button onClick={onCancel} disabled={busy} data-testid="delete-cancel">
              {t('del.cancel')}
            </Button>
            <Button className={styles.danger} icon={<Delete20Regular />} onClick={() => onConfirm(deleteFile)} disabled={busy} autoFocus data-testid="delete-confirm">
              {target.kind === 'media' ? t('del.remove') : t('del.delete')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
