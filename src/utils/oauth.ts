export interface OAuthHashCallback {
  accessToken: string | null;
  state: string | null;
  expiresIn: string | null;
  error: string | null;
}

export interface OAuthSearchCallback {
  code: string | null;
  state: string | null;
  error: string | null;
  errorDescription: string | null;
}

/**
 * Parses OAuth 2.0 authorization code flow parameters from a URL query string
 * (`window.location.search`), such as `?code=...&state=...` or
 * `?error=access_denied&error_description=...&state=...`.
 *
 * Returns all-null fields for empty or unrelated query strings.
 */
export function parseOAuthCallbackSearch(search: string): OAuthSearchCallback {
  const empty: OAuthSearchCallback = {
    code: null,
    state: null,
    error: null,
    errorDescription: null,
  };

  if (!search) {
    return empty;
  }

  let query = search.startsWith('?') ? search.slice(1) : search;
  const hashIdx = query.indexOf('#');
  if (hashIdx !== -1) {
    query = query.slice(0, hashIdx);
  }

  if (!query || !query.includes('=')) {
    return empty;
  }

  const params = new URLSearchParams(query);
  const getParam = (key: string): string | null => {
    const value = params.get(key);
    if (value === null) {
      return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  };

  return {
    code: getParam('code'),
    state: getParam('state'),
    error: getParam('error'),
    errorDescription: getParam('error_description'),
  };
}

/**
 * Parses OAuth 2.0 implicit-flow parameters from a URL hash fragment regardless of
 * parameter order (e.g., Google OAuth returns `#state=...&access_token=...`, whereas
 * other callbacks or tests may return `#access_token=...&state=...`).
 *
 * Returns all-null fields for standard SPA hash routes (e.g., `#/month/2026-12`).
 */
export function parseOAuthCallbackHash(hash: string): OAuthHashCallback {
  const empty: OAuthHashCallback = {
    accessToken: null,
    state: null,
    expiresIn: null,
    error: null,
  };

  if (!hash) {
    return empty;
  }

  let fragment = hash.startsWith('#') ? hash.slice(1) : hash;

  // Handle unexpected nested fragment (e.g., #/month/2026-12#state=...&access_token=...)
  const nestedHashIdx = fragment.lastIndexOf('#');
  if (nestedHashIdx !== -1) {
    fragment = fragment.slice(nestedHashIdx + 1);
  } else if (fragment.startsWith('/')) {
    // Handle route-prefixed query params (e.g., #/callback?state=...&access_token=...)
    const queryIdx = fragment.indexOf('?');
    if (queryIdx === -1) {
      return empty;
    }
    fragment = fragment.slice(queryIdx + 1);
  }

  if (fragment.startsWith('?')) {
    fragment = fragment.slice(1);
  }

  if (!fragment) {
    return empty;
  }

  const params = new URLSearchParams(fragment);
  return {
    accessToken: params.get('access_token'),
    state: params.get('state'),
    expiresIn: params.get('expires_in'),
    error: params.get('error'),
  };
}

/**
 * Validates that both expected (stored) and returned OAuth CSRF state tokens are
 * non-empty strings that match exactly.
 */
export function validateOAuthCsrfState(
  storedState: string | null | undefined,
  returnedState: string | null | undefined
): boolean {
  if (!storedState || !returnedState) {
    return false;
  }
  return storedState === returnedState;
}

/**
 * Generates a high-entropy CSRF state token for OAuth 2.0 authorization requests.
 */
export function generateOAuthCsrfState(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  }
  return Math.random().toString(36).substring(2) + Date.now().toString(36);
}
