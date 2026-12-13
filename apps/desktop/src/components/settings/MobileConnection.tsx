import { useState } from 'react';
import { RefreshCw, Smartphone } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { useAuthSession } from '@/lib/auth-session';
import { approveMobile, reconnectMobileHost, revokeMobile, startMobileHost, stopMobileHost, useMobileHost, type MobileHostStatus } from '@/lib/mobile-host';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/stores/language-store';

const STATUS_META: Record<MobileHostStatus, { label: string; dotClass: string; badgeClass: string; summary: string }> = {
  online: {
    label: 'Online',
    dotClass: 'bg-emerald-500',
    badgeClass: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
    summary: 'Relay connected. Pairing codes expire after 10 minutes; approved phones stay connected until you revoke them or turn off access.',
  },
  connecting: {
    label: 'Connecting',
    dotClass: 'bg-amber-500 animate-pulse',
    badgeClass: 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400',
    summary: 'Connecting to relay…',
  },
  reconnecting: {
    label: 'Reconnecting',
    dotClass: 'bg-amber-500 animate-pulse',
    badgeClass: 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400',
    summary: 'Relay connection lost. Reconnecting automatically…',
  },
  error: {
    label: 'Error',
    dotClass: 'bg-destructive',
    badgeClass: 'border-destructive/30 bg-destructive/10 text-destructive',
    summary: 'Remote access encountered an error.',
  },
  disabled: {
    label: 'Off',
    dotClass: 'bg-muted-foreground/50',
    badgeClass: 'border-border bg-muted/40 text-muted-foreground',
    summary: 'Remote access is off.',
  },
};

export function MobileConnection() {
  const { t } = useI18n();
  const { session } = useAuthSession();
  const state = useMobileHost();
  const [copyError, setCopyError] = useState('');
  const statusMeta = STATUS_META[state.status];

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Smartphone className="h-4 w-4" /> {t('Mobile access')}
          </CardTitle>
          <span
            role="status"
            aria-label={t('Mobile access status: {status}', { status: t(statusMeta.label) })}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${statusMeta.badgeClass}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dotClass}`} aria-hidden="true" />
            {t(statusMeta.label)}
          </span>
        </div>
        <CardDescription>
          {t('Connect your phone over the internet. Sign in to the same AtrisHub account on both devices. Keep this desktop app open.')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p role="status" className="text-sm text-muted-foreground">
          {t(statusMeta.summary)}
        </p>
        {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
        <div className="flex flex-wrap gap-2">
          {state.status === 'disabled' && (
            <Button
              disabled={!session.token}
              onClick={() => { if (session.token) void startMobileHost(session.token, undefined, { openPairingWindow: true }); }}
            >
              {t('Enable mobile access')}
            </Button>
          )}
          {state.status === 'online' && !state.code && (
            <Button
              disabled={!session.token}
              onClick={() => { if (session.token) void startMobileHost(session.token, undefined, { openPairingWindow: true }); }}
            >
              {t('Pair new phone')}
            </Button>
          )}
          {(state.status === 'online' || state.status === 'connecting') && (
            <Button
              variant={state.status === 'online' && !state.code ? 'outline' : 'default'}
              disabled={state.status === 'connecting' || !session.token}
              onClick={() => { if (session.token) void startMobileHost(session.token, undefined, { resetPairing: state.status === 'online', openPairingWindow: true }); }}
            >
              {state.status === 'online' ? t('New code (disconnect phones)') : t('Connecting…')}
            </Button>
          )}
          {(state.status === 'reconnecting' || state.status === 'error') && (
            <Button
              disabled={!session.token}
              onClick={() => { void reconnectMobileHost(); }}
            >
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {t('Reconnect now')}
            </Button>
          )}
          {state.status !== 'disabled' && (
            <Button variant="outline" onClick={stopMobileHost}>
              {t('Turn off')}
            </Button>
          )}
        </div>
        {state.code && (
          <div className="space-y-3">
            <p className="text-sm">{t('On your phone, open Connect and scan this private QR code.')}</p>
            <div className="inline-block rounded-lg bg-white p-3">
              <QRCodeSVG value={state.code} size={240} level="M" title={t('Private mobile pairing QR code')} />
            </div>
            <details>
              <summary className="cursor-pointer text-sm text-muted-foreground">{t('Use a pairing code instead')}</summary>
              <div className="mt-2 space-y-2">
                <label className="text-xs font-medium" htmlFor="pairing-code">{t('Paste this private code into Mobile → Connect')}</label>
                <textarea
                  id="pairing-code"
                  readOnly
                  value={state.code}
                  className="h-24 w-full break-all rounded-md border border-input bg-muted/30 p-3 font-mono text-xs"
                />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => { void navigator.clipboard.writeText(state.code).catch(() => setCopyError(t('Select and copy the code manually.'))); }}
                >
                  {t('Copy pairing code')}
                </Button>
                {copyError && <p className="text-xs">{copyError}</p>}
              </div>
            </details>
          </div>
        )}
        {state.devices.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground">{t('Paired phones')}</p>
            {state.devices.map(device => (
              <div key={device.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3">
                <div>
                  <p className="text-sm font-medium">
                    {device.username} · {t('Phone')}
                    {device.approved && (
                      <span className="ml-2 text-xs font-normal text-muted-foreground">
                        {device.online === false ? t('Paired (offline)') : t('Connected')}
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {device.approved ? t('Can read agent conversations and send messages') : t('Approve only the phone you just paired')}
                  </p>
                </div>
                <div className="flex gap-2">
                  {!device.approved && (
                    <Button size="sm" onClick={() => approveMobile(device.id)}>{t('Approve phone')}</Button>
                  )}
                  <Button size="sm" variant="outline" onClick={() => revokeMobile(device.id)}>
                    {device.approved ? t('Revoke') : t('Disconnect')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
