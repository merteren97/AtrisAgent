import { useState } from 'react';
import { Check, Copy, Download, RefreshCw, Smartphone, Sparkles, X } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  ALTSTORE_SOURCE_URL,
  APP_VERSION,
  detectMobilePlatform,
  FALLBACK_ANDROID_APK_URL,
  FALLBACK_IOS_IPA_URL,
  formatByteSize,
  type MobileUpdateInfo,
} from '../mobile-updater';

export interface MobileUpdateBannerProps {
  info: MobileUpdateInfo;
  onDismiss: () => void;
  onOpenUpdates: () => void;
}

export function MobileUpdateBanner({
  info,
  onDismiss,
  onOpenUpdates,
}: MobileUpdateBannerProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const platform = detectMobilePlatform();

  if (!info.updateAvailable || !info.latestVersion) return null;

  const copySource = async () => {
    try {
      await navigator.clipboard.writeText(info.altstoreSourceUrl || ALTSTORE_SOURCE_URL);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      onOpenUpdates();
    }
  };

  return (
    <div className="update-banner" role="region" aria-label={t('updates.title')}>
      <div className="update-banner-top">
        <span className="update-banner-icon" aria-hidden="true">
          <Sparkles size={16} />
        </span>
        <div className="update-banner-copy">
          <strong>
            {t('updates.available')} · v{info.latestVersion}
          </strong>
          <span>
            v{info.currentVersion} → v{info.latestVersion}
          </span>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label={t('settings.closePanel')}
          onClick={onDismiss}
        >
          <X size={16} />
        </button>
      </div>
      <div className="update-banner-actions">
        {platform === 'ios' ? (
          <>
            <a
              className="update-action-primary"
              href={info.ipaUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Download size={15} aria-hidden="true" />
              <span>{t('updates.downloadIpa')}</span>
            </a>
            <button type="button" className="update-action-secondary" onClick={() => void copySource()}>
              {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              <span>{copied ? t('manual.copied') : t('updates.copySource')}</span>
            </button>
          </>
        ) : (
          <>
            <a
              className="update-action-primary"
              href={info.apkUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Download size={15} aria-hidden="true" />
              <span>{t('updates.downloadApk')}</span>
            </a>
            <button type="button" className="update-action-secondary" onClick={onOpenUpdates}>
              <span>{t('updates.iosAndSource')}</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export interface MobileUpdatesCardProps {
  info: MobileUpdateInfo | null;
  checking: boolean;
  error: string;
  onCheckNow: () => void;
}

export function MobileUpdatesCard({
  info,
  checking,
  error,
  onCheckNow,
}: MobileUpdatesCardProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const platform = detectMobilePlatform();

  const apkUrl = info?.apkUrl || FALLBACK_ANDROID_APK_URL;
  const ipaUrl = info?.ipaUrl || FALLBACK_IOS_IPA_URL;
  const sourceUrl = info?.altstoreSourceUrl || ALTSTORE_SOURCE_URL;
  const apkSizeLabel = formatByteSize(info?.apkSize);
  const ipaSizeLabel = formatByteSize(info?.ipaSize);

  const handleCopySource = async () => {
    try {
      await navigator.clipboard.writeText(sourceUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be restricted in non-secure test contexts; input stays selectable.
    }
  };

  return (
    <section className="update-card" aria-label={t('updates.title')}>
      <div className="update-card-header">
        <div style={{ minWidth: 0 }}>
          <span className="eyebrow" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Smartphone size={12} aria-hidden="true" />
            {t('updates.title')}
          </span>
          <div className="update-version-row">
            <strong>v{APP_VERSION}</strong>
            {info?.updateAvailable && info.latestVersion ? (
              <span className="update-status-badge update-status-badge--new">
                v{info.latestVersion} {t('updates.newBadge')}
              </span>
            ) : info?.latestVersion ? (
              <span className="update-status-badge update-status-badge--ok">
                {t('updates.upToDate')}
              </span>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          className="update-check-btn"
          disabled={checking}
          onClick={onCheckNow}
        >
          <RefreshCw size={14} className={checking ? 'spin' : undefined} aria-hidden="true" />
          <span>{checking ? t('updates.checking') : t('updates.checkNow')}</span>
        </button>
      </div>

      {error && (
        <p role="alert" className="sheet-error" style={{ margin: 0 }}>
          {error}
        </p>
      )}

      <div className="update-download-grid">
        <a
          className={platform === 'android' ? 'update-action-primary' : 'update-action-secondary'}
          href={apkUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Download size={15} aria-hidden="true" />
          <span>
            {t('updates.downloadApk')}
            {apkSizeLabel ? ` · ${apkSizeLabel}` : ''}
          </span>
        </a>
        <a
          className={platform === 'ios' ? 'update-action-primary' : 'update-action-secondary'}
          href={ipaUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Download size={15} aria-hidden="true" />
          <span>
            {t('updates.downloadIpa')}
            {ipaSizeLabel ? ` · ${ipaSizeLabel}` : ''}
          </span>
        </a>
      </div>

      <div className="update-source-block">
        <div className="update-source-head">
          <strong>{t('updates.altstoreTitle')}</strong>
          <span>LiveContainer · AltStore · SideStore</span>
        </div>
        <div className="update-source-row">
          <code className="update-source-url">{sourceUrl}</code>
          <button
            type="button"
            className="update-copy-btn"
            aria-label={t('updates.copySource')}
            onClick={() => void handleCopySource()}
          >
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            <span>{copied ? t('manual.copied') : t('updates.copy')}</span>
          </button>
        </div>
        <p className="update-source-hint">{t('updates.altstoreHint')}</p>
      </div>
    </section>
  );
}
