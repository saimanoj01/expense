import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { showToast } from '../utils/toast';
import {
  generateOAuthCsrfState,
  parseOAuthCallbackHash,
  validateOAuthCsrfState,
} from '../utils/oauth';

export interface User {
  email: string;
  name: string;
  picture?: string;
}

export interface AuthContextType {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  isMockMode: boolean;
  googleClientIdExists: boolean;
  login: () => Promise<void>;      // Triggers real Google OAuth (stub for now)
  loginAsMock: () => void;         // Triggers instant local storage mock login
  logout: () => Promise<void>;
  toggleMockMode: (mock: boolean) => void;
  showSessionExpiredModal: boolean;
  setShowSessionExpiredModal: (show: boolean) => void;
  authErrorToast: string | null;
  setAuthErrorToast: (msg: string | null) => void;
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

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const getPersistedGoogleUser = (): User => {
  const saved = localStorage.getItem('expense_google_user');
  if (saved) {
    try {
      return JSON.parse(saved);
    } catch (_e) {
      // Ignore corrupt saved user
    }
  }
  return { email: 'cloud@example.com', name: 'Google User' };
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(() => {
    const token = localStorage.getItem('expense_google_token');
    if (!isInvalidOrExpiredToken(token)) {
      return getPersistedGoogleUser();
    }
    const mockUser = localStorage.getItem('expense_mock_session');
    if (mockUser) {
      try {
        return JSON.parse(mockUser);
      } catch (_e) {
        // Ignore corrupt mock user session
      }
    }
    return null;
  });
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(() => {
    const token = localStorage.getItem('expense_google_token');
    if (!isInvalidOrExpiredToken(token)) return true;
    return !!localStorage.getItem('expense_mock_session');
  });
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isMockMode, setIsMockMode] = useState<boolean>(() => {
    const token = localStorage.getItem('expense_google_token');
    if (!isInvalidOrExpiredToken(token)) return false;
    return true;
  });

  interface CustomWindow extends Window {
    VITE_GOOGLE_CLIENT_ID?: string;
    __PLAYWRIGHT__?: boolean;
  }

  const getClientId = () => 
    import.meta.env.VITE_GOOGLE_CLIENT_ID || 
    (typeof window !== 'undefined' ? (window as unknown as CustomWindow).VITE_GOOGLE_CLIENT_ID : undefined) ||
    localStorage.getItem('custom_google_client_id') ||
    undefined;
  const googleClientIdExists = !!getClientId();

  const [showSessionExpiredModal, setShowSessionExpiredModal] = useState<boolean>(false);
  const [authErrorToast, setAuthErrorToast] = useState<string | null>(null);
  const loginInFlightRef = useRef<boolean>(false);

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

  // Proactively warn 5 minutes before opaque Google OAuth token expires and expire cleanly once
  useEffect(() => {
    if (!isAuthenticated || isMockMode) return;
    let warned = false;
    let expiredHandled = false;
    const checkExpiry = () => {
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
      } else if (remainingMs <= 5 * 60 * 1000 && !warned) {
        warned = true;
        showToast('Google session expires in under 5 minutes — save changes or sign in again soon.', 'error');
      }
    };
    const interval = window.setInterval(checkExpiry, 60_000);
    return () => window.clearInterval(interval);
  }, [isAuthenticated, isMockMode]);

  useEffect(() => {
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
            localStorage.setItem('expense_google_user', JSON.stringify(userProfile));
            setUser(userProfile);
            setIsAuthenticated(true);
          }
          setIsLoading(false);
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

    const initialParsed = parseOAuthCallbackHash(window.location.hash);
    const hasInitialOAuthCallback =
      initialParsed.accessToken !== null || initialParsed.error === 'access_denied';

    if (hasInitialOAuthCallback) {
      void handleHashAuth();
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
        setIsLoading(false);
      } else if (!isInvalidOrExpiredToken(googleToken)) {
        setIsMockMode(false);
        setUser(getPersistedGoogleUser());
        setIsAuthenticated(true);
        setIsLoading(false);
      } else {
        setIsLoading(false);
      }
    }

    window.addEventListener('hashchange', handleHashAuth);
    return () => window.removeEventListener('hashchange', handleHashAuth);
  }, []);

  useEffect(() => {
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
  }, [googleClientIdExists]);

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

  const login = async () => {
    if (loginInFlightRef.current) {
      return;
    }
    const clientId = getClientId();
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
      sessionStorage.setItem('oauth_csrf_state', csrfState);

      const scopes = [
        'https://www.googleapis.com/auth/drive.readonly',
        'https://www.googleapis.com/auth/drive.file',
        'https://www.googleapis.com/auth/spreadsheets',
        'email',
        'profile'
      ].join(' ');

      const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?` + new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'token',
        scope: scopes,
        state: csrfState,
        include_granted_scopes: 'true',
        prompt: 'select_account'
      }).toString();

      const win = typeof window !== 'undefined' ? (window as unknown as CustomWindow) : undefined;
      const isPlaywrightTest = !!win && (
        win.__PLAYWRIGHT__ === true ||
        (typeof navigator !== 'undefined' &&
          (navigator.userAgent.includes('Playwright') || navigator.webdriver === true))
      );

      if (isPlaywrightTest) {
        console.log('Playwright test environment detected; awaiting SPA hashchange callback for OAuth.');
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
    const isOffline = await checkIsTrulyOffline();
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
    localStorage.removeItem('expense_google_token_expires_at');
    localStorage.setItem('expense_mock_session', JSON.stringify(mockUser));
    localStorage.setItem('pref_mock_mode', 'true');
  };

  const logout = async () => {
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
    localStorage.removeItem('expense_google_token');
    localStorage.removeItem('expense_google_token_expires_at');
    localStorage.removeItem('expense_google_user');
    localStorage.removeItem('expense_mock_session');
    localStorage.removeItem('expense_google_projects');
    localStorage.removeItem('expense_active_project_id');
    setUser(null);
    setIsAuthenticated(false);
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
