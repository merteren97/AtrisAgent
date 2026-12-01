import {
  closeClient,
  hasSavedPairing,
  initPairing,
  isPaired,
  isSocketOpen,
  probeSession,
  reconnectSavedPairing,
  type Session,
} from './api';
import {
  hasPendingAuthRetry,
  hubToken,
  retryHubSession,
  type HubAccount,
} from './hub-auth';

export type ConnectionState =
  | 'connected'
  | 'reconnecting'
  | 'desktop_offline'
  | 'pending_approval'
  | 'auth_retrying'
  | 'unpaired';

export interface ConnectionSnapshot {
  state: ConnectionState;
  session: Session;
  error: string;
  retryAttempt: number;
}

const BACKOFF_SCHEDULE_MS = [1000, 2000, 4000, 8000, 15000] as const;
const FAST_PROBE_TIMEOUT_MS = 5000;

export class ConnectionManager {
  private snapshot: ConnectionSnapshot = {
    state: 'unpaired',
    session: { connected: false },
    error: '',
    retryAttempt: 0,
  };

  private listeners = new Set<(snapshot: ConnectionSnapshot) => void>();
  private backoffTimer: number | undefined;
  private inFlight: Promise<Session> | null = null;
  private started = false;
  private onAccountRestored?: (account: HubAccount) => void;

  private readonly handleVisibilityChange = () => {
    if (!document.hidden) {
      this.handleResume();
    }
  };

  private readonly handleOnline = () => {
    this.handleResume();
  };

  private readonly handleDesktopDisconnected = () => {
    this.clearBackoffTimer();
    if (hasSavedPairing() && (hubToken() || hasPendingAuthRetry())) {
      this.update({
        state: 'reconnecting',
        session: { connected: false },
        error: 'Desktop disconnected. Reconnecting…',
      });
      this.scheduleBackoff();
    } else {
      this.update({
        state: 'unpaired',
        session: { connected: false },
        error: '',
        retryAttempt: 0,
      });
    }
  };

  start(options?: { onAccountRestored?: (account: HubAccount) => void }): () => void {
    if (options?.onAccountRestored) {
      this.onAccountRestored = options.onAccountRestored;
    }
    if (!this.started && typeof window !== 'undefined') {
      this.started = true;
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
      window.addEventListener('online', this.handleOnline);
      window.addEventListener('desktop-disconnected', this.handleDesktopDisconnected);
    }
    return () => this.stop();
  }

  stop(): void {
    this.clearBackoffTimer();
    if (this.started && typeof window !== 'undefined') {
      this.started = false;
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
      window.removeEventListener('online', this.handleOnline);
      window.removeEventListener('desktop-disconnected', this.handleDesktopDisconnected);
    }
  }

  getSnapshot(): ConnectionSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snapshot: ConnectionSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  reset(): void {
    this.clearBackoffTimer();
    this.update({
      state: 'unpaired',
      session: { connected: false },
      error: '',
      retryAttempt: 0,
    });
  }

  async reconnectNow(): Promise<Session> {
    this.clearBackoffTimer();
    this.update({ retryAttempt: 0 });
    return this.checkAndReconnect();
  }

  private handleResume(): void {
    this.clearBackoffTimer();
    this.update({ retryAttempt: 0 });
    void this.checkAndReconnect();
  }

  async checkAndReconnect(): Promise<Session> {
    if (this.inFlight) {
      return this.inFlight;
    }
    this.inFlight = this.runCheckAndReconnect().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runCheckAndReconnect(): Promise<Session> {
    await initPairing();

    if (hasPendingAuthRetry()) {
      this.update({ state: 'auth_retrying', error: '' });
      const restored = await retryHubSession();
      if (restored) {
        this.onAccountRestored?.(restored);
      }
      if (!hubToken()) {
        if (hasPendingAuthRetry()) {
          this.update({
            state: 'auth_retrying',
            session: { connected: false },
            error: 'Could not reach AtrisHub. Retrying…',
          });
          this.scheduleBackoff();
        } else {
          this.update({
            state: 'unpaired',
            session: { connected: false },
            error: 'Saved session expired. Sign in again.',
            retryAttempt: 0,
          });
        }
        return this.snapshot.session;
      }
    }

    if (!hubToken() || !hasSavedPairing()) {
      this.clearBackoffTimer();
      this.update({
        state: 'unpaired',
        session: { connected: false },
        error: '',
        retryAttempt: 0,
      });
      return this.snapshot.session;
    }

    if (isPaired() && isSocketOpen()) {
      try {
        const status = await probeSession(FAST_PROBE_TIMEOUT_MS);
        return this.applySessionStatus(status);
      } catch {
        // Half-open or dead socket: immediately close and establish a fresh encrypted connection.
        closeClient();
      }
    } else if (isPaired()) {
      closeClient();
    }

    this.update({
      state: this.snapshot.state === 'pending_approval' ? 'pending_approval' : 'reconnecting',
    });

    try {
      const status = await reconnectSavedPairing();
      return this.applySessionStatus(status);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Desktop is unavailable.';
      this.update({
        state: 'desktop_offline',
        session: { connected: false },
        error: message,
      });
      this.scheduleBackoff();
      return this.snapshot.session;
    }
  }

  private applySessionStatus(status: Session): Session {
    if (status.connected) {
      this.clearBackoffTimer();
      this.update({
        state: 'connected',
        session: status,
        error: '',
        retryAttempt: 0,
      });
      return status;
    }
    if (status.pendingApproval) {
      this.clearBackoffTimer();
      this.update({
        state: 'pending_approval',
        session: status,
        error: '',
        retryAttempt: 0,
      });
      return status;
    }
    this.update({
      state: 'desktop_offline',
      session: { connected: false },
      error: 'Desktop could not verify this pairing.',
    });
    this.scheduleBackoff();
    return { connected: false };
  }

  private scheduleBackoff(): void {
    if (this.backoffTimer !== undefined) return;
    if (!hasSavedPairing() || (!hubToken() && !hasPendingAuthRetry())) return;

    const attempt = this.snapshot.retryAttempt;
    const delay = BACKOFF_SCHEDULE_MS[Math.min(attempt, BACKOFF_SCHEDULE_MS.length - 1)];
    this.update({ retryAttempt: attempt + 1 });
    this.backoffTimer = window.setTimeout(() => {
      this.backoffTimer = undefined;
      void this.checkAndReconnect();
    }, delay);
  }

  private clearBackoffTimer(): void {
    if (this.backoffTimer !== undefined) {
      window.clearTimeout(this.backoffTimer);
      this.backoffTimer = undefined;
    }
  }

  private update(patch: Partial<ConnectionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener(this.snapshot);
    }
  }
}

export const connectionManager = new ConnectionManager();
