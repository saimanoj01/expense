import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');

const oauth = await import(pathToFileURL(path.join(repoRoot, 'src/utils/oauth.ts')).href);
const proxy = await import(pathToFileURL(path.join(repoRoot, 'src/utils/oauthProxy.ts')).href);

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const CLIENT_ID = '760937544363-testclient.apps.googleusercontent.com';
const PROXY_URL = 'https://nidhi-oauth-proxy.example.workers.dev';
const REDIRECT_URI = 'https://saimanoj01.github.io/expense/';

// ---------------------------------------------------------------------------
// 1. parseOAuthCallbackSearch & search param helpers
// ---------------------------------------------------------------------------

test('parseOAuthCallbackSearch extracts code, state, error, and errorDescription cleanly', () => {
  const codeCallback = oauth.parseOAuthCallbackSearch(
    '?state=st-1&code=4%2F0AfJohX_TestCode&scope=email%20profile&authuser=0&prompt=consent'
  );
  assert.deepEqual(codeCallback, {
    code: '4/0AfJohX_TestCode',
    state: 'st-1',
    error: null,
    errorDescription: null,
  });

  const errorCallback = oauth.parseOAuthCallbackSearch(
    '?error=access_denied&error_description=User+cancelled+consent&state=st-2'
  );
  assert.deepEqual(errorCallback, {
    code: null,
    state: 'st-2',
    error: 'access_denied',
    errorDescription: 'User cancelled consent',
  });

  const bareError = oauth.parseOAuthCallbackSearch('?error=access_denied');
  assert.deepEqual(bareError, {
    code: null,
    state: null,
    error: 'access_denied',
    errorDescription: null,
  });

  const withoutLeadingQuestion = oauth.parseOAuthCallbackSearch('code=abc&state=xyz#/month/2026-12');
  assert.deepEqual(withoutLeadingQuestion, {
    code: 'abc',
    state: 'xyz',
    error: null,
    errorDescription: null,
  });

  for (const nonCallback of ['', '?', '?foo=bar', '?code=&state=   ']) {
    const parsed = oauth.parseOAuthCallbackSearch(nonCallback);
    assert.equal(parsed.code, null, `Expected null code for "${nonCallback}"`);
    assert.equal(parsed.error, null, `Expected null error for "${nonCallback}"`);
  }

  assert.equal(proxy.isOAuthCodeCallbackSearch('?code=abc&state=123'), true);
  assert.equal(proxy.isOAuthCodeCallbackSearch('?error=access_denied'), true);
  assert.equal(proxy.isOAuthCodeCallbackSearch('?foo=bar'), false);
  assert.equal(proxy.isOAuthCodeCallbackSearch(''), false);

  assert.equal(
    proxy.stripOAuthSearchParams('?code=abc&state=123&scope=email&keep=yes&authuser=0&prompt=consent'),
    '?keep=yes'
  );
  assert.equal(proxy.stripOAuthSearchParams('?code=abc&state=123'), '');
});

// ---------------------------------------------------------------------------
// 2. Auth Proxy URL normalization & resolution
// ---------------------------------------------------------------------------

test('normalizeAuthProxyUrl and resolveAuthProxyUrl validate schemes and enforce precedence', () => {
  assert.equal(
    proxy.normalizeAuthProxyUrl('https://nidhi-oauth-proxy.user.workers.dev///'),
    'https://nidhi-oauth-proxy.user.workers.dev'
  );
  assert.equal(
    proxy.normalizeAuthProxyUrl('http://localhost:8787/'),
    'http://localhost:8787'
  );
  assert.equal(
    proxy.normalizeAuthProxyUrl('http://127.0.0.1:8787/oauth/'),
    'http://127.0.0.1:8787/oauth'
  );
  assert.equal(
    proxy.normalizeAuthProxyUrl('http://[::1]:8787/'),
    'http://[::1]:8787'
  );

  // Reject unsafe or malformed URLs
  for (const invalid of [
    '',
    '   ',
    null,
    undefined,
    'not-a-url',
    'http://insecure.example.com',
    'https://user:pass@proxy.example.com',
    'https://proxy.example.com?foo=bar',
    'https://proxy.example.com#hash',
    'javascript:alert(1)',
    'ftp://proxy.example.com',
  ]) {
    assert.equal(proxy.normalizeAuthProxyUrl(invalid), null, `Expected null for ${String(invalid)}`);
  }

  // Resolution precedence: localStorage override > windowUrl > envUrl
  const storage = createMemoryStorage();
  assert.equal(
    proxy.resolveAuthProxyUrl({
      envUrl: 'https://env-proxy.workers.dev/',
      windowUrl: 'https://win-proxy.workers.dev/',
      storage,
    }),
    'https://win-proxy.workers.dev'
  );

  assert.equal(
    proxy.resolveAuthProxyUrl({
      envUrl: 'https://env-proxy.workers.dev/',
      storage,
    }),
    'https://env-proxy.workers.dev'
  );

  storage.setItem(proxy.AUTH_PROXY_URL_STORAGE_KEY, 'http://127.0.0.1:8787/');
  assert.equal(
    proxy.resolveAuthProxyUrl({
      envUrl: 'https://env-proxy.workers.dev/',
      windowUrl: 'https://win-proxy.workers.dev/',
      storage,
    }),
    'http://127.0.0.1:8787'
  );

  // Invalid storage override falls through to windowUrl / envUrl
  storage.setItem(proxy.AUTH_PROXY_URL_STORAGE_KEY, 'http://evil.example.com');
  assert.equal(
    proxy.resolveAuthProxyUrl({
      envUrl: 'https://env-proxy.workers.dev/',
      storage,
    }),
    'https://env-proxy.workers.dev'
  );

  // Explicit storage: null bypasses global localStorage
  assert.equal(
    proxy.resolveAuthProxyUrl({
      envUrl: 'https://env-only.workers.dev',
      storage: null,
    }),
    'https://env-only.workers.dev'
  );
});

// ---------------------------------------------------------------------------
// 3. PKCE S256 generation
// ---------------------------------------------------------------------------

test('generatePkcePair produces RFC 7636 verifier and valid SHA-256 base64url challenge', async () => {
  const pairA = await proxy.generatePkcePair();
  const pairB = await proxy.generatePkcePair();

  assert.ok(pairA);
  assert.ok(pairB);
  assert.match(pairA.codeVerifier, /^[A-Za-z0-9._~-]{43,128}$/);
  assert.equal(pairA.codeVerifier.length, 86);
  assert.notEqual(pairA.codeVerifier, pairB.codeVerifier);

  const expectedChallenge = crypto
    .createHash('sha256')
    .update(pairA.codeVerifier)
    .digest('base64url');
  assert.equal(pairA.codeChallenge, expectedChallenge);
  assert.doesNotMatch(pairA.codeChallenge, /[+/=]/);
});

// ---------------------------------------------------------------------------
// 4. buildGoogleAuthUrl (PKCE prompt=consent & implicit fallback)
// ---------------------------------------------------------------------------

test('buildGoogleAuthUrl builds PKCE offline consent URLs and preserves implicit fallback mode', () => {
  const scope = 'https://www.googleapis.com/auth/spreadsheets email profile';

  // PKCE default: prompt=consent + offline + S256 + include_granted_scopes
  const pkceDefault = new URL(
    proxy.buildGoogleAuthUrl({
      mode: 'pkce',
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope,
      state: 'st-pkce-1',
      codeChallenge: 'challenge-abc',
    })
  );
  assert.equal(pkceDefault.origin + pkceDefault.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(pkceDefault.searchParams.get('response_type'), 'code');
  assert.equal(pkceDefault.searchParams.get('code_challenge'), 'challenge-abc');
  assert.equal(pkceDefault.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(pkceDefault.searchParams.get('access_type'), 'offline');
  assert.equal(pkceDefault.searchParams.get('prompt'), 'consent');
  assert.equal(pkceDefault.searchParams.get('include_granted_scopes'), 'true');
  assert.equal(pkceDefault.searchParams.get('login_hint'), null);

  // PKCE with loginHint: prompt=consent + login_hint
  const pkceHint = new URL(
    proxy.buildGoogleAuthUrl({
      mode: 'pkce',
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope,
      state: 'st-pkce-2',
      codeChallenge: 'challenge-def',
      loginHint: 'user@nidhi.dev',
    })
  );
  assert.equal(pkceHint.searchParams.get('prompt'), 'consent');
  assert.equal(pkceHint.searchParams.get('login_hint'), 'user@nidhi.dev');

  // PKCE with forceAccountSelect: prompt=select_account consent and omits login_hint
  const pkceSwitch = new URL(
    proxy.buildGoogleAuthUrl({
      mode: 'pkce',
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope,
      state: 'st-pkce-3',
      codeChallenge: 'challenge-ghi',
      loginHint: 'user@nidhi.dev',
      forceAccountSelect: true,
    })
  );
  assert.equal(pkceSwitch.searchParams.get('prompt'), 'select_account consent');
  assert.equal(pkceSwitch.searchParams.get('login_hint'), null);

  // PKCE throws if codeChallenge is omitted
  assert.throws(() => {
    proxy.buildGoogleAuthUrl({
      mode: 'pkce',
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope,
      state: 'st-bad',
    });
  }, /codeChallenge/);

  // Implicit fresh login: response_type=token + prompt=select_account
  const implicitFresh = new URL(
    proxy.buildGoogleAuthUrl({
      mode: 'implicit',
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope,
      state: 'st-imp-1',
    })
  );
  assert.equal(implicitFresh.searchParams.get('response_type'), 'token');
  assert.equal(implicitFresh.searchParams.get('prompt'), 'select_account');
  assert.equal(implicitFresh.searchParams.get('access_type'), null);
  assert.equal(implicitFresh.searchParams.get('code_challenge'), null);
  assert.equal(implicitFresh.searchParams.get('include_granted_scopes'), 'true');

  // Implicit reconnect with loginHint: skips prompt=select_account
  const implicitReconnect = new URL(
    proxy.buildGoogleAuthUrl({
      mode: 'implicit',
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope,
      state: 'st-imp-2',
      loginHint: 'user@nidhi.dev',
    })
  );
  assert.equal(implicitReconnect.searchParams.get('response_type'), 'token');
  assert.equal(implicitReconnect.searchParams.get('login_hint'), 'user@nidhi.dev');
  assert.equal(implicitReconnect.searchParams.get('prompt'), null);

  // Implicit with forceAccountSelect overrides loginHint
  const implicitForceSelect = new URL(
    proxy.buildGoogleAuthUrl({
      mode: 'implicit',
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope,
      state: 'st-imp-3',
      loginHint: 'user@nidhi.dev',
      forceAccountSelect: true,
      includeGrantedScopes: false,
    })
  );
  assert.equal(implicitForceSelect.searchParams.get('prompt'), 'select_account');
  assert.equal(implicitForceSelect.searchParams.get('login_hint'), null);
  assert.equal(implicitForceSelect.searchParams.get('include_granted_scopes'), null);
});

// ---------------------------------------------------------------------------
// 5. PendingOAuthTx dual storage, Android Custom Tab recovery, TTL & StrictMode consume
// ---------------------------------------------------------------------------

test('PendingOAuthTx persists in both storages, recovers after sessionStorage loss, expires after 10 min, and consumes once', () => {
  const sessionStore = createMemoryStorage();
  const localStore = createMemoryStorage();
  const t0 = 1_700_000_000_000;

  assert.equal(proxy.PENDING_OAUTH_TX_STORAGE_KEY, 'expense_oauth_pending_tx_v1');
  assert.equal(proxy.OAUTH_PENDING_TX_TTL_MS, 10 * 60 * 1000);

  const tx = {
    state: 'csrf-state-123',
    codeVerifier: 'v'.repeat(64),
    redirectUri: REDIRECT_URI,
    returnHash: '#/month/2026-12',
    createdAt: t0,
    mode: 'pkce',
  };

  proxy.savePendingOAuthTx(tx, { sessionStorage: sessionStore, localStorage: localStore });
  assert.ok(sessionStore.getItem(proxy.PENDING_OAUTH_TX_STORAGE_KEY));
  assert.ok(localStore.getItem(proxy.PENDING_OAUTH_TX_STORAGE_KEY));

  // Simulate Android Custom Tab / PWA reload dropping sessionStorage
  sessionStore.clear();
  assert.equal(sessionStore.getItem(proxy.PENDING_OAUTH_TX_STORAGE_KEY), null);

  const recovered = proxy.readPendingOAuthTx({
    now: t0 + 60_000,
    sessionStorage: sessionStore,
    localStorage: localStore,
  });
  assert.deepEqual(recovered, tx);

  // Still valid right at the 10-minute boundary
  assert.ok(
    proxy.readPendingOAuthTx({
      now: t0 + proxy.OAUTH_PENDING_TX_TTL_MS,
      sessionStorage: sessionStore,
      localStorage: localStore,
    })
  );

  // Strictly expired 1ms past 10 minutes — discarded & cleaned from storage
  assert.equal(
    proxy.readPendingOAuthTx({
      now: t0 + proxy.OAUTH_PENDING_TX_TTL_MS + 1,
      sessionStorage: sessionStore,
      localStorage: localStore,
    }),
    null
  );
  assert.equal(localStore.getItem(proxy.PENDING_OAUTH_TX_STORAGE_KEY), null);

  // StrictMode single-use synchronous consumption
  proxy.savePendingOAuthTx(tx, { sessionStorage: sessionStore, localStorage: localStore });
  const firstConsume = proxy.consumePendingOAuthTx({
    now: t0 + 5_000,
    sessionStorage: sessionStore,
    localStorage: localStore,
  });
  const secondConsume = proxy.consumePendingOAuthTx({
    now: t0 + 5_001,
    sessionStorage: sessionStore,
    localStorage: localStore,
  });
  assert.deepEqual(firstConsume, tx);
  assert.equal(secondConsume, null, 'Second StrictMode mount must not reuse consumed pending tx');
  assert.equal(sessionStore.getItem(proxy.PENDING_OAUTH_TX_STORAGE_KEY), null);
  assert.equal(localStore.getItem(proxy.PENDING_OAUTH_TX_STORAGE_KEY), null);

  // Rejects PKCE pending tx without codeVerifier
  localStore.setItem(
    proxy.PENDING_OAUTH_TX_STORAGE_KEY,
    JSON.stringify({
      state: 'st-no-verifier',
      redirectUri: REDIRECT_URI,
      createdAt: t0,
      mode: 'pkce',
    })
  );
  assert.equal(
    proxy.readPendingOAuthTx({
      now: t0 + 1_000,
      sessionStorage: sessionStore,
      localStorage: localStore,
    }),
    null
  );
  assert.equal(localStore.getItem(proxy.PENDING_OAUTH_TX_STORAGE_KEY), null);
});

// ---------------------------------------------------------------------------
// 6. SealedRefreshRecord scoping (v: 1, clientId, proxyUrl, email)
// ---------------------------------------------------------------------------

test('SealedRefreshRecord validates v:1 schema and scopes strictly to clientId, proxyUrl, and email', () => {
  const storage = createMemoryStorage();
  const t0 = 1_700_000_000_000;

  assert.equal(proxy.SEALED_REFRESH_STORAGE_KEY, 'expense_google_sealed_refresh_v1');

  const saved = proxy.saveSealedRefreshRecord(
    {
      sealedToken: 'v1.iv123.ct456',
      clientId: CLIENT_ID,
      proxyUrl: `${PROXY_URL}///`,
      email: 'Nidhi.User@Example.com',
      updatedAt: t0,
    },
    storage
  );
  assert.deepEqual(saved, {
    v: 1,
    sealedToken: 'v1.iv123.ct456',
    clientId: CLIENT_ID,
    proxyUrl: PROXY_URL,
    email: 'Nidhi.User@Example.com',
    updatedAt: t0,
  });

  // Exact clientId + normalized proxyUrl + case-insensitive email match
  assert.deepEqual(
    proxy.getMatchingSealedRefreshRecord({
      clientId: CLIENT_ID,
      proxyUrl: `${PROXY_URL}/`,
      expectedEmail: 'nidhi.user@example.com',
      storage,
    }),
    saved
  );

  // Mismatched clientId / proxyUrl / email return null (ignored by default)
  assert.equal(
    proxy.getMatchingSealedRefreshRecord({
      clientId: 'other-client-id',
      proxyUrl: PROXY_URL,
      expectedEmail: 'nidhi.user@example.com',
      storage,
    }),
    null
  );
  assert.equal(
    proxy.getMatchingSealedRefreshRecord({
      clientId: CLIENT_ID,
      proxyUrl: 'https://other-proxy.workers.dev',
      expectedEmail: 'nidhi.user@example.com',
      storage,
    }),
    null
  );
  assert.equal(
    proxy.getMatchingSealedRefreshRecord({
      clientId: CLIENT_ID,
      proxyUrl: PROXY_URL,
      expectedEmail: 'someone.else@example.com',
      storage,
    }),
    null
  );
  // Record is still intact when invalidateOnMismatch is not set
  assert.ok(proxy.readSealedRefreshRecord(storage));

  // Optional invalidateOnMismatch removes mismatched record
  assert.equal(
    proxy.getMatchingSealedRefreshRecord({
      clientId: 'other-client-id',
      proxyUrl: PROXY_URL,
      storage,
      invalidateOnMismatch: true,
    }),
    null
  );
  assert.equal(proxy.readSealedRefreshRecord(storage), null);

  // Record without email matches when expectedEmail is omitted, but fails closed when expectedEmail is specified
  proxy.saveSealedRefreshRecord(
    {
      sealedToken: 'v1.noemail.ct',
      clientId: CLIENT_ID,
      proxyUrl: PROXY_URL,
      updatedAt: t0,
    },
    storage
  );
  assert.ok(
    proxy.getMatchingSealedRefreshRecord({
      clientId: CLIENT_ID,
      proxyUrl: PROXY_URL,
      storage,
    })
  );
  assert.equal(
    proxy.getMatchingSealedRefreshRecord({
      clientId: CLIENT_ID,
      proxyUrl: PROXY_URL,
      expectedEmail: 'nidhi.user@example.com',
      storage,
    }),
    null
  );

  // Corrupt / wrong version records are rejected and cleaned up
  storage.setItem(
    proxy.SEALED_REFRESH_STORAGE_KEY,
    JSON.stringify({ v: 2, sealedToken: 'v1.a.b', clientId: CLIENT_ID, proxyUrl: PROXY_URL, updatedAt: t0 })
  );
  assert.equal(proxy.readSealedRefreshRecord(storage), null);
  assert.equal(storage.getItem(proxy.SEALED_REFRESH_STORAGE_KEY), null);
});

// ---------------------------------------------------------------------------
// 7. exchangeCodeViaProxy (success, missing sealed_refresh_token, errors, timeout)
// ---------------------------------------------------------------------------

test('exchangeCodeViaProxy sends Nidhi wire payload, enforces sealed_refresh_token, and classifies errors', async () => {
  const nowMs = 1_700_000_000_000;
  let capturedUrl = '';
  let capturedInit = null;

  const okRes = await proxy.exchangeCodeViaProxy(
    {
      proxyUrl: `${PROXY_URL}/`,
      code: 'auth-code-999',
      codeVerifier: 'v'.repeat(64),
      redirectUri: REDIRECT_URI,
      clientId: CLIENT_ID,
    },
    {
      now: () => nowMs,
      fetch: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return jsonRes({
          access_token: 'ya29.fresh-access',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'email profile',
          sealed_refresh_token: 'v1.iv.sealed-rt',
        });
      },
    }
  );

  assert.equal(capturedUrl, `${PROXY_URL}/exchange`);
  assert.equal(capturedInit.method, 'POST');
  assert.deepEqual(JSON.parse(capturedInit.body), {
    code: 'auth-code-999',
    codeVerifier: 'v'.repeat(64),
    redirectUri: REDIRECT_URI,
    clientId: CLIENT_ID,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.accessToken, 'ya29.fresh-access');
  assert.equal(okRes.expiresIn, 3600);
  assert.equal(okRes.expiresAt, nowMs + 3_600_000);
  assert.equal(okRes.sealedRefreshToken, 'v1.iv.sealed-rt');

  // Missing sealed_refresh_token MUST be treated as permanent missing_refresh_token error (#2 finding #1)
  const missingRtRes = await proxy.exchangeCodeViaProxy(
    {
      proxyUrl: PROXY_URL,
      code: 'auth-code-no-rt',
      codeVerifier: 'v'.repeat(64),
      redirectUri: REDIRECT_URI,
      clientId: CLIENT_ID,
    },
    {
      fetch: async () =>
        jsonRes({
          access_token: 'ya29.only-access',
          expires_in: 3600,
        }),
    }
  );
  assert.equal(missingRtRes.ok, false);
  assert.equal(missingRtRes.reason, 'missing_refresh_token');
  assert.equal(missingRtRes.isPermanent, true);
  assert.equal(missingRtRes.isTransient, false);
  assert.ok(missingRtRes.error instanceof proxy.OAuthProxyError);
  assert.equal(proxy.isPermanentAuthError(missingRtRes), true);
  assert.equal(proxy.isTransientAuthError(missingRtRes), false);

  // Client ID mismatch -> permanent
  const cidMismatch = await proxy.exchangeCodeViaProxy(
    {
      proxyUrl: PROXY_URL,
      code: 'c1',
      codeVerifier: 'v'.repeat(64),
      redirectUri: REDIRECT_URI,
      clientId: 'wrong-cid',
    },
    {
      fetch: async () =>
        jsonRes({ error: 'client_id_mismatch', error_description: 'Wrong client' }, 400),
    }
  );
  assert.equal(cidMismatch.ok, false);
  assert.equal(cidMismatch.reason, 'client_id_mismatch');
  assert.equal(cidMismatch.isPermanent, true);

  // Upstream 502 -> transient server_error
  const upstream502 = await proxy.exchangeCodeViaProxy(
    {
      proxyUrl: PROXY_URL,
      code: 'c2',
      codeVerifier: 'v'.repeat(64),
      redirectUri: REDIRECT_URI,
      clientId: CLIENT_ID,
    },
    {
      fetch: async () => jsonRes({ error: 'upstream_error', transient: true }, 502),
    }
  );
  assert.equal(upstream502.ok, false);
  assert.equal(upstream502.reason, 'server_error');
  assert.equal(upstream502.isTransient, true);

  // Timeout aborts AbortSignal and classifies as transient timeout
  let aborted = false;
  const timedOut = await proxy.exchangeCodeViaProxy(
    {
      proxyUrl: PROXY_URL,
      code: 'c3',
      codeVerifier: 'v'.repeat(64),
      redirectUri: REDIRECT_URI,
      clientId: CLIENT_ID,
      timeoutMs: 60,
    },
    {
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    }
  );
  assert.equal(aborted, true, 'AbortSignal must be triggered on timeout');
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(timedOut.isTransient, true);
});

// ---------------------------------------------------------------------------
// 8. refreshViaProxy (rotation + permanent vs transient error classification)
// ---------------------------------------------------------------------------

test('refreshViaProxy handles token rotation and distinguishes permanent vs transient errors', async () => {
  const nowMs = 1_700_000_000_000;
  const baseReq = {
    proxyUrl: PROXY_URL,
    clientId: CLIENT_ID,
    sealedRefreshToken: 'v1.orig.rt',
    expectedEmail: 'user@nidhi.dev',
  };

  // Success with refresh token rotation
  const rotated = await proxy.refreshViaProxy(baseReq, {
    now: () => nowMs,
    fetch: async (url, init) => {
      assert.equal(String(url), `${PROXY_URL}/refresh`);
      assert.deepEqual(JSON.parse(init.body), {
        sealedRefreshToken: 'v1.orig.rt',
        clientId: CLIENT_ID,
      });
      return jsonRes({
        access_token: 'ya29.rotated',
        expires_in: 3599,
        sealed_refresh_token: 'v1.rotated.rt',
      });
    },
    verifyTokenEmail: async () => 'match',
  });
  assert.equal(rotated.ok, true);
  assert.equal(rotated.accessToken, 'ya29.rotated');
  assert.equal(rotated.expiresAt, nowMs + 3_599_000);
  assert.equal(rotated.rotatedSealedRefreshToken, 'v1.rotated.rt');

  // Permanent error matrix
  const permanentCases = [
    {
      name: 'invalid_grant (401)',
      fetch: async () => jsonRes({ error: 'invalid_grant', revoked: true }, 401),
      expectedReason: 'invalid_grant',
    },
    {
      name: 'invalid_sealed_token (401)',
      fetch: async () => jsonRes({ error: 'invalid_sealed_token', revoked: true }, 401),
      expectedReason: 'invalid_sealed_token',
    },
    {
      name: 'generic revoked (401)',
      fetch: async () => jsonRes({ revoked: true }, 401),
      expectedReason: 'revoked',
    },
    {
      name: 'client_id_mismatch (400)',
      fetch: async () => jsonRes({ error: 'client_id_mismatch' }, 400),
      expectedReason: 'client_id_mismatch',
    },
    {
      name: 'origin_not_allowed (403)',
      fetch: async () => jsonRes({ error: 'origin_not_allowed' }, 403),
      expectedReason: 'origin_not_allowed',
    },
    {
      name: 'account_mismatch via userinfo',
      fetch: async () => jsonRes({ access_token: 'ya29.wrong-user', expires_in: 3600 }, 200),
      verifyTokenEmail: async () => 'mismatch',
      expectedReason: 'account_mismatch',
    },
  ];

  for (const tc of permanentCases) {
    const res = await proxy.refreshViaProxy(baseReq, {
      fetch: tc.fetch,
      verifyTokenEmail: tc.verifyTokenEmail ?? (async () => 'match'),
    });
    assert.equal(res.ok, false, `Expected failure for ${tc.name}`);
    assert.equal(res.reason, tc.expectedReason, `Wrong reason for ${tc.name}`);
    assert.equal(res.kind, 'permanent', `Expected permanent kind for ${tc.name}`);
    assert.equal(res.isPermanent, true, `Expected isPermanent=true for ${tc.name}`);
    assert.equal(res.isTransient, false, `Expected isTransient=false for ${tc.name}`);
    assert.equal(proxy.isPermanentAuthError(res.error), true);
    assert.equal(proxy.isTransientAuthError(res.error), false);
  }

  // Transient error matrix
  const transientCases = [
    {
      name: '502 upstream_error',
      fetch: async () => jsonRes({ error: 'upstream_error', transient: true }, 502),
      expectedReason: 'server_error',
    },
    {
      name: '429 rate_limited',
      fetch: async () => jsonRes({ error: 'rate_limited' }, 429),
      expectedReason: 'rate_limited',
    },
    {
      name: 'network error throw',
      fetch: async () => {
        throw new TypeError('Failed to fetch');
      },
      expectedReason: 'network_error',
    },
    {
      name: 'offline short-circuit',
      fetch: async () => {
        throw new Error('Should not fetch when offline');
      },
      isOnline: () => false,
      expectedReason: 'offline',
    },
    {
      name: 'transient userinfo verification error (fail closed, not revoked)',
      fetch: async () => jsonRes({ access_token: 'ya29.ok', expires_in: 3600 }, 200),
      verifyTokenEmail: async () => 'error',
      expectedReason: 'network_error',
    },
    {
      name: 'missing access_token in 200 (e.g. captive portal)',
      fetch: async () => jsonRes({}, 200),
      expectedReason: 'invalid_response',
    },
  ];

  for (const tc of transientCases) {
    const res = await proxy.refreshViaProxy(baseReq, {
      fetch: tc.fetch,
      isOnline: tc.isOnline,
      verifyTokenEmail: tc.verifyTokenEmail ?? (async () => 'match'),
    });
    assert.equal(res.ok, false, `Expected failure for ${tc.name}`);
    assert.equal(res.reason, tc.expectedReason, `Wrong reason for ${tc.name}`);
    assert.equal(res.kind, 'transient', `Expected transient kind for ${tc.name}`);
    assert.equal(res.isTransient, true, `Expected isTransient=true for ${tc.name}`);
    assert.equal(res.isPermanent, false, `Expected isPermanent=false for ${tc.name}`);
    assert.equal(proxy.isTransientAuthError(res.error), true);
    assert.equal(proxy.isPermanentAuthError(res.error), false);
  }
});

// ---------------------------------------------------------------------------
// 9. revokeViaProxy
// ---------------------------------------------------------------------------

test('revokeViaProxy sends best-effort POST /revoke and never throws on error', async () => {
  let calledUrl = '';
  let calledBody = null;

  const ok = await proxy.revokeViaProxy(
    {
      proxyUrl: `${PROXY_URL}/`,
      sealedRefreshToken: 'v1.revoke.me',
      clientId: CLIENT_ID,
    },
    {
      fetch: async (url, init) => {
        calledUrl = String(url);
        calledBody = JSON.parse(init.body);
        return jsonRes({ ok: true }, 200);
      },
    }
  );
  assert.equal(ok, true);
  assert.equal(calledUrl, `${PROXY_URL}/revoke`);
  assert.deepEqual(calledBody, {
    sealedRefreshToken: 'v1.revoke.me',
    clientId: CLIENT_ID,
  });

  // Network failure returns false without throwing
  const failed = await proxy.revokeViaProxy(
    {
      proxyUrl: PROXY_URL,
      sealedRefreshToken: 'v1.revoke.me',
      clientId: CLIENT_ID,
    },
    {
      fetch: async () => {
        throw new TypeError('Offline');
      },
    }
  );
  assert.equal(failed, false);

  // Invalid proxy URL or empty token returns false without calling fetch
  let fetchCalled = false;
  const skipped = await proxy.revokeViaProxy(
    {
      proxyUrl: 'http://insecure.example.com',
      sealedRefreshToken: 'v1.revoke.me',
      clientId: CLIENT_ID,
    },
    {
      fetch: async () => {
        fetchCalled = true;
        return jsonRes({ ok: true }, 200);
      },
    }
  );
  assert.equal(skipped, false);
  assert.equal(fetchCalled, false);
});

// ---------------------------------------------------------------------------
// 10. createProxyRefreshController (single-flight coalescing + transient backoff)
// ---------------------------------------------------------------------------

test('createProxyRefreshController coalesces concurrent requests into one fetch', async () => {
  const nowMs = 1_700_000_000_000;
  let fetchCalls = 0;
  let releaseFetch = null;

  const ctrl = proxy.createProxyRefreshController({
    now: () => nowMs,
    fetch: async () => {
      fetchCalls += 1;
      await new Promise((resolve) => {
        releaseFetch = resolve;
      });
      return jsonRes({
        access_token: 'ya29.coalesced',
        expires_in: 3600,
        sealed_refresh_token: 'v1.rotated.next',
      });
    },
    verifyTokenEmail: async () => 'match',
  });

  const req = {
    proxyUrl: PROXY_URL,
    clientId: CLIENT_ID,
    sealedRefreshToken: 'v1.orig.rt',
    expectedEmail: 'user@nidhi.dev',
  };

  const p1 = ctrl.requestAccessToken(req);
  const p2 = ctrl.refresh({ ...req, expectedEmail: 'USER@nidhi.dev' });
  const p3 = ctrl.requestAccessToken({ ...req, proxyUrl: `${PROXY_URL}/` });

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchCalls, 1, 'Three concurrent callers must coalesce into a single fetch');
  releaseFetch();

  const results = await Promise.all([p1, p2, p3]);
  for (const r of results) {
    assert.equal(r.ok, true);
    assert.equal(r.accessToken, 'ya29.coalesced');
    assert.equal(r.expiresAt, nowMs + 3_600_000);
    assert.equal(r.rotatedSealedRefreshToken, 'v1.rotated.next');
  }
});

test('createProxyRefreshController applies exponential backoff on transient failures and resets on force/success/permanent', async () => {
  let currentNow = 1_700_000_000_000;
  let fetchCalls = 0;
  let mode = '502';

  const ctrl = proxy.createProxyRefreshController({
    now: () => currentNow,
    backoffBaseMs: 1_000,
    backoffMaxMs: 3_000,
    fetch: async () => {
      fetchCalls += 1;
      if (mode === '502') {
        return jsonRes({ error: 'upstream_error', transient: true }, 502);
      }
      if (mode === 'revoked') {
        return jsonRes({ error: 'invalid_grant', revoked: true }, 401);
      }
      return jsonRes({ access_token: 'ya29.recovered', expires_in: 3600 }, 200);
    },
    verifyTokenEmail: async () => 'match',
  });

  const req = {
    proxyUrl: PROXY_URL,
    clientId: CLIENT_ID,
    sealedRefreshToken: 'v1.backoff.rt',
  };

  // Attempt 1 fails transiently -> 1000ms backoff
  const f1 = await ctrl.refresh(req);
  assert.equal(f1.ok, false);
  assert.equal(f1.reason, 'server_error');
  assert.equal(f1.retryAfterMs, 1_000);
  assert.equal(fetchCalls, 1);

  // Within backoff window (t + 500ms) -> throttled without hitting fetch
  currentNow += 500;
  const throttled1 = await ctrl.refresh(req);
  assert.equal(throttled1.ok, false);
  assert.equal(throttled1.reason, 'server_error');
  assert.equal(throttled1.throttled, true);
  assert.equal(throttled1.retryAfterMs, 500);
  assert.equal(fetchCalls, 1, 'Throttled call must not invoke fetch');

  // After 1000ms elapses -> Attempt 2 runs and fails -> 2000ms backoff
  currentNow += 500;
  const f2 = await ctrl.refresh(req);
  assert.equal(f2.ok, false);
  assert.equal(f2.retryAfterMs, 2_000);
  assert.equal(fetchCalls, 2);

  // Within 2000ms window -> throttled
  currentNow += 1_500;
  const throttled2 = await ctrl.refresh(req);
  assert.equal(throttled2.throttled, true);
  assert.equal(throttled2.retryAfterMs, 500);
  assert.equal(fetchCalls, 2);

  // After 2000ms elapses -> Attempt 3 fails -> capped at backoffMaxMs (3000ms)
  currentNow += 500;
  const f3 = await ctrl.refresh(req);
  assert.equal(f3.ok, false);
  assert.equal(f3.retryAfterMs, 3_000);
  assert.equal(fetchCalls, 3);

  // force: true bypasses backoff (e.g., on browser 'online' event) and success clears backoff
  mode = 'ok';
  const forcedOk = await ctrl.refresh({ ...req, force: true });
  assert.equal(forcedOk.ok, true);
  assert.equal(forcedOk.accessToken, 'ya29.recovered');
  assert.equal(fetchCalls, 4);

  // Next transient failure starts back at base 1000ms (proving success cleared backoff)
  mode = '502';
  const fReset = await ctrl.refresh(req);
  assert.equal(fReset.ok, false);
  assert.equal(fReset.retryAfterMs, 1_000);
  assert.equal(fetchCalls, 5);

  // resetBackoff() allows immediate retry, and permanent failure does NOT engage backoff
  ctrl.resetBackoff();
  mode = 'revoked';
  const perm1 = await ctrl.refresh(req);
  assert.equal(perm1.ok, false);
  assert.equal(perm1.reason, 'invalid_grant');
  assert.equal(perm1.isPermanent, true);
  assert.equal(perm1.retryAfterMs, undefined);
  assert.equal(fetchCalls, 6);

  // Subsequent call after permanent failure is NOT throttled
  const perm2 = await ctrl.refresh(req);
  assert.equal(perm2.throttled, undefined);
  assert.equal(fetchCalls, 7);
});
