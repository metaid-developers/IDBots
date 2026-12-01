import { useState } from 'react';
import { t } from './loginI18n';
import { getMe, type GetMeResult, type NodeSummary } from './loginApi';
import { buildNodeAppUrl, writeLastSelectedNodeId } from './sessionRecovery';
import { useLoginStyles } from './loginStyleHooks';

function platformBadge(platform?: NodeSummary['platform']): string {
  switch (platform) {
    case 'darwin':
      return 'macOS';
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    default:
      return '';
  }
}

export default function NodePickerScreen(props: {
  initialMe: GetMeResult;
  returnTo?: string | null;
  onSelectCloudPreparing: () => void;
  onActivateCloud: () => void;
  onSignOut: () => void;
}): JSX.Element {
  const styles = useLoginStyles();
  const [me, setMe] = useState<GetMeResult>(props.initialMe);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const nodes: NodeSummary[] = Array.isArray(me.nodes) ? me.nodes : [];
  const hasCloud = nodes.some((n) => n.kind === 'cloud') || me.tenant !== null;

  const onRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setError('');
    try {
      const fresh = await getMe();
      setMe(fresh);
    } catch {
      setError(t('mobile.login.genericError'));
    } finally {
      setRefreshing(false);
    }
  };

  const onChooseNode = (node: NodeSummary) => {
    writeLastSelectedNodeId(node.id);
    if (
      node.kind === 'cloud'
      && me.tenant
      && me.tenant.status !== 'ready'
      && me.tenant.status !== 'degraded'
    ) {
      props.onSelectCloudPreparing();
      return;
    }
    window.location.replace(buildNodeAppUrl(node.id, props.returnTo));
  };

  return (
    <div style={styles.page}>
      <div style={styles.loginCard} data-testid="node-picker-card">
        <div style={styles.brandHead}>
          <img src="/icon-192.png" alt="IDBots" style={styles.brandLogo} />
          <div>
            <h1 style={styles.brandTitle}>{t('mobile.login.pickerTitle')}</h1>
            <p style={styles.brandSubtitle}>{t('mobile.login.pickerSubtitle')}</p>
          </div>
        </div>

        {nodes.length === 0 ? (
          <div style={styles.softAlert} data-testid="node-picker-empty">
            {t('mobile.login.pickerEmpty')}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="node-picker-list">
            {nodes.map((node) => {
              const platform = platformBadge(node.platform);
              const kindLabel = node.kind === 'cloud'
                ? t('mobile.login.pickerCloudLabel')
                : [t('mobile.login.pickerDesktopLabel'), platform].filter(Boolean).join(' · ');
              const displayName = node.kind === 'cloud' ? t('mobile.login.pickerCloudLabel') : node.name;
              return (
                <button
                  key={node.id}
                  type="button"
                  data-testid={`node-picker-item-${node.id}`}
                  onClick={() => onChooseNode(node)}
                  style={{
                    boxSizing: 'border-box',
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '13px 14px',
                    borderRadius: 14,
                    border: `1px solid ${styles.inputRow.borderColor ?? 'rgba(128,128,135,0.28)'}`,
                    backgroundColor: 'transparent',
                    color: 'inherit',
                    textAlign: 'left',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 15, fontWeight: 620, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {displayName}
                    </div>
                    <div style={{ fontSize: 12, opacity: 0.72, marginTop: 2 }}>
                      {kindLabel}
                    </div>
                  </div>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 12,
                      fontWeight: 600,
                      flexShrink: 0,
                      color: node.online ? '#16A34A' : '#8A8A8E',
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        backgroundColor: node.online ? '#22C55E' : '#A1A1AA',
                      }}
                    />
                    {t(node.online ? 'mobile.login.pickerOnline' : 'mobile.login.pickerOffline')}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {error ? <p style={styles.error} role="alert">{error}</p> : null}

        <button
          type="button"
          data-testid="node-picker-refresh"
          onClick={() => {
            void onRefresh();
          }}
          disabled={refreshing}
          style={{ ...styles.button, ...(refreshing ? styles.buttonDisabled : null) }}
        >
          {t(refreshing ? 'mobile.login.pickerRefreshing' : 'mobile.login.pickerRefresh')}
        </button>

        {!hasCloud ? (
          <button
            type="button"
            data-testid="node-picker-activate-cloud"
            onClick={props.onActivateCloud}
            style={{ ...styles.textButton, cursor: 'pointer', textDecoration: 'underline' }}
          >
            {t('mobile.login.pickerActivateCloud')}
          </button>
        ) : null}

        <button
          type="button"
          data-testid="node-picker-signout"
          onClick={props.onSignOut}
          style={{ ...styles.textButton, cursor: 'pointer' }}
        >
          {t('mobile.login.signOut')}
        </button>
      </div>
    </div>
  );
}
