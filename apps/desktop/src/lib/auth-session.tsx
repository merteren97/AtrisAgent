import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError, apiRequest, isAccountSessionRejection } from '@/lib/api-client';
import {
  clearStoredSession,
  loginWithAtrisAccount,
  logoutAtrisAccount,
  readStoredSession,
  refreshSession,
  signedOutSession,
  type SessionSnapshot,
} from '@/lib/auth-client';
import { hasAgentApplicationAccess } from '@/lib/auth-policy';
import { registerUnauthorizedHandler } from '@/lib/token-provider';

export type AuthShellState = 'checking' | 'signed-out' | 'offline' | 'premium-required' | 'workspace';

interface AuthSessionContextValue {
  session: SessionSnapshot;
  shellState: AuthShellState;
  isCheckingSession: boolean;
  isLoggingIn: boolean;
  isLoggingOut: boolean;
  error: string | null;
  login: (email: string, password: string, remember: boolean) => Promise<void>;
  logout: () => Promise<void>;
  retry: () => Promise<void>;
  clearError: () => void;
}

const AuthSessionContext = createContext<AuthSessionContextValue | null>(null);

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status === 503) return 'AtrisAgent service is unavailable. Check the local gateway and try again.';
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function shallowEqualObject(a: object | null | undefined, b: object | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a) as (keyof typeof a)[];
  const keysB = Object.keys(b) as (keyof typeof b)[];
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false;
  }
  return true;
}

function isSameSessionPayload(
  current: SessionSnapshot,
  latest: Pick<SessionSnapshot, 'user' | 'membership' | 'entitlement' | 'appAccess'>,
): boolean {
  return (
    shallowEqualObject(current.user, latest.user)
    && shallowEqualObject(current.membership, latest.membership)
    && shallowEqualObject(current.entitlement, latest.entitlement)
    && shallowEqualObject(current.appAccess, latest.appAccess)
  );
}

export function AuthSessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionSnapshot>(signedOutSession);
  const [isCheckingSession, setIsCheckingSession] = useState(true);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!session.token || session.status !== 'authenticated') return;
    let disposed = false;
    let busy = false;
    const token = session.token;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const latest = await apiRequest<Pick<SessionSnapshot, 'user' | 'membership' | 'entitlement' | 'appAccess'>>('/auth/me', { method: 'GET', suppressUnauthorized: true });
        if (disposed) return;
        setSession(current => {
          if (current.token !== token || isSameSessionPayload(current, latest)) return current;
          return { ...current, ...latest };
        });
        if (latest.appAccess?.allowed) await apiRequest('/auth/activity', { method: 'POST', suppressUnauthorized: true });
      } catch (cause) { if (!disposed) setError(errorMessage(cause, 'Application access could not be refreshed.')); }
      finally { busy = false; }
    };
    const timer = setInterval(tick, 60000);
    return () => { disposed = true; clearInterval(timer); };
  }, [session.token, session.status, session.remembered]);

  const checkSession = useCallback(async (showOfflineState = true) => {
    setIsCheckingSession(true);
    setError(null);
    try {
      const stored = await readStoredSession();
      if (!stored.token) {
        setSession(signedOutSession());
        return;
      }
      try {
        const refreshed = await refreshSession(stored.token, stored.remembered);
        setSession(refreshed);
      } catch (refreshError) {
        if (refreshError instanceof ApiError && isAccountSessionRejection(refreshError.status, refreshError.details)) {
          setSession(signedOutSession());
          setError('Your AtrisHub session expired. Sign in again to continue.');
        } else if (showOfflineState) {
          setSession({ ...stored, status: 'offline' });
          setError(errorMessage(refreshError, 'The local gateway is offline.'));
        } else {
          throw refreshError;
        }
      }
    } catch (checkError) {
      setSession(signedOutSession());
      setError(errorMessage(checkError, 'Unable to restore your AtrisAgent session.'));
    } finally {
      setIsCheckingSession(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const unregister = registerUnauthorizedHandler(() => {
      if (!active) return;
      void clearStoredSession()
        .then(() => {
          if (!active) return;
          setSession(signedOutSession());
          setError('Your AtrisHub session expired. Sign in again to continue.');
        })
        .catch(() => {
          if (active) setError('Your session expired, but its local token could not be cleared. Retry logout before signing in again.');
        });
    });
    void checkSession();
    return () => {
      active = false;
      unregister();
    };
  }, [checkSession]);

  const login = useCallback(async (email: string, password: string, remember: boolean) => {
    setIsLoggingIn(true);
    setError(null);
    try {
      const next = await loginWithAtrisAccount(email, password, remember);
      setSession(next);
    } catch (loginError) {
      setSession(signedOutSession());
      setError(errorMessage(loginError, 'Login failed. Check your credentials and try again.'));
      throw loginError;
    } finally {
      setIsLoggingIn(false);
    }
  }, []);

  const logout = useCallback(async () => {
    setIsLoggingOut(true);
    setError(null);
    try {
      const remoteError = await logoutAtrisAccount();
      setSession(signedOutSession());
      if (remoteError) setError('Signed out on this device. The local gateway could not be reached.');
    } catch (logoutError) {
      setError(errorMessage(logoutError, 'The remembered session token could not be cleared. You are still signed in; retry logout.'));
      return;
    } finally {
      setIsLoggingOut(false);
    }
  }, []);

  const shellState = useMemo<AuthShellState>(() => {
    if (isCheckingSession) return 'checking';
    if (session.status === 'offline') return 'offline';
    if (session.status !== 'authenticated' || !session.user) return 'signed-out';
    return hasAgentApplicationAccess(session) ? 'workspace' : 'premium-required';
  }, [isCheckingSession, session]);

  const value = useMemo<AuthSessionContextValue>(() => ({
    session,
    shellState,
    isCheckingSession,
    isLoggingIn,
    isLoggingOut,
    error,
    login,
    logout,
    retry: () => checkSession(),
    clearError: () => setError(null),
  }), [checkSession, error, isCheckingSession, isLoggingIn, isLoggingOut, login, logout, session, shellState]);

  return <AuthSessionContext.Provider value={value}>{children}</AuthSessionContext.Provider>;
}

export function useAuthSession(): AuthSessionContextValue {
  const context = useContext(AuthSessionContext);
  if (!context) throw new Error('useAuthSession must be used inside AuthSessionProvider.');
  return context;
}
