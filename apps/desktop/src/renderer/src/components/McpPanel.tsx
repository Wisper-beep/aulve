/**
 * The MCP item in the status bar and its dialog: on/off, port, the endpoint,
 * setup for Claude Code and other clients, the last client and a new token.
 * The token itself never reaches the window; setup text is copied by the main
 * process and shown here masked.
 */
import {
  Button,
  Caption1,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  Spinner,
  Switch,
  Text,
  makeStyles,
  tokens,
} from '@fluentui/react-components';
import { ArrowSync16Regular, Copy16Regular, ErrorCircle16Filled, PlugConnected16Regular, PlugDisconnected16Regular } from '@fluentui/react-icons';
import { useEffect, useState } from 'react';
import type { McpSetupKind, McpState } from '../../../shared/api';
import { type MessageKey, useI18n } from '../i18n';
import { useShellStyles } from '../styles';

const useStyles = makeStyles({
  statusButton: {
    display: 'flex',
    alignItems: 'center',
    gap: tokens.spacingHorizontalXS,
    border: 'none',
    background: 'none',
    color: 'inherit',
    font: 'inherit',
    padding: `0 ${tokens.spacingHorizontalXS}`,
    borderRadius: tokens.borderRadiusSmall,
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover },
  },
  on: { color: tokens.colorPaletteGreenForeground1 },
  content: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM },
  row: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, flexWrap: 'wrap' },
  code: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: tokens.fontSizeBase200,
    backgroundColor: tokens.colorNeutralBackground3,
    borderRadius: tokens.borderRadiusMedium,
    padding: tokens.spacingHorizontalS,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    margin: 0,
  },
  muted: { color: tokens.colorNeutralForeground3 },
  error: { color: tokens.colorPaletteRedForeground1, display: 'flex', gap: tokens.spacingHorizontalXS },
  port: { width: '110px' },
});

const api = window.aulve;

function useMcpState(): McpState | null {
  const [state, setState] = useState<McpState | null>(null);
  useEffect(() => {
    void api.mcp.state().then(setState);
    return api.mcp.onState(setState);
  }, []);
  return state;
}

function agoText(t: ReturnType<typeof useI18n>['t'], iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return t('mcp.ago.seconds');
  if (s < 3600) return t('mcp.ago.minutes', { n: String(Math.round(s / 60)) });
  return t('mcp.ago.hours', { n: String(Math.round(s / 3600)) });
}

export function McpStatus() {
  const styles = useStyles();
  const shell = useShellStyles();
  const { t } = useI18n();
  const state = useMcpState();
  const [open, setOpen] = useState(false);
  const phase = state?.phase ?? 'off';
  const label =
    phase === 'listening' && state?.port
      ? t('mcp.status.listening', { address: `127.0.0.1:${state.port}` })
      : t(`mcp.status.${phase}` as MessageKey);
  return (
    <>
      <button type="button" className={styles.statusButton} onClick={() => setOpen(true)} data-testid="mcp-status" data-phase={phase} data-client={state?.client?.name ?? ''} title={t('mcp.title')}>
        {phase === 'starting' && <Spinner size="extra-tiny" />}
        {phase === 'listening' && <PlugConnected16Regular className={styles.on} />}
        {phase === 'off' && <PlugDisconnected16Regular />}
        {phase === 'error' && <ErrorCircle16Filled className={shell.bad} />}
        {label}
        {state?.client && ` · ${state.client.name}`}
      </button>
      {open && state && <McpDialog state={state} onClose={() => setOpen(false)} />}
    </>
  );
}

function McpDialog({ state, onClose }: { state: McpState; onClose: () => void }) {
  const styles = useStyles();
  const { t } = useI18n();
  const [masked, setMasked] = useState<Partial<Record<McpSetupKind, string>>>({});
  const [copied, setCopied] = useState<McpSetupKind | null>(null);
  const [port, setPort] = useState('');
  const [busy, setBusy] = useState(false);
  const listening = state.phase === 'listening';

  useEffect(() => {
    void api.settings.get().then((s) => setPort(String(s.mcp.port)));
  }, []);

  const copy = async (kind: McpSetupKind) => {
    const r = await api.mcp.copySetup(kind);
    if (r.ok) {
      setMasked((m) => ({ ...m, [kind]: r.value.masked }));
      setCopied(kind);
    }
  };
  // A stop or a restart on another port makes setup text shown earlier stale.
  useEffect(() => {
    setMasked({});
    setCopied(null);
  }, [listening, state.url]);

  const portNumber = Number(port);
  const portValid = /^\d+$/.test(port) && portNumber >= 1024 && portNumber <= 65535;

  return (
    <Dialog open modalType="modal" onOpenChange={(_e, d) => !d.open && onClose()}>
      <DialogSurface data-testid="mcp-dialog" style={{ maxWidth: '680px' }}>
        <DialogBody>
          <DialogTitle>{t('mcp.title')}</DialogTitle>
          <DialogContent className={styles.content}>
            <Text>{t('mcp.intro')}</Text>
            <Switch
              checked={state.enabled}
              disabled={busy}
              label={t('mcp.enabled')}
              onChange={(_e, d) => {
                setBusy(true);
                void api.mcp.setEnabled(d.checked).finally(() => setBusy(false));
              }}
              data-testid="mcp-enabled"
            />
            {state.error && (
              <Caption1 className={styles.error} data-testid="mcp-error">
                <ErrorCircle16Filled />
                {state.error.message}
                {state.error.hint ? ` ${state.error.hint}` : ''}
              </Caption1>
            )}
            <div className={styles.row}>
              <Field label={t('mcp.port')} validationState={portValid ? 'none' : 'error'}>
                <Input className={styles.port} value={port} onChange={(_e, d) => setPort(d.value.trim())} input={{ 'data-testid': 'mcp-port' } as Record<string, string>} />
              </Field>
              <Button
                size="small"
                style={{ alignSelf: 'end', marginBottom: '4px' }}
                disabled={!portValid || busy}
                onClick={() => {
                  setBusy(true);
                  void api.settings.update({ mcp: { port: portNumber } }).finally(() => setBusy(false));
                }}
              >
                {t('mcp.applyPort')}
              </Button>
              {listening && (
                <Caption1 className={styles.muted} style={{ alignSelf: 'end', marginBottom: '8px' }} data-testid="mcp-url">
                  {state.url}
                </Caption1>
              )}
            </div>

            {listening && (
              <>
                <Field label={t('mcp.claudeCode')}>
                  {masked['claude-code'] && <pre className={styles.code}>{masked['claude-code']}</pre>}
                  <div className={styles.row}>
                    <Button icon={<Copy16Regular />} appearance="primary" onClick={() => void copy('claude-code')} data-testid="mcp-copy-claude">
                      {t('mcp.copyClaude')}
                    </Button>
                    <Button icon={<Copy16Regular />} onClick={() => void copy('json')} data-testid="mcp-copy-json">
                      {t('mcp.copyJson')}
                    </Button>
                  </div>
                  {masked.json && copied === 'json' && <pre className={styles.code}>{masked.json}</pre>}
                  {copied && <Caption1 className={styles.muted}>{t('mcp.copied')}</Caption1>}
                </Field>
                <Caption1 className={styles.muted} data-testid="mcp-client">
                  {state.client
                    ? t('mcp.lastClient', { name: `${state.client.name}${state.client.version ? ` ${state.client.version}` : ''}`, ago: agoText(t, state.client.lastCallAt), calls: String(state.calls) })
                    : t('mcp.noClient')}
                </Caption1>
                <div className={styles.row}>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<ArrowSync16Regular />}
                    onClick={() => {
                      setMasked({});
                      setCopied(null);
                      void api.mcp.regenerateToken();
                    }}
                    data-testid="mcp-regenerate"
                  >
                    {t('mcp.regenerate')}
                  </Button>
                  <Caption1 className={styles.muted}>{t('mcp.regenerateHint')}</Caption1>
                </div>
              </>
            )}
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>
              {t('mcp.close')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
