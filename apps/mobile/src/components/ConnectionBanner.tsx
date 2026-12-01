import { Loader2, RefreshCw, ShieldAlert, WifiOff } from 'lucide-react';
import type { ConnectionState } from '../connection-manager';
import { useI18n } from '../i18n';

export interface ConnectionBannerProps {
  connectionState: ConnectionState;
  error?: string;
  onReconnect: () => void;
}

export function ConnectionBanner({
  connectionState,
  error,
  onReconnect,
}: ConnectionBannerProps) {
  const { t } = useI18n();

  if (connectionState === 'connected' || connectionState === 'unpaired') {
    return null;
  }

  const isRetrying = connectionState === 'reconnecting' || connectionState === 'auth_retrying';
  const isOffline = connectionState === 'desktop_offline';
  const isApproval = connectionState === 'pending_approval';

  const title =
    connectionState === 'auth_retrying'
      ? t('connection.authRetrying')
      : connectionState === 'reconnecting'
        ? t('connection.reconnecting')
        : connectionState === 'pending_approval'
          ? t('connection.pendingApproval')
          : t('connection.desktopOffline');

  const detail =
    error?.trim() ||
    (isApproval
      ? t('connection.pendingApprovalDetail')
      : isOffline
        ? t('connection.desktopOfflineDetail')
        : '');

  const modifierClass = isOffline
    ? 'conn-banner--offline'
    : isApproval
      ? 'conn-banner--approval'
      : 'conn-banner--reconnecting';

  return (
    <div className={`conn-banner ${modifierClass}`} role="status" aria-live="polite">
      <div className="conn-banner-body">
        <span className="conn-banner-icon" aria-hidden="true">
          {isRetrying ? (
            <Loader2 size={16} className="spin" />
          ) : isApproval ? (
            <ShieldAlert size={16} />
          ) : (
            <WifiOff size={16} />
          )}
        </span>
        <div className="conn-banner-text">
          <strong>{title}</strong>
          {detail && <span>{detail}</span>}
        </div>
      </div>
      <button
        type="button"
        className="conn-banner-btn"
        onClick={onReconnect}
        disabled={isRetrying}
      >
        <RefreshCw size={14} className={isRetrying ? 'spin' : undefined} aria-hidden="true" />
        <span>{t('connection.reconnectNow')}</span>
      </button>
    </div>
  );
}
