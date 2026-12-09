import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { showToast } from '../utils/toast';
import {
  generateOAuthCsrfState,
  parseOAuthCallbackHash,
  parseOAuthCallbackSearch,
  validateOAuthCsrfState,
  type OAuthSearchCallback,
} from '../utils/oauth';
import {
  AUTH_PROXY_URL_STORAGE_KEY,
  OAuthProxyError,
  buildGoogleAuthUrl,
  clearOAuthSearchParams,
  clearPendingOAuthTx,
  clearSealedRefreshRecord,
  consumePendingOAuthTx,
  exchangeCodeViaProxy,
  generatePkcePair,
  getMatchingSealedRefreshRecord,
  isOAuthCodeCallbackSearch,
  isPermanentAuthError,
  isTransientAuthError,
  normalizeAuthProxyUrl,
  readSealedRefreshRecord,
  requestProxyAccessToken,
  resetProxyRefreshBackoff,
  resetProxyRefreshController,
  resolveAuthProxyUrl,
  revokeViaProxy,
  savePendingOAuthTx,
  saveSealedRefreshRecord,
  stripOAuthSearchParams,
  type SealedRefreshRecord,
} from '../utils/oauthProxy';

export interface User {
  email: string;
  name: string;
  picture?: string;
}

export type AuthPersistenceMode = 'proxy' | 'browser' | 'mock';

export interface LoginOptions {
  forceAccountSelect?: boolean;
}

export interface RefreshAccessTokenOptions {
  reason?: string;
  force?: boolean;
  throwOnTransient?: boolean;
}

export interface AuthContextType {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  isMockMode: boolean;
  googleClientIdExists: boolean;
  authPersistenceMode: AuthPersistenceMode;
  hasSealedRefreshToken: boolean;
  isRecoveringSession: boolean;
  isOfflineSession: boolean;
  refreshAccessToken: (options?: RefreshAccessTokenOptions) => Promise<string | null>;
  login: {
    (): Promise<void>;
    (options?: LoginOptions): Promise<void>;
  };
  loginAsMock: () => void;         // Triggers instant local storage mock login
  logout: () => Promise<void>;
  toggleMockMode: (mock: boolean) => void;
  showSessionExpiredModal: boolean;
  setShowSessionExpiredModal: (show: boolean) => void;
  authErrorToast: string | null;
  setAuthErrorToast: (msg: string | null) => void;
}

interface CustomWindow extends Window {
  VITE_GOOGLE_CLIENT_ID?: string;
  VITE_GOOGLE_AUTH_PROXY_URL?: string;
  __PLAYWRIGHT__?: boolean;
  __PLAYWRIGHT_TEST__?: boolean;
  __LAST_OAUTH_URL__?: string;
}

const PROACTIVE_REFRESH_WINDOW_MS = 5 * 60 * 1000;
const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/spreadsheets',
  'email',
  'profile',
].join(' ');

type CodeExchangeOutcome =
  | { ok: true; user: User }
  | { ok: false; errorMessage: string };

// Module-level StrictMode guard keyed by single-use OAuth authorization code.
// Ensures React 18 StrictMode double-invocations await the exact same outcome
// and NEVER exchange the same authorization code twice.
const codeExchangeOutcomes = new Map<string, Promise<CodeExchangeOutcome>>();

function rememberCodeExchangeOutcome(
  code: string,
  promise: Promise<CodeExchangeOutcome>
): void {
  if (codeExchangeOutcomes.size >= 10) {
    const oldestKey = codeExchangeOutcomes.keys().next().value;
    if (oldestKey !== undefined) {
      codeExchangeOutcomes.delete(oldestKey);
    }
  }
  codeExchangeOutcomes.set(code, promise);
}

function safeLocalStorageGet(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeLocalStorageSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage quota / restricted storage errors
  }
}

function safeLocalStorageRemove(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted storage errors
  }
}

function safeSessionStorageRemove(key: string): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted storage errors
  }
}

function getEffectiveAuthConfig(): { clientId: string | undefined; proxyUrl: string | null } {
  const buildClientId = (import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim();
  const win = typeof window !== 'undefined' ? (window as unknown as CustomWindow) : undefined;
  const windowClientId = (win?.VITE_GOOGLE_CLIENT_ID || '').trim();
  const customClientId = (safeLocalStorageGet('custom_google_client_id') || '').trim();

  const clientId = buildClientId || windowClientId || customClientId || undefined;

  const storageProxyOverride = normalizeAuthProxyUrl(
    safeLocalStorageGet(AUTH_PROXY_URL_STORAGE_KEY)
  );
  const resolvedProxyUrl = resolveAuthProxyUrl({
    envUrl: import.meta.env.VITE_GOOGLE_AUTH_PROXY_URL,
    windowUrl: win?.VITE_GOOGLE_AUTH_PROXY_URL,
    storage: typeof localStorage !== 'undefined' ? localStorage : null,
  });

  // If the active clientId comes from custom_google_client_id and differs from build-time
  // VITE_GOOGLE_CLIENT_ID (and no explicit localStorage proxy override was also set),
  // fall back to implicit mode so the default Worker never rejects with client_id_mismatch.
  if (
    clientId &&
    clientId === customClientId &&
    customClientId !== buildClientId &&
    !storageProxyOverride
  ) {
    return { clientId, proxyUrl: null };
  }

  return { clientId, proxyUrl: resolvedProxyUrl };
}

function parseJwtExp(token: string): number | null {
  if (token.startsWith('eyJ') || token.toLowerCase().includes('jwt')) {
    const parts = token.split('.');
    if (parts.length === 3) {
      try {
        const base64Url = parts[1];
        const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
        const payload = JSON.parse(atob(padded));
        if (payload && typeof payload.exp === 'number') {
          return payload.exp * 1000;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Helper to determine if a token represents an explicitly expired session
 * (either mock OAuth simulator expired token or an expired JWT claim).
 */
function isExpiredSessionToken(token: string): boolean {
  if (token === 'EXPIRED_TOKEN') {
    return true;
  }
  const exp = parseJwtExp(token);
  if (exp !== null) {
    return exp <= Date.now();
  }
  return false;
}

/**
 * Checks if a token is null/empty, explicitly flagged expired in mock OAuth simulator,
 * or has an invalid/expired JWT structure.
 */
function getTrackedTokenExpiresAt(token: string): number | null {
  try {
    const raw = localStorage.getItem('expense_google_token_expires_at');
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { token?: string; expiresAt?: number };
      if (parsed.token && parsed.token !== token) return null;
      return typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)
        ? parsed.expiresAt
        : null;
    }
    const legacy = Number(raw);
    return Number.isFinite(legacy) && legacy > 0 ? legacy : null;
  } catch {
    return null;
  }
}

function getTokenRemainingMs(token: string | null): number | null {
  if (!token) return null;
  const trackedExpiresAt = getTrackedTokenExpiresAt(token);
  if (trackedExpiresAt !== null) {
    return trackedExpiresAt - Date.now();
  }
  const jwtExp = parseJwtExp(token);
  if (jwtExp !== null) {
    return jwtExp - Date.now();
  }
  return null;
}

// eslint-disable-next-line react-refresh/only-export-components
export function isInvalidOrExpiredToken(token: string | null): boolean {
  if (!token || token.trim() === '') {
    return true;
  }
  if (token === 'EXPIRED_TOKEN') {
    return true;
  }

  // Check tracked OAuth expires_in timestamp bound to this token (opaque Google access tokens ya29.*)
  const trackedExpiresAt = getTrackedTokenExpiresAt(token);
  if (trackedExpiresAt !== null && Date.now() >= trackedExpiresAt) {
    return true;
  }

  // JWT tokens start with 'eyJ' (base64 for {"alg":...) or explicitly contain 'jwt'
  if (token.startsWith('eyJ') || token.toLowerCase().includes('jwt')) {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return true; // invalid JWT structure
    }
    const exp = parseJwtExp(token);
    if (exp !== null) {
      return exp <= Date.now();
    }
  }

  // Opaque Google OAuth access tokens (e.g. ya29.a0AX...) are valid
  return false;
}

function shouldRefreshTokenNow(): boolean {
  const currentToken = safeLocalStorageGet('expense_google_token');
  if (isInvalidOrExpiredToken(currentToken)) {
    return true;
  }
  const remainingMs = getTokenRemainingMs(currentToken);
  return remainingMs !== null && remainingMs <= PROACTIVE_REFRESH_WINDOW_MS;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const readCachedGoogleUser = (): User | null => {
  const saved = safeLocalStorageGet('expense_google_user');
  if (!saved) return null;
  try {
    const parsed = JSON.parse(saved) as Partial<User> | null;
    if (parsed && typeof parsed === 'object' && (typeof parsed.email === 'string' || typeof parsed.name === 'string')) {
      return {
        email: typeof parsed.email === 'string' && parsed.email.trim() ? parsed.email.trim() : 'cloud@example.com',
        name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : 'Google User',
        ...(typeof parsed.picture === 'string' ? { picture: parsed.picture } : {}),
      };
    }
  } catch {
    // Ignore corrupt saved user
  }
  return null;
};

const getPersistedGoogleUser = (): User => {
  return readCachedGoogleUser() || { email: 'cloud@example.com', name: 'Google User' };
};

function findMatchingSealedRecord(
  clientId: string | undefined,
  proxyUrl: string | null,
  cachedUser: User | null
): SealedRefreshRecord | null {
  if (!clientId || !proxyUrl) return null;
  const rawRecord = readSealedRefreshRecord();
  const expectedEmail =
    rawRecord?.email && cachedUser?.email ? cachedUser.email : undefined;
  return getMatchingSealedRefreshRecord({
    clientId,
    proxyUrl,
    expectedEmail,
  });
}

function scrubOAuthSearchWithReturnHash(returnHash?: string): void {
  if (typeof window === 'undefined') return;
  try {
    const prevHash = window.location.hash || '';
    const nextSearch = stripOAuthSearchParams(window.location.search);
    const normalizedReturnHash =
      returnHash &&
      returnHash.startsWith('#/') &&
      !returnHash.includes('access_token=') &&
      !returnHash.includes('error=')
        ? returnHash
        : '';
    const targetHash = normalizedReturnHash || prevHash;
    const nextUrl = window.location.pathname + nextSearch + targetHash;
    window.history.replaceState(null, '', nextUrl);
    if (normalizedReturnHash && normalizedReturnHash !== prevHash) {
      window.dispatchEvent(new Event('hashchange'));
    }
  } catch {
    clearOAuthSearchParams();
  }
}

function formatOAuthErrorToast(error: string, errorDescription?: string | null): string {
  if (error === 'access_denied') {
    return 'Access Denied';
  }
  if (errorDescription && errorDescription.trim()) {
    return `Google sign-in failed: ${errorDescription.trim()}`;
  }
  return `Google sign-in failed (${error})`;
}

interface InitialAuthBootState {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  isMockMode: boolean;
  isRecoveringSession: boolean;
  hasSealedRefreshToken: boolean;
  initialSearch: OAuthSearchCallback;
  hasInitialProxyCallback: boolean;
  needsBootRefresh: boolean;
}

function computeInitialAuthBootState(): InitialAuthBootState {
  const { clientId, proxyUrl } = getEffectiveAuthConfig();
  const token = safeLocalStorageGet('expense_google_token');
  const hasValidToken = !isInvalidOrExpiredToken(token);
  const cachedGoogleUser = readCachedGoogleUser();
  const matchingSealed = findMatchingSealedRecord(clientId, proxyUrl, cachedGoogleUser);
  const hasSealed = Boolean(matchingSealed);

  const search = typeof window !== 'undefined' ? window.location.search : '';
  const hash = typeof window !== 'undefined' ? window.location.hash : '';
  const initialSearch = parseOAuthCallbackSearch(search);
  const initialHash = parseOAuthCallbackHash(hash);
  const hasInitialHashCallback =
    initialHash.accessToken !== null || initialHash.error === 'access_denied';

  const hasInitialProxyCallback = Boolean(proxyUrl) && isOAuthCodeCallbackSearch(search);
  const needsBootRefresh = !hasInitialProxyCallback && !hasInitialHashCallback && !hasValidToken && hasSealed;

  // Synchronous cold-boot recovery gate: prevent flashing mock mode or wiping cached user/projects
  // while exchanging a PKCE ?code= callback or silently refreshing via a sealed refresh token.
  if (hasInitialProxyCallback || needsBootRefresh) {
    return {
      user: cachedGoogleUser,
      isAuthenticated: false,
      isLoading: true,
      isMockMode: false,
      isRecoveringSession: true,
      hasSealedRefreshToken: hasSealed,
      initialSearch,
      hasInitialProxyCallback,
      needsBootRefresh,
    };
  }

  if (hasValidToken) {
    return {
      user: getPersistedGoogleUser(),
      isAuthenticated: true,
      isLoading: false,
      isMockMode: false,
      isRecoveringSession: false,
      hasSealedRefreshToken: hasSealed,
      initialSearch,
      hasInitialProxyCallback: false,
      needsBootRefresh: false,
    };
  }

  const mockUserRaw = safeLocalStorageGet('expense_mock_session');
  let mockUser: User | null = null;
  if (mockUserRaw) {
    try {
      mockUser = JSON.parse(mockUserRaw);
    } catch {
      // Ignore corrupt mock user session
    }
  }

  return {
    user: mockUser,
    isAuthenticated: Boolean(mockUserRaw),
    isLoading: false,
    isMockMode: true,
    isRecoveringSession: false,
    hasSealedRefreshToken: hasSealed,
    initialSearch,
    hasInitialProxyCallback: false,
    needsBootRefresh: false,
  };
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [initialBoot] = useState<InitialAuthBootState>(computeInitialAuthBootState);

  const [user, setUser] = useState<User | null>(initialBoot.user);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(initialBoot.isAuthenticated);
  const [isLoading, setIsLoading] = useState<boolean>(initialBoot.isLoading);
  const [isMockMode, setIsMockMode] = useState<boolean>(initialBoot.isMockMode);
  const [isRecoveringSession, setIsRecoveringSession] = useState<boolean>(
    initialBoot.isRecoveringSession
  );
  const [isOfflineSession, setIsOfflineSession] = useState<boolean>(false);
  const [hasSealedRefreshToken, setHasSealedRefreshToken] = useState<boolean>(
    initialBoot.hasSealedRefreshToken
  );

  const { clientId: currentClientId, proxyUrl: effectiveProxyUrl } = getEffectiveAuthConfig();
  const googleClientIdExists = Boolean(currentClientId);
  const authPersistenceMode: AuthPersistenceMode = isMockMode
    ? 'mock'
    : effectiveProxyUrl
    ? 'proxy'
    : 'browser';

  const [showSessionExpiredModal, setShowSessionExpiredModal] = useState<boolean>(false);
  const [authErrorToast, setAuthErrorToast] = useState<string | null>(null);

  const loginInFlightRef = useRef<boolean>(false);
  const bootRecoveryPromiseRef = useRef<Promise<string | null> | null>(null);
  const sessionEpochRef = useRef<number>(0);

  const clientIdRef = useRef<string | undefined>(currentClientId);
  clientIdRef.current = currentClientId;

  const proxyUrlRef = useRef<string | null>(effectiveProxyUrl);
  proxyUrlRef.current = effectiveProxyUrl;

  const userRef = useRef<User | null>(user);
  userRef.current = user;

  const isAuthenticatedRef = useRef<boolean>(isAuthenticated);
  isAuthenticatedRef.current = isAuthenticated;

  const isMockModeRef = useRef<boolean>(isMockMode);
  isMockModeRef.current = isMockMode;

  const isRecoveringSessionRef = useRef<boolean>(isRecoveringSession);
  isRecoveringSessionRef.current = isRecoveringSession;

  const isOfflineSessionRef = useRef<boolean>(isOfflineSession);
  isOfflineSessionRef.current = isOfflineSession;

  /**
   * Referentially stable single-flight refresh handler backed by refs and the singleton
   * `defaultProxyRefreshController` in `oauthProxy.ts`. Function identity NEVER changes so
   * `AppContext`'s `GoogleSheetsAdapter` memoization stays intact across token rotations.
   */
  const refreshAccessToken = useCallback(
    async (options?: RefreshAccessTokenOptions): Promise<string | null> => {
      const epoch = sessionEpochRef.current;
      const { clientId, proxyUrl } = getEffectiveAuthConfig();
      const activeClientId = clientId || clientIdRef.current;
      const activeProxyUrl = proxyUrl ?? proxyUrlRef.current;

      if (!activeClientId || !activeProxyUrl) {
        setHasSealedRefreshToken(false);
        return null;
      }

      const cachedUser = userRef.current ?? readCachedGoogleUser();
      const matchingRecord = findMatchingSealedRecord(
        activeClientId,
        activeProxyUrl,
        cachedUser
      );

      if (!matchingRecord) {
        setHasSealedRefreshToken(false);
        return null;
      }

      const enterOfflineFallback = (err: OAuthProxyError): string | null => {
        if (sessionEpochRef.current !== epoch) {
          return null;
        }
        const offlineUser =
          userRef.current ??
          readCachedGoogleUser() ??
          (matchingRecord.email
            ? { email: matchingRecord.email, name: 'Google User' }
            : null);

        if (offlineUser) {
          setUser(offlineUser);
          setIsMockMode(false);
          setIsAuthenticated(true);
        }
        setHasSealedRefreshToken(true);
        setIsOfflineSession(true);

        if (options?.throwOnTransient) {
          throw err;
        }
        return null;
      };

      // Short-circuit cleanly when the browser already reports offline:
      // NEVER wipe sealed refresh token or cached user, NEVER open session-expired modal.
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return enterOfflineFallback(
          new OAuthProxyError('offline', 'Device is offline', { detail: 'Device is offline' })
        );
      }

      const res = await requestProxyAccessToken({
        proxyUrl: activeProxyUrl,
        clientId: activeClientId,
        sealedRefreshToken: matchingRecord.sealedToken,
        force: options?.force,
      });

      // Abort if logout(), loginAsMock(), or a new login committed while refresh was in flight
      if (sessionEpochRef.current !== epoch) {
        return null;
      }

      if (res.ok) {
        safeLocalStorageSet('expense_google_token', res.accessToken);
        const safeExpiresAt =
          res.expiresAt !== null && Number.isFinite(res.expiresAt) && res.expiresAt > Date.now()
            ? res.expiresAt
            : Date.now() + 3600 * 1000;
        safeLocalStorageSet(
          'expense_google_token_expires_at',
          JSON.stringify({ token: res.accessToken, expiresAt: safeExpiresAt })
        );

        if (res.rotatedSealedRefreshToken) {
          saveSealedRefreshRecord({
            sealedToken: res.rotatedSealedRefreshToken,
            clientId: activeClientId,
            proxyUrl: activeProxyUrl,
            email: matchingRecord.email || cachedUser?.email,
            updatedAt: Date.now(),
          });
        }

        const resolvedUser =
          userRef.current ??
          readCachedGoogleUser() ??
          (matchingRecord.email
            ? { email: matchingRecord.email, name: 'Google User' }
            : { email: 'cloud@example.com', name: 'Google User' });

        if (!readCachedGoogleUser()) {
          safeLocalStorageSet('expense_google_user', JSON.stringify(resolvedUser));
        }

        safeLocalStorageRemove('expense_mock_session');
        safeLocalStorageSet('pref_mock_mode', 'false');

        setUser(resolvedUser);
        setIsMockMode(false);
        setHasSealedRefreshToken(true);
        setIsOfflineSession(false);
        setShowSessionExpiredModal(false);
        setIsAuthenticated(true);
        return res.accessToken;
      }

      if (isPermanentAuthError(res)) {
        safeLocalStorageRemove('expense_google_token');
        safeLocalStorageRemove('expense_google_token_expires_at');
        clearSealedRefreshRecord();
        resetProxyRefreshBackoff();

        setHasSealedRefreshToken(false);
        setIsOfflineSession(false);
        if (options?.reason === 'boot') {
          setIsAuthenticated(false);
        }
        setShowSessionExpiredModal(true);
        return null;
      }

      // Transient error (network, timeout, 5xx, 429, throttled backoff, offline)
      if (
        isTransientAuthError(res) ||
        res.throttled ||
        (typeof navigator !== 'undefined' && navigator.onLine === false)
      ) {
        const transientErr =
          res.error instanceof OAuthProxyError
            ? res.error
            : new OAuthProxyError(
                res.reason || 'network_error',
                res.detail || 'Transient OAuth refresh failure',
                { status: res.status, detail: res.detail }
              );
        return enterOfflineFallback(transientErr);
      }

      return null;
    },
    []
  );

  // Reset in-flight login guard when returning from Google OAuth via browser back (bfcache)
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        loginInFlightRef.current = false;
        setIsLoading(false);
      }
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, []);

  // Auto-clear authErrorToast after 4 seconds
  useEffect(() => {
    if (authErrorToast) {
      const timer = setTimeout(() => setAuthErrorToast(null), 4000);
      return () => clearTimeout(timer);
    }
  }, [authErrorToast]);

  // Proactive 60-second expiry monitor:
  // - Proxy mode (matching sealed refresh token): silently refreshes within 5 min of expiry (or when expired/offline).
  // - Legacy browser/implicit mode: preserves existing 5-min warning toast + expiry modal behavior.
  useEffect(() => {
    if (!isAuthenticated || isMockMode) return;
    let warned = false;
    let expiredHandled = false;

    const checkExpiry = () => {
      const { clientId, proxyUrl } = getEffectiveAuthConfig();
      const matchingSealed = findMatchingSealedRecord(
        clientId,
        proxyUrl,
        userRef.current ?? readCachedGoogleUser()
      );

      if (matchingSealed) {
        if (isOfflineSessionRef.current || shouldRefreshTokenNow()) {
          void refreshAccessToken({ reason: 'proactive' });
        }
        return;
      }

      if (expiredHandled) return;
      const currentToken = localStorage.getItem('expense_google_token');
      if (!currentToken) return;
      const expiresAt = getTrackedTokenExpiresAt(currentToken);
      if (expiresAt === null) return;
      const remainingMs = expiresAt - Date.now();
      if (remainingMs <= 0) {
        expiredHandled = true;
        localStorage.removeItem('expense_google_token');
        localStorage.removeItem('expense_google_token_expires_at');
        localStorage.removeItem('expense_google_user');
        setShowSessionExpiredModal(true);
      } else if (remainingMs <= PROACTIVE_REFRESH_WINDOW_MS && !warned) {
        warned = true;
        showToast('Google session expires in under 5 minutes — save changes or sign in again soon.', 'error');
      }
    };

    const interval = window.setInterval(checkExpiry, 60_000);
    return () => window.clearInterval(interval);
  }, [isAuthenticated, isMockMode, refreshAccessToken]);

  // Visibility resume & network online listeners for seamless PWA session persistence
  useEffect(() => {
    if (isMockMode) return;

    const hasActiveSealedSession = (): boolean => {
      if (isRecoveringSessionRef.current) return false;
      if (!isAuthenticatedRef.current && !isOfflineSessionRef.current) return false;
      const { clientId, proxyUrl } = getEffectiveAuthConfig();
      return Boolean(
        findMatchingSealedRecord(clientId, proxyUrl, userRef.current ?? readCachedGoogleUser())
      );
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (!hasActiveSealedSession()) return;
      if (isOfflineSessionRef.current || shouldRefreshTokenNow()) {
        void refreshAccessToken({ reason: 'visibility' });
      }
    };

    const handleOnline = () => {
      if (!hasActiveSealedSession()) return;
      if (isOfflineSessionRef.current || shouldRefreshTokenNow()) {
        resetProxyRefreshBackoff();
        void refreshAccessToken({ reason: 'online', force: true });
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
    };
  }, [isMockMode, refreshAccessToken]);

  // Handle OAuth callbacks (?code=&state=, ?error=, #access_token=, #error=) and cold-boot recovery
  useEffect(() => {
    let cancelled = false;

    const scrubOAuthHash = () => {
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      } catch {
        window.location.hash = '';
      }
    };

    let handlingHash = false;
    const handleHashAuth = async () => {
      if (handlingHash) return;
      const parsed = parseOAuthCallbackHash(window.location.hash);
      if (parsed.accessToken !== null) {
        handlingHash = true;
        try {
          const token = parsed.accessToken;
          const expiresInRaw = parsed.expiresIn;
          const returnedState = parsed.state;
          const storedState = sessionStorage.getItem('oauth_csrf_state');

          if (!validateOAuthCsrfState(storedState, returnedState)) {
            console.error("OAuth state mismatch or missing state: potential CSRF attack");
            scrubOAuthHash();
            setAuthErrorToast("Authentication error: Invalid CSRF state");
            setIsLoading(false);
            return;
          }
          sessionStorage.removeItem('oauth_csrf_state');
          // Scrub access_token from URL/history immediately before async userinfo fetch
          scrubOAuthHash();

          if (token) {
            const hashEpoch = ++sessionEpochRef.current;
            const priorUser = readCachedGoogleUser();
            localStorage.setItem('expense_google_token', token);
            const expiresInSec = expiresInRaw ? parseInt(expiresInRaw, 10) : 3600;
            const safeExpiresSec = Number.isFinite(expiresInSec) && expiresInSec > 60 ? expiresInSec : 3600;
            localStorage.setItem(
              'expense_google_token_expires_at',
              JSON.stringify({ token, expiresAt: Date.now() + safeExpiresSec * 1000 })
            );
            localStorage.removeItem('expense_mock_session');
            localStorage.setItem('pref_mock_mode', 'false');
            setIsMockMode(false);
            setIsOfflineSession(false);
            setShowSessionExpiredModal(false);
            let userProfile: User = { email: 'cloud@example.com', name: 'Google User' };
            try {
              const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
                headers: { Authorization: `Bearer ${token}` }
              });
              if (res.ok) {
                const info = await res.json();
                userProfile = { email: info.email || 'cloud@example.com', name: info.name || 'Google User', picture: info.picture };
              }
            } catch {
              // Network fallback
            }
            if (cancelled || sessionEpochRef.current !== hashEpoch) {
              return;
            }
            const priorEmail = priorUser?.email?.trim().toLowerCase();
            const nextEmail = userProfile.email?.trim().toLowerCase();
            if (priorEmail && nextEmail && priorEmail !== nextEmail) {
              localStorage.removeItem('expense_google_projects');
              localStorage.removeItem('expense_active_project_id');
            }
            localStorage.setItem('expense_google_user', JSON.stringify(userProfile));
            setUser(userProfile);
            setIsAuthenticated(true);
          }
          if (!cancelled) {
            setIsLoading(false);
          }
        } finally {
          handlingHash = false;
        }
      } else if (parsed.error === 'access_denied') {
        sessionStorage.removeItem('oauth_csrf_state');
        scrubOAuthHash();
        setAuthErrorToast('Access Denied');
        setIsLoading(false);
      }
    };

    const runPkceCodeCallback = async (code: string, returnedState: string | null) => {
      let outcomePromise = codeExchangeOutcomes.get(code);
      if (!outcomePromise) {
        // Synchronously consume single-use pending tx & scrub URL BEFORE any await (StrictMode guard)
        const pendingTx = consumePendingOAuthTx();
        safeSessionStorageRemove('oauth_csrf_state');
        const { clientId, proxyUrl } = getEffectiveAuthConfig();

        if (!proxyUrl || !clientId) {
          clearOAuthSearchParams();
          outcomePromise = Promise.resolve({
            ok: false,
            errorMessage: 'Authentication error: OAuth proxy is not configured',
          });
        } else if (
          !pendingTx ||
          pendingTx.mode !== 'pkce' ||
          !pendingTx.codeVerifier ||
          !validateOAuthCsrfState(pendingTx.state, returnedState)
        ) {
          console.error('OAuth PKCE state mismatch or expired pending transaction');
          clearOAuthSearchParams();
          outcomePromise = Promise.resolve({
            ok: false,
            errorMessage: 'Authentication error: Invalid CSRF state',
          });
        } else {
          scrubOAuthSearchWithReturnHash(pendingTx.returnHash);
          const codeVerifier = pendingTx.codeVerifier;
          const redirectUri = pendingTx.redirectUri;

          outcomePromise = (async (): Promise<CodeExchangeOutcome> => {
            const exchangeRes = await exchangeCodeViaProxy({
              proxyUrl,
              code,
              codeVerifier,
              redirectUri,
              clientId,
            });

            if (!exchangeRes.ok) {
              if (exchangeRes.reason === 'missing_refresh_token') {
                return {
                  ok: false,
                  errorMessage:
                    'Google did not issue a persistent refresh token. Please sign in again and allow offline access.',
                };
              }
              if (exchangeRes.isTransient) {
                return {
                  ok: false,
                  errorMessage: 'Could not complete Google sign-in due to a network error. Please try again.',
                };
              }
              return {
                ok: false,
                errorMessage: exchangeRes.detail
                  ? `Google sign-in failed: ${exchangeRes.detail}`
                  : 'Google sign-in failed. Please try again.',
              };
            }

            const priorUser = readCachedGoogleUser();
            const priorSealed = readSealedRefreshRecord();
            let userProfile: User = priorUser || { email: 'cloud@example.com', name: 'Google User' };
            let fetchedEmail: string | undefined;

            try {
              const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
                headers: { Authorization: `Bearer ${exchangeRes.accessToken}` },
              });
              if (res.ok) {
                const info = await res.json();
                const email =
                  typeof info.email === 'string' && info.email.trim()
                    ? info.email.trim()
                    : undefined;
                fetchedEmail = email;
                userProfile = {
                  email: email || userProfile.email || 'cloud@example.com',
                  name:
                    typeof info.name === 'string' && info.name.trim()
                      ? info.name.trim()
                      : userProfile.name || 'Google User',
                  ...(typeof info.picture === 'string'
                    ? { picture: info.picture }
                    : userProfile.picture
                    ? { picture: userProfile.picture }
                    : {}),
                };
              }
            } catch {
              // Network fallback: keep priorUser or default profile
            }

            const nextEmail = (fetchedEmail || userProfile.email)?.trim().toLowerCase();
            const priorEmail = priorUser?.email?.trim().toLowerCase();
            const priorSealedEmail = priorSealed?.email?.trim().toLowerCase();
            if (
              (priorEmail && nextEmail && priorEmail !== nextEmail) ||
              (priorSealedEmail && nextEmail && priorSealedEmail !== nextEmail)
            ) {
              safeLocalStorageRemove('expense_google_projects');
              safeLocalStorageRemove('expense_active_project_id');
            }

            safeLocalStorageSet('expense_google_token', exchangeRes.accessToken);
            const safeExpiresAt =
              exchangeRes.expiresAt !== null &&
              Number.isFinite(exchangeRes.expiresAt) &&
              exchangeRes.expiresAt > Date.now()
                ? exchangeRes.expiresAt
                : Date.now() + 3600 * 1000;
            safeLocalStorageSet(
              'expense_google_token_expires_at',
              JSON.stringify({ token: exchangeRes.accessToken, expiresAt: safeExpiresAt })
            );
            safeLocalStorageSet('expense_google_user', JSON.stringify(userProfile));
            safeLocalStorageRemove('expense_mock_session');
            safeLocalStorageSet('pref_mock_mode', 'false');

            saveSealedRefreshRecord({
              sealedToken: exchangeRes.sealedRefreshToken,
              clientId,
              proxyUrl,
              email: fetchedEmail || userProfile.email,
              updatedAt: Date.now(),
            });
            resetProxyRefreshBackoff();

            if (
              typeof navigator !== 'undefined' &&
              navigator.storage &&
              typeof navigator.storage.persist === 'function'
            ) {
              navigator.storage.persist().catch(() => {});
            }

            return { ok: true, user: userProfile };
          })();
        }
        rememberCodeExchangeOutcome(code, outcomePromise);
      }

      const callbackEpoch = sessionEpochRef.current;
      const outcome = await outcomePromise;
      if (cancelled || sessionEpochRef.current !== callbackEpoch) return;

      if (outcome.ok) {
        sessionEpochRef.current += 1;
        setUser(outcome.user);
        setIsMockMode(false);
        setHasSealedRefreshToken(true);
        setIsOfflineSession(false);
        setShowSessionExpiredModal(false);
        setIsAuthenticated(true);
      } else {
        setAuthErrorToast(outcome.errorMessage);
        const { clientId, proxyUrl } = getEffectiveAuthConfig();
        setHasSealedRefreshToken(
          Boolean(findMatchingSealedRecord(clientId, proxyUrl, readCachedGoogleUser()))
        );
        const existingToken = safeLocalStorageGet('expense_google_token');
        if (!isInvalidOrExpiredToken(existingToken)) {
          setIsMockMode(false);
          setUser(getPersistedGoogleUser());
          setIsAuthenticated(true);
        }
      }
      setIsRecoveringSession(false);
      setIsLoading(false);
    };

    const { initialSearch } = initialBoot;
    const initialParsedHash = parseOAuthCallbackHash(window.location.hash);
    const hasInitialHashCallback =
      initialParsedHash.accessToken !== null || initialParsedHash.error === 'access_denied';

    if (initialSearch.error !== null) {
      clearPendingOAuthTx();
      safeSessionStorageRemove('oauth_csrf_state');
      clearOAuthSearchParams();
      setAuthErrorToast(formatOAuthErrorToast(initialSearch.error, initialSearch.errorDescription));
      const existingToken = safeLocalStorageGet('expense_google_token');
      if (!isInvalidOrExpiredToken(existingToken)) {
        setIsMockMode(false);
        setUser(getPersistedGoogleUser());
        setIsAuthenticated(true);
      }
      setIsRecoveringSession(false);
      setIsLoading(false);
    } else if (initialSearch.code !== null) {
      void runPkceCodeCallback(initialSearch.code, initialSearch.state);
    } else if (hasInitialHashCallback) {
      void handleHashAuth();
    } else if (initialBoot.needsBootRefresh) {
      if (!bootRecoveryPromiseRef.current) {
        bootRecoveryPromiseRef.current = refreshAccessToken({ reason: 'boot', force: true });
      }
      void bootRecoveryPromiseRef.current.finally(() => {
        if (!cancelled) {
          setIsRecoveringSession(false);
          setIsLoading(false);
        }
      });
    } else {
      const googleToken = localStorage.getItem('expense_google_token');

      if (googleToken && isInvalidOrExpiredToken(googleToken)) {
        const trackedExpiresAt = getTrackedTokenExpiresAt(googleToken);
        const wasTrackedExpired = trackedExpiresAt !== null && Date.now() >= trackedExpiresAt;
        localStorage.removeItem('expense_google_token');
        localStorage.removeItem('expense_google_token_expires_at');
        localStorage.removeItem('expense_google_user');
        if (isExpiredSessionToken(googleToken) || wasTrackedExpired) {
          setShowSessionExpiredModal(true);
          setUser(null);
          setIsAuthenticated(false);
        }
        setIsRecoveringSession(false);
        setIsLoading(false);
      } else if (!isInvalidOrExpiredToken(googleToken)) {
        setIsMockMode(false);
        setUser(getPersistedGoogleUser());
        setIsAuthenticated(true);
        setIsRecoveringSession(false);
        setIsLoading(false);
      } else {
        setIsRecoveringSession(false);
        setIsLoading(false);
      }
    }

    window.addEventListener('hashchange', handleHashAuth);
    return () => {
      cancelled = true;
      window.removeEventListener('hashchange', handleHashAuth);
    };
  }, [initialBoot, refreshAccessToken]);

  useEffect(() => {
    // Short-circuit while cold-boot recovery, offline session, or session-expired reconnect prompt is active
    // so cached Google user and workspace state are never wiped out prematurely.
    if (isRecoveringSession || isOfflineSession || showSessionExpiredModal) {
      return;
    }
    const googleToken = localStorage.getItem('expense_google_token');
    if (!isInvalidOrExpiredToken(googleToken)) {
      return;
    }
    const savedMockMode = localStorage.getItem('pref_mock_mode');
    let parsedUser = null;
    const savedUser = localStorage.getItem('expense_mock_session');
    if (savedUser) {
      try {
        parsedUser = JSON.parse(savedUser);
      } catch (e) {
        console.error('Failed to parse user session:', e);
        localStorage.removeItem('expense_mock_session');
      }
    }

    const wasCorruptedRecovered = localStorage.getItem('expense_corrupt_recovered') === 'true';
    if (!googleClientIdExists) {
      setIsMockMode(true);
      if (parsedUser) {
        setUser(parsedUser);
        setIsAuthenticated(true);
      } else if (wasCorruptedRecovered) {
        const defaultUser: User = {
          email: 'demo@example.com',
          name: 'Demo User',
          picture: 'https://api.dicebear.com/7.x/bottts/svg?seed=Demo'
        };
        setUser(defaultUser);
        setIsAuthenticated(true);
        localStorage.setItem('expense_mock_session', JSON.stringify(defaultUser));
      } else {
        setUser(null);
        setIsAuthenticated(false);
      }
    } else {
      const mode = savedMockMode === 'false' ? false : true;
      setIsMockMode(mode);
      if (mode && parsedUser) {
        setUser(parsedUser);
        setIsAuthenticated(true);
      } else if (mode && wasCorruptedRecovered) {
        const defaultUser: User = {
          email: 'demo@example.com',
          name: 'Demo User',
          picture: 'https://api.dicebear.com/7.x/bottts/svg?seed=Demo'
        };
        setUser(defaultUser);
        setIsAuthenticated(true);
        localStorage.setItem('expense_mock_session', JSON.stringify(defaultUser));
      } else {
        setUser(null);
        setIsAuthenticated(false);
      }
    }
    setIsLoading(false);
  }, [googleClientIdExists, isRecoveringSession, isOfflineSession, showSessionExpiredModal]);

  const checkIsTrulyOffline = async (): Promise<boolean> => {
    if (typeof fetch === 'undefined' || typeof window === 'undefined') {
      return typeof navigator !== 'undefined' && !navigator.onLine;
    }
    try {
      await fetch(window.location.origin + window.location.pathname, { method: 'HEAD', cache: 'no-store' });
      return false;
    } catch {
      return true;
    }
  };

  const login = async (options?: LoginOptions) => {
    if (loginInFlightRef.current) {
      return;
    }
    const forceAccountSelect = Boolean(
      options &&
        typeof options === 'object' &&
        'forceAccountSelect' in options &&
        options.forceAccountSelect === true
    );
    const { clientId, proxyUrl } = getEffectiveAuthConfig();
    if (!clientId) {
      console.warn("No Google Client ID provided. Falling back to Mock Login.");
      await loginAsMock();
      return;
    }
    loginInFlightRef.current = true;
    try {
      if (await checkIsTrulyOffline()) {
        setAuthErrorToast('You are currently offline');
        showToast('You are currently offline', 'error');
        loginInFlightRef.current = false;
        return;
      }
      setIsLoading(true);
      const redirectUri = window.location.origin + window.location.pathname;
      const csrfState = generateOAuthCsrfState();
      const loginHint =
        !forceAccountSelect && !isMockModeRef.current
          ? (userRef.current ?? readCachedGoogleUser())?.email
          : undefined;

      let authUrl: string;
      const pkce = proxyUrl ? await generatePkcePair() : null;

      if (proxyUrl && pkce) {
        const rawHash = typeof window !== 'undefined' ? window.location.hash : '';
        const returnHash =
          rawHash &&
          rawHash.startsWith('#/') &&
          !rawHash.includes('access_token=') &&
          !rawHash.includes('error=')
            ? rawHash
            : undefined;

        savePendingOAuthTx({
          state: csrfState,
          codeVerifier: pkce.codeVerifier,
          redirectUri,
          ...(returnHash ? { returnHash } : {}),
          createdAt: Date.now(),
          mode: 'pkce',
        });

        authUrl = buildGoogleAuthUrl({
          mode: 'pkce',
          clientId,
          redirectUri,
          scope: OAUTH_SCOPES,
          state: csrfState,
          codeChallenge: pkce.codeChallenge,
          loginHint,
          forceAccountSelect,
          includeGrantedScopes: true,
        });
      } else {
        // Legacy implicit fallback when no Auth Proxy URL is configured
        sessionStorage.setItem('oauth_csrf_state', csrfState);
        authUrl = buildGoogleAuthUrl({
          mode: 'implicit',
          clientId,
          redirectUri,
          scope: OAUTH_SCOPES,
          state: csrfState,
          loginHint,
          forceAccountSelect,
          includeGrantedScopes: true,
        });
      }

      const win = typeof window !== 'undefined' ? (window as unknown as CustomWindow) : undefined;
      const isPlaywrightTest = !!win && (
        win.__PLAYWRIGHT__ === true ||
        win.__PLAYWRIGHT_TEST__ === true ||
        (typeof navigator !== 'undefined' &&
          (navigator.userAgent.includes('Playwright') || navigator.webdriver === true))
      );

      if (isPlaywrightTest) {
        win.__LAST_OAUTH_URL__ = authUrl;
        console.log('Playwright test environment detected; awaiting SPA OAuth callback.');
        setIsLoading(false);
        loginInFlightRef.current = false;
      } else {
        window.location.href = authUrl;
      }
    } catch (err) {
      console.error("Google login failed:", err);
      setIsLoading(false);
      loginInFlightRef.current = false;
    }
  };

  useEffect(() => {
    const handleOffline = () => {
      showToast('You are currently offline', 'error');
    };
    window.addEventListener('offline', handleOffline);
    return () => window.removeEventListener('offline', handleOffline);
  }, []);

  const loginAsMock = async () => {
    const mockEpoch = ++sessionEpochRef.current;
    bootRecoveryPromiseRef.current = null;
    const isOffline = await checkIsTrulyOffline();
    if (sessionEpochRef.current !== mockEpoch) {
      return;
    }
    if (isOffline) {
      setAuthErrorToast('You are currently offline');
      showToast('You are currently offline', 'error');
    }
    const mockUser: User = {
      email: 'demo@example.com',
      name: 'Demo User',
      picture: 'https://api.dicebear.com/7.x/bottts/svg?seed=Demo'
    };
    setUser(mockUser);
    setIsAuthenticated(true);
    setIsMockMode(true);
    setIsOfflineSession(false);
    setIsRecoveringSession(false);
    setShowSessionExpiredModal(false);
    localStorage.removeItem('expense_google_token_expires_at');
    localStorage.setItem('expense_mock_session', JSON.stringify(mockUser));
    localStorage.setItem('pref_mock_mode', 'true');
  };

  const logout = async () => {
    sessionEpochRef.current += 1;
    bootRecoveryPromiseRef.current = null;
    setIsLoading(true);
    const googleToken = localStorage.getItem('expense_google_token');
    if (googleToken) {
      try {
        fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: googleToken }).toString(),
        }).catch(() => {});
      } catch {
        // Ignore revocation network errors
      }
    }

    const sealedRecord = readSealedRefreshRecord();
    if (sealedRecord) {
      void revokeViaProxy({
        proxyUrl: sealedRecord.proxyUrl,
        sealedRefreshToken: sealedRecord.sealedToken,
        clientId: sealedRecord.clientId,
      }).catch(() => {});
    }

    clearSealedRefreshRecord();
    clearPendingOAuthTx();
    resetProxyRefreshController();
    safeSessionStorageRemove('oauth_csrf_state');
    localStorage.removeItem('expense_google_token');
    localStorage.removeItem('expense_google_token_expires_at');
    localStorage.removeItem('expense_google_user');
    localStorage.removeItem('expense_mock_session');
    localStorage.removeItem('expense_google_projects');
    localStorage.removeItem('expense_active_project_id');
    setUser(null);
    setIsAuthenticated(false);
    setHasSealedRefreshToken(false);
    setIsOfflineSession(false);
    setIsRecoveringSession(false);
    setShowSessionExpiredModal(false);
    setIsLoading(false);
  };

  const toggleMockMode = (mock: boolean) => {
    if (!googleClientIdExists && !mock) {
      console.error("Cannot disable mock mode when Google Client ID is missing.");
      return;
    }
    setIsMockMode(mock);
    localStorage.setItem('pref_mock_mode', String(mock));
    logout(); // Log out current session when switching modes to prevent state pollution
  };

  return (
    <AuthContext.Provider value={{
      user,
      isAuthenticated,
      isLoading,
      isMockMode,
      googleClientIdExists,
      authPersistenceMode,
      hasSealedRefreshToken,
      isRecoveringSession,
      isOfflineSession,
      refreshAccessToken,
      login,
      loginAsMock,
      logout,
      toggleMockMode,
      showSessionExpiredModal,
      setShowSessionExpiredModal,
      authErrorToast,
      setAuthErrorToast
    }}>
      {children}
    </AuthContext.Provider>
  );
};

// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within an AuthProvider');
  return context;
};
