import { parseOAuthCallbackSearch } from './oauth.ts';

/**
 * Persistent PWA OAuth 2.0 PKCE + Stateless Refresh Proxy client utilities for Nidhi.
 *
 * Pure, erasable TypeScript with zero React imports and zero `import.meta` references
 * so PKCE generation, auth URL building, dual-storage pending OAuth transaction recovery,
 * sealed refresh record scoping, proxy wire calls, error classification, and single-flight
 * refresh deduplication + transient backoff are directly unit-testable in Node 22.
 */

export const SEALED_REFRESH_STORAGE_KEY = 'expense_google_sealed_refresh_v1';
export const PENDING_OAUTH_TX_STORAGE_KEY = 'expense_oauth_pending_tx_v1';
export const AUTH_PROXY_URL_STORAGE_KEY = 'expense_google_auth_proxy_url';

/** Pending OAuth transactions expire strictly after 10 minutes (bounds localStorage CSRF fallback). */
export const OAUTH_PENDING_TX_TTL_MS = 10 * 60 * 1000;
/** Default network timeout for Worker `/exchange` and `/refresh` calls. */
export const OAUTH_PROXY_TIMEOUT_MS = 12_000;
/** Default network timeout for best-effort Worker `/revoke` calls. */
export const OAUTH_REVOKE_TIMEOUT_MS = 5_000;
/** Default initial exponential backoff delay after a transient refresh failure. */
export const DEFAULT_REFRESH_BACKOFF_BASE_MS = 1_000;
/** Default maximum exponential backoff delay after repeated transient refresh failures. */
export const DEFAULT_REFRESH_BACKOFF_MAX_MS = 30_000;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type OAuthFlowMode = 'pkce' | 'implicit';

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
}

export interface PendingOAuthTx {
  state: string;
  codeVerifier?: string;
  redirectUri: string;
  returnHash?: string;
  createdAt: number;
  mode: OAuthFlowMode;
}

export interface SealedRefreshRecord {
  v: 1;
  sealedToken: string;
  clientId: string;
  proxyUrl: string;
  email?: string;
  updatedAt: number;
}

export interface ResolveAuthProxyUrlOptions {
  envUrl?: string | null;
  windowUrl?: string | null;
  storage?: Pick<StorageLike, 'getItem'> | null;
}

export interface PendingOAuthTxStorageOptions {
  now?: number;
  sessionStorage?: StorageLike | null;
  localStorage?: StorageLike | null;
}

export interface BuildGoogleAuthUrlOptions {
  mode: OAuthFlowMode;
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge?: string;
  loginHint?: string;
  forceAccountSelect?: boolean;
  includeGrantedScopes?: boolean;
}

export type OAuthProxyPermanentErrorCode =
  | 'revoked'
  | 'invalid_grant'
  | 'invalid_sealed_token'
  | 'unauthorized_client'
  | 'account_mismatch'
  | 'client_id_mismatch'
  | 'missing_refresh_token'
  | 'origin_not_allowed'
  | 'invalid_proxy_url'
  | 'invalid_request'
  | 'exchange_failed';

export type OAuthProxyTransientErrorCode =
  | 'network_error'
  | 'timeout'
  | 'server_error'
  | 'rate_limited'
  | 'offline'
  | 'invalid_response';

export type OAuthProxyErrorCode =
  | OAuthProxyPermanentErrorCode
  | OAuthProxyTransientErrorCode;

export type OAuthProxyErrorKind = 'permanent' | 'transient';

const PERMANENT_ERROR_CODES = new Set<string>([
  'revoked',
  'invalid_grant',
  'invalid_sealed_token',
  'unauthorized_client',
  'account_mismatch',
  'client_id_mismatch',
  'missing_refresh_token',
  'origin_not_allowed',
  'invalid_proxy_url',
  'invalid_request',
  'exchange_failed',
]);

const TRANSIENT_ERROR_CODES = new Set<string>([
  'network_error',
  'timeout',
  'server_error',
  'rate_limited',
  'offline',
  'invalid_response',
]);

export function classifyOAuthProxyErrorCode(code: OAuthProxyErrorCode): OAuthProxyErrorKind {
  return PERMANENT_ERROR_CODES.has(code) ? 'permanent' : 'transient';
}

export class OAuthProxyError extends Error {
  readonly code: OAuthProxyErrorCode;
  readonly kind: OAuthProxyErrorKind;
  readonly status?: number;
  readonly detail?: string;

  constructor(
    code: OAuthProxyErrorCode,
    message: string,
    options: { status?: number; detail?: string; cause?: unknown } = {}
  ) {
    super(message);
    this.name = 'OAuthProxyError';
    this.code = code;
    this.kind = classifyOAuthProxyErrorCode(code);
    this.status = options.status;
    this.detail = options.detail;
    if (options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }

  get isPermanent(): boolean {
    return this.kind === 'permanent';
  }

  get isTransient(): boolean {
    return this.kind === 'transient';
  }
}

export function isPermanentAuthError(errOrResult: unknown): boolean {
  if (errOrResult instanceof OAuthProxyError) {
    return errOrResult.isPermanent;
  }
  if (typeof errOrResult === 'string') {
    return PERMANENT_ERROR_CODES.has(errOrResult);
  }
  if (errOrResult && typeof errOrResult === 'object') {
    const obj = errOrResult as Record<string, unknown>;
    if (obj.ok === false) {
      if (obj.error instanceof OAuthProxyError) return obj.error.isPermanent;
      if (typeof obj.reason === 'string') return PERMANENT_ERROR_CODES.has(obj.reason);
    }
    if (typeof obj.code === 'string' && PERMANENT_ERROR_CODES.has(obj.code)) {
      return true;
    }
  }
  return false;
}

export function isTransientAuthError(errOrResult: unknown): boolean {
  if (errOrResult instanceof OAuthProxyError) {
    return errOrResult.isTransient;
  }
  if (typeof errOrResult === 'string') {
    return TRANSIENT_ERROR_CODES.has(errOrResult);
  }
  if (errOrResult && typeof errOrResult === 'object') {
    const obj = errOrResult as Record<string, unknown>;
    if (obj.ok === false) {
      if (obj.error instanceof OAuthProxyError) return obj.error.isTransient;
      if (typeof obj.reason === 'string') return TRANSIENT_ERROR_CODES.has(obj.reason);
    }
    if (typeof obj.code === 'string' && TRANSIENT_ERROR_CODES.has(obj.code)) {
      return true;
    }
  }
  return false;
}

export type EmailVerificationOutcome = 'match' | 'mismatch' | 'error';

export interface ProxyErrorResult {
  ok: false;
  reason: OAuthProxyErrorCode;
  kind: OAuthProxyErrorKind;
  isPermanent: boolean;
  isTransient: boolean;
  detail?: string;
  status?: number;
  error: OAuthProxyError;
  throttled?: boolean;
  retryAfterMs?: number;
}

export interface ProxyExchangeRequest {
  proxyUrl: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  timeoutMs?: number;
}

export type ProxyExchangeResult =
  | {
      ok: true;
      accessToken: string;
      expiresIn: number | null;
      expiresAt: number | null;
      tokenType: string;
      scope?: string;
      sealedRefreshToken: string;
    }
  | ProxyErrorResult;

export interface ProxyRefreshRequest {
  proxyUrl: string;
  clientId: string;
  sealedRefreshToken: string;
  expectedEmail?: string;
  timeoutMs?: number;
  /** Bypass exponential backoff (e.g., on explicit user retry or browser `online` event). */
  force?: boolean;
}

export type ProxyRefreshResult =
  | {
      ok: true;
      accessToken: string;
      expiresIn: number | null;
      expiresAt: number | null;
      tokenType: string;
      scope?: string;
      rotatedSealedRefreshToken?: string;
    }
  | ProxyErrorResult;

export interface ProxyRevokeRequest {
  proxyUrl: string;
  sealedRefreshToken: string;
  clientId: string;
  timeoutMs?: number;
}

export interface ProxyClientDeps {
  fetch?: typeof fetch;
  now?: () => number;
  isOnline?: () => boolean;
}

export interface ProxyRefreshDeps extends ProxyClientDeps {
  verifyTokenEmail?: (
    accessToken: string,
    expectedEmail: string,
    timeoutMs?: number
  ) => Promise<EmailVerificationOutcome>;
}

export interface ProxyRefreshControllerDeps extends ProxyRefreshDeps {
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

export interface ProxyRefreshController {
  requestAccessToken: (req: ProxyRefreshRequest) => Promise<ProxyRefreshResult>;
  refresh: (req: ProxyRefreshRequest) => Promise<ProxyRefreshResult>;
  resetBackoff: () => void;
  reset: () => void;
}

function getDefaultStorage(kind: 'local' | 'session'): StorageLike | null {
  try {
    if (kind === 'local') {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    }
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function makeErrorResult(
  code: OAuthProxyErrorCode,
  message: string,
  options: { status?: number; detail?: string; cause?: unknown } = {}
): ProxyErrorResult {
  const error = new OAuthProxyError(code, message, options);
  return {
    ok: false,
    reason: error.code,
    kind: error.kind,
    isPermanent: error.isPermanent,
    isTransient: error.isTransient,
    ...(error.detail !== undefined ? { detail: error.detail } : {}),
    ...(error.status !== undefined ? { status: error.status } : {}),
    error,
  };
}

function parsePositiveSeconds(expiresIn: unknown): number | null {
  if (expiresIn === null || expiresIn === undefined || expiresIn === '') return null;
  const seconds = typeof expiresIn === 'number' ? expiresIn : Number(String(expiresIn).trim());
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return seconds;
}

/**
 * Converts OAuth `expires_in` (seconds, numeric or numeric string) into an absolute
 * epoch timestamp in milliseconds, or `null` when absent/invalid.
 */
export function computeExpiresAt(expiresIn: unknown, now: number = Date.now()): number | null {
  const seconds = parsePositiveSeconds(expiresIn);
  if (seconds === null) return null;
  return now + Math.round(seconds * 1000);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Validates and normalizes an Auth Proxy base URL.
 * Accepts `https://...` and local dev/E2E `http://localhost`, `http://127.0.0.1`,
 * or `http://[::1]`. Rejects embedded credentials, query strings, hash fragments,
 * and non-HTTP(S) schemes. Strips trailing slashes.
 */
export function normalizeAuthProxyUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }

  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]');

  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    return null;
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Resolves the active Auth Proxy URL with deterministic override precedence:
 * 1. `localStorage` override (`AUTH_PROXY_URL_STORAGE_KEY`) — used by Playwright E2E & dev overrides
 * 2. `windowUrl` (e.g. `window.VITE_GOOGLE_AUTH_PROXY_URL`)
 * 3. `envUrl` (e.g. `import.meta.env.VITE_GOOGLE_AUTH_PROXY_URL` passed by caller)
 */
export function resolveAuthProxyUrl(options: ResolveAuthProxyUrlOptions = {}): string | null {
  const storage =
    options.storage !== undefined ? options.storage : getDefaultStorage('local');

  if (storage) {
    try {
      const storedRaw = storage.getItem(AUTH_PROXY_URL_STORAGE_KEY);
      const fromStorage = normalizeAuthProxyUrl(storedRaw);
      if (fromStorage) return fromStorage;
    } catch {
      // Ignore storage access errors
    }
  }

  const fromWindow = normalizeAuthProxyUrl(options.windowUrl);
  if (fromWindow) return fromWindow;

  return normalizeAuthProxyUrl(options.envUrl);
}

/**
 * Generates an RFC 7636 PKCE verifier (86 base64url chars from 64 random bytes)
 * and its S256 challenge via Web Crypto SHA-256.
 * Returns `null` if Web Crypto subtle digest is unavailable.
 */
export async function generatePkcePair(): Promise<PkcePair | null> {
  if (
    typeof crypto === 'undefined' ||
    typeof crypto.getRandomValues !== 'function' ||
    !crypto.subtle ||
    typeof crypto.subtle.digest !== 'function'
  ) {
    return null;
  }
  try {
    const randomBytes = new Uint8Array(64);
    crypto.getRandomValues(randomBytes);
    const codeVerifier = bytesToBase64Url(randomBytes);
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(codeVerifier)
    );
    const codeChallenge = bytesToBase64Url(new Uint8Array(digest));
    return { codeVerifier, codeChallenge };
  } catch {
    return null;
  }
}

function parsePendingOAuthTxRaw(raw: string, now: number): PendingOAuthTx | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PendingOAuthTx>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.state !== 'string' ||
      !parsed.state.trim() ||
      typeof parsed.redirectUri !== 'string' ||
      !parsed.redirectUri.trim() ||
      (parsed.mode !== 'pkce' && parsed.mode !== 'implicit') ||
      typeof parsed.createdAt !== 'number' ||
      !Number.isFinite(parsed.createdAt)
    ) {
      return null;
    }

    if (now - parsed.createdAt > OAUTH_PENDING_TX_TTL_MS || parsed.createdAt > now + 60_000) {
      return null;
    }

    const codeVerifier =
      typeof parsed.codeVerifier === 'string' && parsed.codeVerifier.trim()
        ? parsed.codeVerifier.trim()
        : undefined;

    if (parsed.mode === 'pkce' && !codeVerifier) {
      return null;
    }

    const returnHash =
      typeof parsed.returnHash === 'string' && parsed.returnHash.trim()
        ? parsed.returnHash
        : undefined;

    return {
      state: parsed.state.trim(),
      ...(codeVerifier !== undefined ? { codeVerifier } : {}),
      redirectUri: parsed.redirectUri.trim(),
      ...(returnHash !== undefined ? { returnHash } : {}),
      createdAt: parsed.createdAt,
      mode: parsed.mode,
    };
  } catch {
    return null;
  }
}

function removeFromStorage(storage: Pick<StorageLike, 'removeItem'> | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Persists a pending OAuth transaction in BOTH `sessionStorage` and `localStorage`
 * so Android Custom Tab / PWA handoffs that drop `sessionStorage` can still recover
 * within the strict 10-minute TTL.
 */
export function savePendingOAuthTx(
  tx: PendingOAuthTx,
  storages?: Pick<PendingOAuthTxStorageOptions, 'sessionStorage' | 'localStorage'>
): void {
  const sessionStore =
    storages?.sessionStorage !== undefined
      ? storages.sessionStorage
      : getDefaultStorage('session');
  const localStore =
    storages?.localStorage !== undefined
      ? storages.localStorage
      : getDefaultStorage('local');

  const serialized = JSON.stringify({
    state: tx.state.trim(),
    ...(tx.codeVerifier !== undefined && tx.codeVerifier.trim()
      ? { codeVerifier: tx.codeVerifier.trim() }
      : {}),
    redirectUri: tx.redirectUri.trim(),
    ...(tx.returnHash ? { returnHash: tx.returnHash } : {}),
    createdAt: tx.createdAt,
    mode: tx.mode,
  });

  if (sessionStore) {
    try {
      sessionStore.setItem(PENDING_OAUTH_TX_STORAGE_KEY, serialized);
    } catch {
      // Ignore storage quota / private mode errors
    }
  }

  if (localStore) {
    try {
      localStore.setItem(PENDING_OAUTH_TX_STORAGE_KEY, serialized);
    } catch {
      // Ignore storage quota / private mode errors
    }
  }
}

/**
 * Clears the pending OAuth transaction from BOTH `sessionStorage` and `localStorage`.
 */
export function clearPendingOAuthTx(
  storages?: Pick<PendingOAuthTxStorageOptions, 'sessionStorage' | 'localStorage'>
): void {
  const sessionStore =
    storages?.sessionStorage !== undefined
      ? storages.sessionStorage
      : getDefaultStorage('session');
  const localStore =
    storages?.localStorage !== undefined
      ? storages.localStorage
      : getDefaultStorage('local');

  removeFromStorage(sessionStore, PENDING_OAUTH_TX_STORAGE_KEY);
  removeFromStorage(localStore, PENDING_OAUTH_TX_STORAGE_KEY);
}

/**
 * Reads the pending OAuth transaction from `sessionStorage`, falling back to `localStorage`
 * if `sessionStorage` was cleared across an Android Custom Tab / PWA transition.
 * Discards and removes expired (> 10 min) or corrupt entries from storage.
 */
export function readPendingOAuthTx(
  options: PendingOAuthTxStorageOptions = {}
): PendingOAuthTx | null {
  const now = options.now ?? Date.now();
  const sessionStore =
    options.sessionStorage !== undefined
      ? options.sessionStorage
      : getDefaultStorage('session');
  const localStore =
    options.localStorage !== undefined
      ? options.localStorage
      : getDefaultStorage('local');

  const tryRead = (store: StorageLike | null): PendingOAuthTx | null => {
    if (!store) return null;
    let raw: string | null = null;
    try {
      raw = store.getItem(PENDING_OAUTH_TX_STORAGE_KEY);
    } catch {
      return null;
    }
    if (!raw) return null;
    const parsed = parsePendingOAuthTxRaw(raw, now);
    if (!parsed) {
      removeFromStorage(store, PENDING_OAUTH_TX_STORAGE_KEY);
      return null;
    }
    return parsed;
  };

  const fromSession = tryRead(sessionStore);
  if (fromSession) {
    return fromSession;
  }

  return tryRead(localStore);
}

/**
 * Synchronously reads AND removes the pending OAuth transaction from BOTH `sessionStorage`
 * and `localStorage`. Call this before any `await` (e.g. `/exchange`) so React 18 StrictMode
 * double-invocations cannot replay a single-use authorization code.
 */
export function consumePendingOAuthTx(
  options: PendingOAuthTxStorageOptions = {}
): PendingOAuthTx | null {
  const tx = readPendingOAuthTx(options);
  clearPendingOAuthTx({
    sessionStorage: options.sessionStorage,
    localStorage: options.localStorage,
  });
  return tx;
}

/**
 * Reads and validates the stored sealed refresh token record (`v: 1`).
 * Removes corrupt or incompatible records if the storage supports `removeItem`.
 */
export function readSealedRefreshRecord(
  storage?: (Pick<StorageLike, 'getItem'> & Partial<Pick<StorageLike, 'removeItem'>>) | null
): SealedRefreshRecord | null {
  const store = storage !== undefined ? storage : getDefaultStorage('local');
  if (!store) return null;

  let raw: string | null = null;
  try {
    raw = store.getItem(SEALED_REFRESH_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<SealedRefreshRecord>;
    const normalizedProxy = normalizeAuthProxyUrl(parsed?.proxyUrl);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.v !== 1 ||
      typeof parsed.sealedToken !== 'string' ||
      !parsed.sealedToken.trim() ||
      typeof parsed.clientId !== 'string' ||
      !parsed.clientId.trim() ||
      !normalizedProxy ||
      typeof parsed.updatedAt !== 'number' ||
      !Number.isFinite(parsed.updatedAt) ||
      parsed.updatedAt < 0
    ) {
      try {
        store.removeItem?.(SEALED_REFRESH_STORAGE_KEY);
      } catch {
        // Ignore cleanup error
      }
      return null;
    }

    const email =
      typeof parsed.email === 'string' && parsed.email.trim()
        ? parsed.email.trim()
        : undefined;

    return {
      v: 1,
      sealedToken: parsed.sealedToken.trim(),
      clientId: parsed.clientId.trim(),
      proxyUrl: normalizedProxy,
      ...(email !== undefined ? { email } : {}),
      updatedAt: parsed.updatedAt,
    };
  } catch {
    try {
      store.removeItem?.(SEALED_REFRESH_STORAGE_KEY);
    } catch {
      // Ignore cleanup error
    }
    return null;
  }
}

/**
 * Persists a validated `v: 1` sealed refresh token record bound to `clientId`, normalized
 * `proxyUrl`, and optional account `email`.
 */
export function saveSealedRefreshRecord(
  record: {
    sealedToken: string;
    clientId: string;
    proxyUrl: string;
    email?: string;
    updatedAt?: number;
  },
  storage?: Pick<StorageLike, 'setItem'> | null
): SealedRefreshRecord | null {
  const normalizedProxy = normalizeAuthProxyUrl(record.proxyUrl);
  const sealedToken = typeof record.sealedToken === 'string' ? record.sealedToken.trim() : '';
  const clientId = typeof record.clientId === 'string' ? record.clientId.trim() : '';
  const updatedAt =
    typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) && record.updatedAt >= 0
      ? record.updatedAt
      : Date.now();
  const email =
    typeof record.email === 'string' && record.email.trim() ? record.email.trim() : undefined;

  if (!normalizedProxy || !sealedToken || !clientId) {
    return null;
  }

  const normalizedRecord: SealedRefreshRecord = {
    v: 1,
    sealedToken,
    clientId,
    proxyUrl: normalizedProxy,
    ...(email !== undefined ? { email } : {}),
    updatedAt,
  };

  const store = storage !== undefined ? storage : getDefaultStorage('local');
  if (store) {
    try {
      store.setItem(SEALED_REFRESH_STORAGE_KEY, JSON.stringify(normalizedRecord));
    } catch {
      return null;
    }
  }
  return normalizedRecord;
}

export function clearSealedRefreshRecord(
  storage?: Pick<StorageLike, 'removeItem'> | null
): void {
  const store = storage !== undefined ? storage : getDefaultStorage('local');
  removeFromStorage(store, SEALED_REFRESH_STORAGE_KEY);
}

/**
 * Returns the stored sealed refresh record only when it matches the active `clientId`,
 * normalized `proxyUrl`, and (when `expectedEmail` is provided) case-insensitive `email`.
 * Mismatched records are ignored (and removed when `invalidateOnMismatch` is true).
 */
export function getMatchingSealedRefreshRecord(opts: {
  clientId?: string | null;
  proxyUrl?: string | null;
  expectedEmail?: string | null;
  storage?: StorageLike | null;
  invalidateOnMismatch?: boolean;
}): SealedRefreshRecord | null {
  const clientId = (opts.clientId || '').trim();
  const proxyUrl = normalizeAuthProxyUrl(opts.proxyUrl);
  if (!clientId || !proxyUrl) return null;

  const store = opts.storage !== undefined ? opts.storage : getDefaultStorage('local');
  const record = readSealedRefreshRecord(store);
  if (!record) return null;

  const expected = (opts.expectedEmail || '').trim().toLowerCase();
  const emailMatches =
    !expected || (typeof record.email === 'string' && record.email.trim().toLowerCase() === expected);

  if (record.clientId !== clientId || record.proxyUrl !== proxyUrl || !emailMatches) {
    if (opts.invalidateOnMismatch) {
      clearSealedRefreshRecord(store);
    }
    return null;
  }

  return record;
}

const OAUTH_SEARCH_PARAMS = [
  'code',
  'state',
  'scope',
  'authuser',
  'prompt',
  'hd',
  'error',
  'error_description',
  'error_uri',
  'iss',
  'session_state',
];

export function isOAuthCodeCallbackSearch(search: string): boolean {
  const parsed = parseOAuthCallbackSearch(search);
  return parsed.code !== null || parsed.error !== null;
}

/**
 * Removes OAuth callback query parameters from a `window.location.search` string while
 * preserving any unrelated query parameters.
 */
export function stripOAuthSearchParams(search: string): string {
  if (!search) return '';
  const query = search.startsWith('?') ? search.slice(1) : search;
  if (!query) return '';
  const params = new URLSearchParams(query);
  for (const key of OAUTH_SEARCH_PARAMS) {
    params.delete(key);
  }
  const next = params.toString();
  return next ? `?${next}` : '';
}

/**
 * Scrubs OAuth callback query parameters from the current browser URL while preserving
 * `pathname`, unrelated query parameters, and `hash`.
 */
export function clearOAuthSearchParams(): void {
  if (typeof window === 'undefined' || !window.location.search) return;
  try {
    const nextSearch = stripOAuthSearchParams(window.location.search);
    if (nextSearch === window.location.search) return;
    const nextUrl =
      window.location.pathname + nextSearch + (window.location.hash || '');
    window.history.replaceState(null, '', nextUrl);
  } catch {
    // Ignore restricted History API errors
  }
}

/**
 * Builds the Google OAuth 2.0 authorization URL.
 * - `pkce`: sends `response_type=code`, `code_challenge`, `code_challenge_method=S256`,
 *   `access_type=offline`, `include_granted_scopes=true`, and `prompt=consent`
 *   (or `select_account consent` when `forceAccountSelect` is true) so existing
 *   implicit-flow users receive a fresh `refresh_token`.
 * - `implicit`: preserves `response_type=token`, `include_granted_scopes=true`, and
 *   uses `login_hint` without `prompt=select_account` during same-account reconnects,
 *   or `prompt=select_account` for fresh logins / account switches.
 */
export function buildGoogleAuthUrl(opts: BuildGoogleAuthUrlOptions): string {
  const hint = (opts.loginHint || '').trim();
  const useHint = Boolean(hint) && !opts.forceAccountSelect;
  const includeGranted = opts.includeGrantedScopes !== false;

  if (opts.mode === 'pkce') {
    const codeChallenge = (opts.codeChallenge || '').trim();
    if (!codeChallenge) {
      throw new Error('PKCE mode requires a non-empty codeChallenge');
    }

    const params = new URLSearchParams({
      client_id: opts.clientId,
      redirect_uri: opts.redirectUri,
      response_type: 'code',
      scope: opts.scope,
      state: opts.state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: opts.forceAccountSelect ? 'select_account consent' : 'consent',
    });
    if (includeGranted) {
      params.set('include_granted_scopes', 'true');
    }
    if (useHint) {
      params.set('login_hint', hint);
    }
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'token',
    scope: opts.scope,
    state: opts.state,
  });
  if (includeGranted) {
    params.set('include_granted_scopes', 'true');
  }
  if (useHint) {
    params.set('login_hint', hint);
  } else {
    params.set('prompt', 'select_account');
  }
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function verifyProxyTokenEmail(
  accessToken: string,
  expectedEmail: string,
  timeoutMs: number = OAUTH_PROXY_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch
): Promise<EmailVerificationOutcome> {
  const expected = expectedEmail.trim().toLowerCase();
  if (!expected) return 'match';
  if (typeof fetchImpl !== 'function') return 'error';

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const effectiveTimeout = Math.max(50, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | null = null;

  const timeoutPromise = new Promise<EmailVerificationOutcome>((resolve) => {
    timer = setTimeout(() => {
      try {
        controller?.abort();
      } catch {
        // Ignore abort errors
      }
      resolve('error');
    }, effectiveTimeout);
  });

  const fetchPromise = (async (): Promise<EmailVerificationOutcome> => {
    try {
      const res = await fetchImpl('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res.ok) return 'error';
      const info = (await res.json()) as { email?: unknown };
      if (typeof info?.email === 'string' && info.email.trim()) {
        return info.email.trim().toLowerCase() === expected ? 'match' : 'mismatch';
      }
      return 'error';
    } catch {
      return 'error';
    }
  })();

  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  isOnline?: () => boolean
): Promise<
  | { ok: true; status: number; data: Record<string, unknown> }
  | { ok: false; reason: 'timeout' | 'offline' | 'network_error'; detail?: string; cause?: unknown }
> {
  if (isOnline && !isOnline()) {
    return { ok: false, reason: 'offline', detail: 'Device is offline' };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const effectiveTimeout = Math.max(50, timeoutMs);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const timeoutPromise = new Promise<{
    ok: false;
    reason: 'timeout';
    detail: string;
  }>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        controller?.abort();
      } catch {
        // Ignore abort errors
      }
      resolve({
        ok: false,
        reason: 'timeout',
        detail: `OAuth proxy request timed out after ${effectiveTimeout}ms`,
      });
    }, effectiveTimeout);
  });

  const fetchPromise = (async (): Promise<
    | { ok: true; status: number; data: Record<string, unknown> }
    | { ok: false; reason: 'timeout' | 'offline' | 'network_error'; detail?: string; cause?: unknown }
  > => {
    try {
      const res = await fetchImpl(url, {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
      });
      let data: Record<string, unknown> = {};
      try {
        const parsed = (await res.json()) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        data = {};
      }
      return { ok: true, status: res.status, data };
    } catch (err) {
      if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
        return {
          ok: false,
          reason: 'timeout',
          detail: err instanceof Error ? err.message : 'Request timed out',
          cause: err,
        };
      }
      const browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
      if (browserOffline) {
        return {
          ok: false,
          reason: 'offline',
          detail: err instanceof Error ? err.message : 'Device is offline',
          cause: err,
        };
      }
      return {
        ok: false,
        reason: 'network_error',
        detail: err instanceof Error ? err.message : 'Network error',
        cause: err,
      };
    }
  })();

  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function classifyProxyHttpError(
  endpoint: 'exchange' | 'refresh',
  status: number,
  data: Record<string, unknown>
): ProxyErrorResult {
  const errCode = typeof data.error === 'string' ? data.error.trim() : '';
  const detail =
    typeof data.error_description === 'string' && data.error_description.trim()
      ? data.error_description.trim()
      : errCode || `HTTP ${status}`;

  if (status === 429 || errCode === 'rate_limited') {
    return makeErrorResult('rate_limited', `OAuth proxy rate limited: ${detail}`, {
      status,
      detail,
    });
  }

  if (errCode === 'client_id_mismatch') {
    return makeErrorResult('client_id_mismatch', `OAuth client ID mismatch: ${detail}`, {
      status,
      detail,
    });
  }

  if (status === 403 || errCode === 'origin_not_allowed') {
    return makeErrorResult('origin_not_allowed', `OAuth proxy origin rejected: ${detail}`, {
      status,
      detail,
    });
  }

  if (status >= 500 || data.transient === true || errCode === 'upstream_error') {
    return makeErrorResult('server_error', `OAuth proxy server error: ${detail}`, {
      status,
      detail,
    });
  }

  if (errCode === 'invalid_sealed_token') {
    return makeErrorResult('invalid_sealed_token', `Sealed refresh token invalid: ${detail}`, {
      status,
      detail,
    });
  }

  if (errCode === 'invalid_grant') {
    return makeErrorResult('invalid_grant', `OAuth grant invalid or revoked: ${detail}`, {
      status,
      detail,
    });
  }

  if (errCode === 'unauthorized_client') {
    return makeErrorResult('unauthorized_client', `OAuth client unauthorized: ${detail}`, {
      status,
      detail,
    });
  }

  if (status === 401 || data.revoked === true) {
    return makeErrorResult('revoked', `OAuth refresh token revoked: ${detail}`, {
      status,
      detail,
    });
  }

  if (
    errCode === 'invalid_code' ||
    errCode === 'invalid_code_verifier' ||
    errCode === 'invalid_redirect_uri' ||
    errCode === 'invalid_json' ||
    errCode === 'payload_too_large'
  ) {
    return makeErrorResult('invalid_request', `Invalid OAuth proxy request: ${detail}`, {
      status,
      detail,
    });
  }

  if (endpoint === 'exchange') {
    return makeErrorResult('exchange_failed', `OAuth code exchange failed: ${detail}`, {
      status,
      detail,
    });
  }

  return makeErrorResult('invalid_request', `OAuth refresh rejected: ${detail}`, {
    status,
    detail,
  });
}

/**
 * Exchanges a Google OAuth authorization code + PKCE verifier via the stateless Auth Proxy
 * Worker (`POST /exchange`).
 *
 * Treats a missing `sealed_refresh_token` in a 200 response as a permanent
 * `missing_refresh_token` error so users cannot silently land in a non-persistent session.
 */
export async function exchangeCodeViaProxy(
  req: ProxyExchangeRequest,
  deps: ProxyClientDeps = {}
): Promise<ProxyExchangeResult> {
  const fetchImpl = deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const nowFn = deps.now ?? (() => Date.now());
  const baseUrl = normalizeAuthProxyUrl(req.proxyUrl);
  if (!baseUrl) {
    return makeErrorResult('invalid_proxy_url', 'Invalid auth proxy URL', {
      detail: 'Invalid auth proxy URL',
    });
  }

  const res = await fetchJsonWithTimeout(
    `${baseUrl}/exchange`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: req.code,
        codeVerifier: req.codeVerifier,
        redirectUri: req.redirectUri,
        clientId: req.clientId,
      }),
    },
    req.timeoutMs ?? OAUTH_PROXY_TIMEOUT_MS,
    fetchImpl,
    deps.isOnline
  );

  if (!res.ok) {
    return makeErrorResult(
      res.reason,
      res.detail || `OAuth code exchange failed (${res.reason})`,
      { detail: res.detail, cause: res.cause }
    );
  }

  if (res.status < 200 || res.status >= 300) {
    return classifyProxyHttpError('exchange', res.status, res.data);
  }

  const accessToken =
    typeof res.data.access_token === 'string' ? res.data.access_token.trim() : '';
  if (!accessToken) {
    return makeErrorResult('invalid_response', 'Auth proxy response missing access_token', {
      status: res.status,
      detail: 'Missing access_token',
    });
  }

  const sealedRefreshToken =
    typeof res.data.sealed_refresh_token === 'string'
      ? res.data.sealed_refresh_token.trim()
      : '';
  if (!sealedRefreshToken) {
    return makeErrorResult(
      'missing_refresh_token',
      'Auth proxy response missing sealed_refresh_token; consent re-authorization required',
      {
        status: res.status,
        detail: 'Missing sealed_refresh_token',
      }
    );
  }

  const now = nowFn();
  const expiresIn = parsePositiveSeconds(res.data.expires_in);
  const expiresAt = computeExpiresAt(res.data.expires_in, now);
  const tokenType =
    typeof res.data.token_type === 'string' && res.data.token_type.trim()
      ? res.data.token_type.trim()
      : 'Bearer';
  const scope =
    typeof res.data.scope === 'string' && res.data.scope.trim()
      ? res.data.scope.trim()
      : undefined;

  return {
    ok: true,
    accessToken,
    expiresIn,
    expiresAt,
    tokenType,
    ...(scope !== undefined ? { scope } : {}),
    sealedRefreshToken,
  };
}

/**
 * Mints a fresh Google access token via the stateless Auth Proxy Worker (`POST /refresh`),
 * handling optional refresh token rotation, optional fail-closed email verification, and
 * strict permanent vs transient error classification.
 */
export async function refreshViaProxy(
  req: ProxyRefreshRequest,
  deps: ProxyRefreshDeps = {}
): Promise<ProxyRefreshResult> {
  const fetchImpl = deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const nowFn = deps.now ?? (() => Date.now());
  const verifyEmail =
    deps.verifyTokenEmail ??
    ((tok: string, email: string, ms?: number) => verifyProxyTokenEmail(tok, email, ms, fetchImpl));

  const baseUrl = normalizeAuthProxyUrl(req.proxyUrl);
  if (!baseUrl) {
    return makeErrorResult('invalid_proxy_url', 'Invalid auth proxy URL', {
      detail: 'Invalid auth proxy URL',
    });
  }

  const sealedRefreshToken = req.sealedRefreshToken.trim();
  if (!sealedRefreshToken) {
    return makeErrorResult('invalid_sealed_token', 'Missing sealed refresh token', {
      detail: 'Missing sealedRefreshToken',
    });
  }

  const timeoutMs = Math.max(50, req.timeoutMs ?? OAUTH_PROXY_TIMEOUT_MS);

  const res = await fetchJsonWithTimeout(
    `${baseUrl}/refresh`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sealedRefreshToken,
        clientId: req.clientId,
      }),
    },
    timeoutMs,
    fetchImpl,
    deps.isOnline
  );

  if (!res.ok) {
    return makeErrorResult(
      res.reason,
      res.detail || `OAuth token refresh failed (${res.reason})`,
      { detail: res.detail, cause: res.cause }
    );
  }

  if (res.status < 200 || res.status >= 300) {
    return classifyProxyHttpError('refresh', res.status, res.data);
  }

  const accessToken =
    typeof res.data.access_token === 'string' ? res.data.access_token.trim() : '';
  if (!accessToken) {
    return makeErrorResult('invalid_response', 'Auth proxy refresh response missing access_token', {
      status: res.status,
      detail: 'Missing access_token',
    });
  }

  const now = nowFn();
  const expiresIn = parsePositiveSeconds(res.data.expires_in);
  const expiresAt = computeExpiresAt(res.data.expires_in, now);
  const tokenType =
    typeof res.data.token_type === 'string' && res.data.token_type.trim()
      ? res.data.token_type.trim()
      : 'Bearer';
  const scope =
    typeof res.data.scope === 'string' && res.data.scope.trim()
      ? res.data.scope.trim()
      : undefined;
  const rotatedSealedRefreshToken =
    typeof res.data.sealed_refresh_token === 'string' && res.data.sealed_refresh_token.trim()
      ? res.data.sealed_refresh_token.trim()
      : undefined;

  if (req.expectedEmail && req.expectedEmail.trim()) {
    const verified = await verifyEmail(accessToken, req.expectedEmail, timeoutMs);
    if (verified === 'mismatch') {
      return makeErrorResult(
        'account_mismatch',
        'Refreshed token belongs to a different Google account',
        { detail: 'account_mismatch' }
      );
    }
    if (verified === 'error') {
      return makeErrorResult(
        'network_error',
        'Failed to verify Google account email after refresh',
        { detail: 'userinfo_verify_failed' }
      );
    }
  }

  return {
    ok: true,
    accessToken,
    expiresIn,
    expiresAt,
    tokenType,
    ...(scope !== undefined ? { scope } : {}),
    ...(rotatedSealedRefreshToken !== undefined ? { rotatedSealedRefreshToken } : {}),
  };
}

/**
 * Best-effort revocation of a sealed refresh token via the Auth Proxy Worker (`POST /revoke`).
 * Never throws; returns `true` when the proxy responds with HTTP 2xx, `false` otherwise.
 */
export async function revokeViaProxy(
  req: ProxyRevokeRequest,
  deps: Pick<ProxyClientDeps, 'fetch' | 'isOnline'> = {}
): Promise<boolean> {
  const fetchImpl = deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const baseUrl = normalizeAuthProxyUrl(req.proxyUrl);
  const sealedRefreshToken = req.sealedRefreshToken.trim();
  if (!baseUrl || !sealedRefreshToken) {
    return false;
  }

  try {
    const res = await fetchJsonWithTimeout(
      `${baseUrl}/revoke`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sealedRefreshToken,
          clientId: req.clientId,
        }),
      },
      req.timeoutMs ?? OAUTH_REVOKE_TIMEOUT_MS,
      fetchImpl,
      deps.isOnline
    );
    return res.ok && res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}

interface RefreshBackoffState {
  consecutiveFailures: number;
  nextAllowedAt: number;
  lastResult: ProxyErrorResult;
}

/**
 * Creates a single-flight Auth Proxy token refresh controller with exponential backoff
 * on transient failures.
 *
 * - Concurrent callers for the same `(proxyUrl, clientId, expectedEmail, sealedRefreshToken)`
 *   share ONE in-flight `POST /refresh` request.
 * - Transient failures (`network_error`, `timeout`, `server_error`, `rate_limited`, `offline`,
 *   `invalid_response`) engage exponential backoff (`backoffBaseMs * 2^(n-1)`, capped at
 *   `backoffMaxMs`) so offline/flaky environments do not hammer the Worker.
 * - Permanent failures (`revoked`, `invalid_grant`, `invalid_sealed_token`, `account_mismatch`,
 *   `client_id_mismatch`, etc.) and successes clear backoff state immediately.
 */
export function createProxyRefreshController(
  deps: ProxyRefreshControllerDeps = {}
): ProxyRefreshController {
  const nowFn = deps.now ?? (() => Date.now());
  const backoffBaseMs = Math.max(0, deps.backoffBaseMs ?? DEFAULT_REFRESH_BACKOFF_BASE_MS);
  const backoffMaxMs = Math.max(backoffBaseMs, deps.backoffMaxMs ?? DEFAULT_REFRESH_BACKOFF_MAX_MS);

  const inFlight = new Map<string, Promise<ProxyRefreshResult>>();
  const backoffByKey = new Map<string, RefreshBackoffState>();

  const buildKey = (req: ProxyRefreshRequest): string => {
    const baseUrl = normalizeAuthProxyUrl(req.proxyUrl) || '';
    return [
      baseUrl,
      req.clientId.trim(),
      (req.expectedEmail || '').trim().toLowerCase(),
      req.sealedRefreshToken.trim(),
    ].join('::');
  };

  const requestAccessToken = (req: ProxyRefreshRequest): Promise<ProxyRefreshResult> => {
    const key = buildKey(req);

    const existing = inFlight.get(key);
    if (existing) {
      return existing;
    }

    const now = nowFn();
    const backoff = backoffByKey.get(key);
    if (!req.force && backoff && now < backoff.nextAllowedAt) {
      const retryAfterMs = Math.max(1, backoff.nextAllowedAt - now);
      return Promise.resolve({
        ...backoff.lastResult,
        throttled: true,
        retryAfterMs,
      });
    }

    const promise = refreshViaProxy(req, deps)
      .then((result): ProxyRefreshResult => {
        if (result.ok) {
          backoffByKey.delete(key);
          return result;
        }
        if (result.isTransient && backoffBaseMs > 0) {
          const prev = backoffByKey.get(key);
          const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
          const delayMs = Math.min(
            backoffMaxMs,
            backoffBaseMs * Math.pow(2, consecutiveFailures - 1)
          );
          const nextAllowedAt = nowFn() + delayMs;
          const enriched: ProxyErrorResult = {
            ...result,
            retryAfterMs: delayMs,
          };
          backoffByKey.set(key, {
            consecutiveFailures,
            nextAllowedAt,
            lastResult: enriched,
          });
          return enriched;
        }
        backoffByKey.delete(key);
        return result;
      })
      .finally(() => {
        if (inFlight.get(key) === promise) {
          inFlight.delete(key);
        }
      });

    inFlight.set(key, promise);
    return promise;
  };

  const resetBackoff = (): void => {
    backoffByKey.clear();
  };

  const reset = (): void => {
    inFlight.clear();
    backoffByKey.clear();
  };

  return {
    requestAccessToken,
    refresh: requestAccessToken,
    resetBackoff,
    reset,
  };
}

/**
 * Module-level singleton refresh controller so `AuthContext` can expose a referentially
 * stable `refreshAccessToken` callback without rebuilding `GoogleSheetsAdapter`.
 */
export const defaultProxyRefreshController: ProxyRefreshController =
  createProxyRefreshController();

export function requestProxyAccessToken(req: ProxyRefreshRequest): Promise<ProxyRefreshResult> {
  return defaultProxyRefreshController.requestAccessToken(req);
}

export function resetProxyRefreshController(): void {
  defaultProxyRefreshController.reset();
}

export function resetProxyRefreshBackoff(): void {
  defaultProxyRefreshController.resetBackoff();
}
