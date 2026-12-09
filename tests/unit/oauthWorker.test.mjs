import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const worker = await import(
  pathToFileURL(path.join(repoRoot, 'workers/oauth-proxy/src/index.mjs')).href
);

const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
const TEST_KEY_HEX = crypto.randomBytes(32).toString('hex');
const OTHER_KEY_B64 = crypto.randomBytes(32).toString('base64');
const ORIGIN = 'https://saimanoj01.github.io';
const LOCAL_3000 = 'http://localhost:3000';
const LOCAL_3001 = 'http://localhost:3001';
const REDIRECT_PROD = 'https://saimanoj01.github.io/expense/';
const CLIENT_ID = '760937544363-test.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-nidhi-test-secret';
const VALID_VERIFIER = 'aB12._~-'.repeat(8); // 64 chars, RFC 7636 compliant

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function baseEnv(overrides = {}) {
  return {
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    TOKEN_CIPHER_KEY: TEST_KEY_B64,
    ALLOWED_ORIGINS: `${ORIGIN},${LOCAL_3000},${LOCAL_3001}`,
    ALLOWED_REDIRECT_URIS: `${REDIRECT_PROD},${LOCAL_3000}/,${LOCAL_3001}/`,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. AES-256-GCM Sealing, Tamper Rejection, and Origin/ClientId AAD Binding
// ---------------------------------------------------------------------------

test('Worker crypto: AES-256-GCM seal/unseal round-trip, tamper rejection, and Origin/ClientId AAD binding', async () => {
  const key = await worker.importCipherKey(TEST_KEY_B64);
  const hexKey = await worker.importCipherKey(TEST_KEY_HEX);
  const otherKey = await worker.importCipherKey(OTHER_KEY_B64);

  assert.ok(key, '32-byte base64 key must import');
  assert.ok(hexKey, '64-char hex key must import');
  assert.equal(await worker.importCipherKey(''), null, 'Empty key must be rejected');
  assert.equal(await worker.importCipherKey('too-short'), null, 'Short key must be rejected');
  assert.equal(
    await worker.importCipherKey(crypto.randomBytes(16).toString('base64')),
    null,
    '16-byte key must be rejected (AES-256 requires 32 bytes)'
  );

  const rawRefreshToken = '1//0g-nidhi-refresh-secret-value';
  const sealed = await worker.sealRefreshToken(
    { refreshToken: rawRefreshToken, issuedAt: 1_700_000_000_000 },
    key,
    ORIGIN,
    CLIENT_ID
  );
  assert.match(sealed, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.ok(!sealed.includes(rawRefreshToken), 'Plaintext refresh token must never appear in sealed string');

  // Round-trip succeeds with exact key + origin + clientId
  const unsealed = await worker.unsealRefreshToken(sealed, key, ORIGIN, CLIENT_ID);
  assert.deepEqual(unsealed, {
    refreshToken: rawRefreshToken,
    clientId: CLIENT_ID,
    origin: ORIGIN,
    issuedAt: 1_700_000_000_000,
  });

  // Hex-imported key also round-trips cleanly
  const sealedHex = await worker.sealRefreshToken(
    { refreshToken: rawRefreshToken, issuedAt: 1_700_000_000_100 },
    hexKey,
    LOCAL_3000,
    CLIENT_ID
  );
  assert.equal(
    (await worker.unsealRefreshToken(sealedHex, hexKey, LOCAL_3000, CLIENT_ID))?.refreshToken,
    rawRefreshToken
  );

  // Wrong key, wrong origin, wrong clientId MUST fail closed
  assert.equal(await worker.unsealRefreshToken(sealed, otherKey, ORIGIN, CLIENT_ID), null);
  assert.equal(
    await worker.unsealRefreshToken(sealed, key, 'https://evil.example', CLIENT_ID),
    null,
    'Origin AAD mismatch must fail'
  );
  assert.equal(
    await worker.unsealRefreshToken(sealed, key, ORIGIN, 'other-client.apps.googleusercontent.com'),
    null,
    'Client ID AAD mismatch must fail'
  );

  // Tampered ciphertext, tampered IV, wrong version, and malformed inputs MUST fail closed
  const [ver, ivB64, ctB64] = sealed.split('.');
  const ctBytes = worker.base64UrlToBytes(ctB64);
  ctBytes[ctBytes.length - 1] ^= 0xff;
  const tamperedCt = `${ver}.${ivB64}.${worker.bytesToBase64Url(ctBytes)}`;
  assert.equal(await worker.unsealRefreshToken(tamperedCt, key, ORIGIN, CLIENT_ID), null);

  const ivBytes = worker.base64UrlToBytes(ivB64);
  ivBytes[0] ^= 0x01;
  const tamperedIv = `${ver}.${worker.bytesToBase64Url(ivBytes)}.${ctB64}`;
  assert.equal(await worker.unsealRefreshToken(tamperedIv, key, ORIGIN, CLIENT_ID), null);

  assert.equal(await worker.unsealRefreshToken(`v2.${ivB64}.${ctB64}`, key, ORIGIN, CLIENT_ID), null);
  assert.equal(await worker.unsealRefreshToken('v1.short.ct', key, ORIGIN, CLIENT_ID), null);
  assert.equal(await worker.unsealRefreshToken('not-a-token', key, ORIGIN, CLIENT_ID), null);
  assert.equal(await worker.unsealRefreshToken(null, key, ORIGIN, CLIENT_ID), null);
});

// ---------------------------------------------------------------------------
// 2. GET /health & Configuration / Default Allowlists
// ---------------------------------------------------------------------------

test('Worker /health: reports nidhi-oauth-proxy service, configured status, and defaults when env vars omitted', async () => {
  const handler = worker.createOAuthProxyHandler();

  // Configured with explicit env
  const okRes = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/health', {
      headers: { Origin: ORIGIN },
    }),
    baseEnv()
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(okRes.headers.get('Cache-Control'), 'no-store');
  assert.equal(okRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(okRes.headers.get('Vary'), 'Origin');
  assert.deepEqual(await okRes.json(), {
    ok: true,
    service: 'nidhi-oauth-proxy',
    configured: true,
  });

  // Works without Origin header (e.g. curl healthcheck) without echoing CORS header
  const curlRes = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/health'),
    baseEnv()
  );
  assert.equal(curlRes.status, 200);
  assert.equal(curlRes.headers.get('Access-Control-Allow-Origin'), null);
  assert.deepEqual(await curlRes.json(), {
    ok: true,
    service: 'nidhi-oauth-proxy',
    configured: true,
  });

  // Omitting ALLOWED_ORIGINS and ALLOWED_REDIRECT_URIS falls back to Nidhi defaults
  const defaultRes = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/health', {
      headers: { Origin: LOCAL_3001 },
    }),
    {
      GOOGLE_CLIENT_ID: CLIENT_ID,
      GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
      TOKEN_CIPHER_KEY: TEST_KEY_B64,
    }
  );
  assert.equal(defaultRes.status, 200);
  assert.equal(defaultRes.headers.get('Access-Control-Allow-Origin'), LOCAL_3001);
  assert.equal((await defaultRes.json()).configured, true);

  // Missing secrets or empty/wildcard allowlists report configured: false
  const missingSecret = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/health'),
    baseEnv({ GOOGLE_CLIENT_SECRET: '' })
  );
  assert.equal((await missingSecret.json()).configured, false);

  const wildcardOrigin = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/health'),
    baseEnv({ ALLOWED_ORIGINS: '*' })
  );
  assert.equal((await wildcardOrigin.json()).configured, false);

  const emptyRedirects = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/health'),
    baseEnv({ ALLOWED_REDIRECT_URIS: '' })
  );
  assert.equal((await emptyRedirects.json()).configured, false);
});

// ---------------------------------------------------------------------------
// 3. OPTIONS CORS Allowlist, Rejection, Routing & Input Hygiene
// ---------------------------------------------------------------------------

test('Worker CORS & routing: OPTIONS allowlist/rejection, wildcard refusal, method/path/body validation', async () => {
  const handler = worker.createOAuthProxyHandler();
  const env = baseEnv();

  // All 3 default Nidhi origins pass preflight
  for (const allowedOrigin of [ORIGIN, LOCAL_3000, LOCAL_3001]) {
    const preflight = await handler.fetch(
      new Request('https://nidhi-oauth-proxy.example.workers.dev/refresh', {
        method: 'OPTIONS',
        headers: { Origin: allowedOrigin },
      }),
      env
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), allowedOrigin);
    assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
    assert.equal(preflight.headers.get('Access-Control-Allow-Headers'), 'Content-Type');
    assert.equal(preflight.headers.get('Cache-Control'), 'no-store');
  }

  // Disallowed origin fails preflight with 403 and zero CORS headers
  const badPreflight = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/exchange', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    }),
    env
  );
  assert.equal(badPreflight.status, 403);
  assert.equal(badPreflight.headers.get('Access-Control-Allow-Origin'), null);
  assert.deepEqual(await badPreflight.json(), { error: 'origin_not_allowed' });

  // Wildcard ALLOWED_ORIGINS is ignored (never reflects arbitrary origin)
  const wildcardPreflight = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/refresh', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    }),
    baseEnv({ ALLOWED_ORIGINS: '*' })
  );
  assert.equal(wildcardPreflight.status, 403);
  assert.equal(wildcardPreflight.headers.get('Access-Control-Allow-Origin'), null);

  // Unknown route -> 404, non-POST on /exchange -> 405, missing origin on POST -> 403
  const notFound = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/unknown', {
      headers: { Origin: ORIGIN },
    }),
    env
  );
  assert.equal(notFound.status, 404);
  assert.equal((await notFound.json()).error, 'not_found');

  const badMethod = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/exchange', {
      method: 'GET',
      headers: { Origin: ORIGIN },
    }),
    env
  );
  assert.equal(badMethod.status, 405);
  assert.equal((await badMethod.json()).error, 'method_not_allowed');

  const noOriginPost = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sealedRefreshToken: 'v1.a.b' }),
    }),
    env
  );
  assert.equal(noOriginPost.status, 403);
  assert.equal((await noOriginPost.json()).error, 'origin_not_allowed');

  // Misconfigured server -> 500
  const misconfigured = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/refresh', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sealedRefreshToken: 'v1.a.b' }),
    }),
    baseEnv({ TOKEN_CIPHER_KEY: 'invalid' })
  );
  assert.equal(misconfigured.status, 500);
  assert.equal((await misconfigured.json()).error, 'server_misconfigured');

  // Invalid JSON -> 400; oversized body -> 413
  const badJson = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/exchange', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: '{not-json',
    }),
    env
  );
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error, 'invalid_json');

  const hugeBody = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/exchange', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(20_000) }),
    }),
    env
  );
  assert.equal(hugeBody.status, 413);
  assert.equal((await hugeBody.json()).error, 'payload_too_large');
});

// ---------------------------------------------------------------------------
// 4. POST /exchange (ALLOWED_REDIRECT_URIS, PKCE, missing refresh_token, errors)
// ---------------------------------------------------------------------------

test('Worker /exchange: enforces ALLOWED_REDIRECT_URIS, seals refresh_token, and handles missing refresh_token', async () => {
  let googleMode = 'ok';
  const googleCalls = [];
  const handler = worker.createOAuthProxyHandler({
    now: () => 1_700_000_000_000,
    fetch: async (url, init) => {
      const params = new URLSearchParams(String(init?.body || ''));
      googleCalls.push({ url: String(url), params: Object.fromEntries(params.entries()) });

      if (googleMode === 'network_throw') {
        throw new TypeError('network down');
      }
      if (googleMode === 'google_400') {
        return jsonRes({ error: 'invalid_grant', error_description: 'Code expired' }, 400);
      }
      if (googleMode === 'google_503') {
        return jsonRes({ error: 'temporarily_unavailable' }, 503);
      }
      if (googleMode === 'missing_access') {
        return jsonRes({ expires_in: 3600, refresh_token: '1//0g-refresh' }, 200);
      }
      if (googleMode === 'missing_refresh') {
        return jsonRes({
          access_token: 'ya29.no-refresh-access',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'email profile',
        });
      }
      return jsonRes({
        access_token: 'ya29.nidhi-initial-access',
        expires_in: 3600,
        refresh_token: '1//0g-nidhi-refresh-v1',
        token_type: 'Bearer',
        scope: 'https://www.googleapis.com/auth/spreadsheets email profile',
      });
    },
  });

  // Test with omitted ALLOWED_ORIGINS & ALLOWED_REDIRECT_URIS to verify built-in Nidhi defaults
  const envWithDefaults = {
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    TOKEN_CIPHER_KEY: TEST_KEY_B64,
  };

  const postExchange = (body, origin = ORIGIN, env = envWithDefaults) =>
    handler.fetch(
      new Request('https://nidhi-oauth-proxy.example.workers.dev/exchange', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env
    );

  // Rejects clientId mismatch with Nidhi branding (no Pragya references)
  const mismatchRes = await postExchange({
    code: 'code-1',
    codeVerifier: VALID_VERIFIER,
    redirectUri: REDIRECT_PROD,
    clientId: 'wrong-client-id',
  });
  assert.equal(mismatchRes.status, 400);
  const mismatchJson = await mismatchRes.json();
  assert.equal(mismatchJson.error, 'client_id_mismatch');
  assert.match(mismatchJson.error_description, /Nidhi/);
  assert.doesNotMatch(mismatchJson.error_description, /Pragya/i);

  // Rejects bad code and bad PKCE verifier
  assert.equal(
    (
      await (
        await postExchange({
          code: '',
          codeVerifier: VALID_VERIFIER,
          redirectUri: REDIRECT_PROD,
          clientId: CLIENT_ID,
        })
      ).json()
    ).error,
    'invalid_code'
  );
  assert.equal(
    (
      await (
        await postExchange({
          code: 'code-1',
          codeVerifier: 'too-short',
          redirectUri: REDIRECT_PROD,
          clientId: CLIENT_ID,
        })
      ).json()
    ).error,
    'invalid_code_verifier'
  );

  // Strict ALLOWED_REDIRECT_URIS: rejects unrelated path on saimanoj01.github.io, missing slash, query/hash, cross-origin
  const disallowedRedirects = [
    'https://saimanoj01.github.io/pragya/',
    'https://saimanoj01.github.io/',
    'https://saimanoj01.github.io/expense',
    'https://saimanoj01.github.io/expense/?foo=bar',
    'https://saimanoj01.github.io/expense/#hash',
    'https://user:pass@saimanoj01.github.io/expense/',
    'https://evil.example/expense/',
    'http://saimanoj01.github.io/expense/',
  ];
  for (const badUri of disallowedRedirects) {
    const res = await postExchange({
      code: 'code-1',
      codeVerifier: VALID_VERIFIER,
      redirectUri: badUri,
      clientId: CLIENT_ID,
    });
    assert.equal(res.status, 400, `redirectUri ${badUri} must be rejected`);
    assert.equal((await res.json()).error, 'invalid_redirect_uri');
  }
  assert.equal(googleCalls.length, 0, 'Google token endpoint must not be called on rejected inputs');

  // Valid prod exchange succeeds, seals refresh_token, never exposes raw refresh_token
  const okRes = await postExchange({
    code: 'auth-code-prod',
    codeVerifier: VALID_VERIFIER,
    redirectUri: REDIRECT_PROD,
    clientId: CLIENT_ID,
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('Cache-Control'), 'no-store');
  const okData = await okRes.json();
  assert.equal(okData.access_token, 'ya29.nidhi-initial-access');
  assert.equal(okData.expires_in, 3600);
  assert.equal(okData.token_type, 'Bearer');
  assert.equal(okData.refresh_token, undefined, 'Raw refresh_token must never be returned');
  assert.match(okData.sealed_refresh_token, /^v1\./);
  assert.equal(googleCalls[0].url, 'https://oauth2.googleapis.com/token');
  assert.deepEqual(googleCalls[0].params, {
    grant_type: 'authorization_code',
    code: 'auth-code-prod',
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    redirect_uri: REDIRECT_PROD,
    code_verifier: VALID_VERIFIER,
  });

  // Localhost dev redirect URIs (3000 & 3001 with trailing slash) also succeed
  for (const localOrigin of [LOCAL_3000, LOCAL_3001]) {
    const localRes = await postExchange(
      {
        code: 'auth-code-local',
        codeVerifier: VALID_VERIFIER,
        redirectUri: `${localOrigin}/`,
        clientId: CLIENT_ID,
      },
      localOrigin
    );
    assert.equal(localRes.status, 200, `${localOrigin}/ must be accepted`);
  }

  // Missing refresh_token from Google: returns 200 with access_token and omits sealed_refresh_token
  googleMode = 'missing_refresh';
  const noRefreshRes = await postExchange({
    code: 'auth-code-no-rt',
    codeVerifier: VALID_VERIFIER,
    redirectUri: REDIRECT_PROD,
    clientId: CLIENT_ID,
  });
  assert.equal(noRefreshRes.status, 200);
  const noRefreshData = await noRefreshRes.json();
  assert.equal(noRefreshData.access_token, 'ya29.no-refresh-access');
  assert.equal(noRefreshData.sealed_refresh_token, undefined);
  assert.equal('sealed_refresh_token' in noRefreshData, false);

  // Missing access_token from Google -> 502
  googleMode = 'missing_access';
  const noAccessRes = await postExchange({
    code: 'auth-code-no-at',
    codeVerifier: VALID_VERIFIER,
    redirectUri: REDIRECT_PROD,
    clientId: CLIENT_ID,
  });
  assert.equal(noAccessRes.status, 502);
  assert.equal((await noAccessRes.json()).error, 'missing_access_token');

  // Google 400 invalid_grant -> 400 (non-transient)
  googleMode = 'google_400';
  const err400 = await postExchange({
    code: 'expired-code',
    codeVerifier: VALID_VERIFIER,
    redirectUri: REDIRECT_PROD,
    clientId: CLIENT_ID,
  });
  assert.equal(err400.status, 400);
  assert.deepEqual(await err400.json(), {
    error: 'invalid_grant',
    error_description: 'Code expired',
  });

  // Google 503 & fetch failure -> 502 with transient: true
  googleMode = 'google_503';
  const err503 = await postExchange({
    code: 'code-503',
    codeVerifier: VALID_VERIFIER,
    redirectUri: REDIRECT_PROD,
    clientId: CLIENT_ID,
  });
  assert.equal(err503.status, 502);
  assert.equal((await err503.json()).transient, true);

  googleMode = 'network_throw';
  const errNet = await postExchange({
    code: 'code-net',
    codeVerifier: VALID_VERIFIER,
    redirectUri: REDIRECT_PROD,
    clientId: CLIENT_ID,
  });
  assert.equal(errNet.status, 502);
  assert.deepEqual(await errNet.json(), { error: 'upstream_error', transient: true });
});

// ---------------------------------------------------------------------------
// 5. POST /refresh (rotation, permanent invalid_grant vs transient) & POST /revoke
// ---------------------------------------------------------------------------

test('Worker /refresh and /revoke: unseal, rotation, permanent invalid_grant vs transient errors, and best-effort revoke', async () => {
  const env = baseEnv();
  const key = await worker.importCipherKey(TEST_KEY_B64);
  const sealedV1 = await worker.sealRefreshToken(
    { refreshToken: '1//0g-nidhi-refresh-v1', issuedAt: 1_700_000_000_000 },
    key,
    ORIGIN,
    CLIENT_ID
  );

  let googleMode = 'ok';
  const googleCalls = [];
  const handler = worker.createOAuthProxyHandler({
    now: () => 1_700_000_050_000,
    fetch: async (url, init) => {
      const params = new URLSearchParams(String(init?.body || ''));
      googleCalls.push({ url: String(url), params: Object.fromEntries(params.entries()) });

      if (String(url).includes('/revoke')) {
        if (googleMode === 'revoke_throw') {
          throw new TypeError('revoke network error');
        }
        return new Response('', { status: 200 });
      }

      if (googleMode === 'network_throw') {
        throw new TypeError('upstream unreachable');
      }
      if (googleMode === 'invalid_grant') {
        return jsonRes(
          { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
          400
        );
      }
      if (googleMode === 'unauthorized_client') {
        return jsonRes({ error: 'unauthorized_client' }, 401);
      }
      if (googleMode === 'google_503') {
        return jsonRes({ error: 'temporarily_unavailable' }, 503);
      }
      if (googleMode === 'missing_access') {
        return jsonRes({ expires_in: 3600 }, 200);
      }
      if (googleMode === 'rotate') {
        return jsonRes({
          access_token: 'ya29.rotated-access',
          expires_in: 3600,
          refresh_token: '1//0g-nidhi-refresh-v2',
          token_type: 'Bearer',
        });
      }
      return jsonRes({
        access_token: 'ya29.refreshed-access',
        expires_in: 3599,
        token_type: 'Bearer',
      });
    },
  });

  const postRefresh = (sealedRefreshToken, origin = ORIGIN) =>
    handler.fetch(
      new Request('https://nidhi-oauth-proxy.example.workers.dev/refresh', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sealedRefreshToken, clientId: CLIENT_ID }),
      }),
      env
    );

  // 1. Standard refresh without rotation
  const r1 = await postRefresh(sealedV1);
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.equal(d1.access_token, 'ya29.refreshed-access');
  assert.equal(d1.expires_in, 3599);
  assert.equal(d1.sealed_refresh_token, undefined);
  assert.equal(googleCalls[0].params.refresh_token, '1//0g-nidhi-refresh-v1');

  // 2. Refresh with refresh_token rotation returns new sealed_refresh_token
  googleMode = 'rotate';
  const r2 = await postRefresh(sealedV1);
  assert.equal(r2.status, 200);
  const d2 = await r2.json();
  assert.equal(d2.access_token, 'ya29.rotated-access');
  assert.match(d2.sealed_refresh_token, /^v1\./);
  assert.notEqual(d2.sealed_refresh_token, sealedV1);
  assert.equal(d2.refresh_token, undefined);

  // 3. Invalid / tampered / cross-origin sealed token -> 401 { error: 'invalid_sealed_token', revoked: true }
  const badSealed = await postRefresh('v1.tampered.token');
  assert.equal(badSealed.status, 401);
  assert.deepEqual(await badSealed.json(), { error: 'invalid_sealed_token', revoked: true });

  // Token sealed for ORIGIN cannot be refreshed from LOCAL_3000 (AAD origin mismatch)
  const crossOriginSealed = await postRefresh(sealedV1, LOCAL_3000);
  assert.equal(crossOriginSealed.status, 401);
  assert.deepEqual(await crossOriginSealed.json(), {
    error: 'invalid_sealed_token',
    revoked: true,
  });

  // 4. Permanent upstream errors -> 401 { revoked: true }
  googleMode = 'invalid_grant';
  const revokedRes = await postRefresh(d2.sealed_refresh_token);
  assert.equal(revokedRes.status, 401);
  assert.deepEqual(await revokedRes.json(), {
    error: 'invalid_grant',
    error_description: 'Token has been expired or revoked.',
    revoked: true,
  });

  googleMode = 'unauthorized_client';
  const unauthRes = await postRefresh(d2.sealed_refresh_token);
  assert.equal(unauthRes.status, 401);
  assert.deepEqual(await unauthRes.json(), {
    error: 'unauthorized_client',
    revoked: true,
  });

  // 5. Transient upstream errors -> 502 { transient: true }
  googleMode = 'google_503';
  const res503 = await postRefresh(d2.sealed_refresh_token);
  assert.equal(res503.status, 502);
  assert.deepEqual(await res503.json(), {
    error: 'temporarily_unavailable',
    transient: true,
  });

  googleMode = 'network_throw';
  const resNet = await postRefresh(d2.sealed_refresh_token);
  assert.equal(resNet.status, 502);
  assert.deepEqual(await resNet.json(), {
    error: 'upstream_error',
    transient: true,
  });

  googleMode = 'missing_access';
  const resMissingAt = await postRefresh(d2.sealed_refresh_token);
  assert.equal(resMissingAt.status, 502);
  assert.deepEqual(await resMissingAt.json(), {
    error: 'missing_access_token',
    transient: true,
  });

  // 6. POST /revoke unseals rotated token and revokes raw refresh_token with Google
  googleMode = 'ok';
  const revokeRes = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/revoke', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sealedRefreshToken: d2.sealed_refresh_token,
        clientId: CLIENT_ID,
      }),
    }),
    env
  );
  assert.equal(revokeRes.status, 200);
  assert.deepEqual(await revokeRes.json(), { ok: true });
  const revokeCall = googleCalls[googleCalls.length - 1];
  assert.equal(revokeCall.url, 'https://oauth2.googleapis.com/revoke');
  assert.equal(revokeCall.params.token, '1//0g-nidhi-refresh-v2');

  // 7. POST /revoke with invalid token returns 200 { ok: true } without calling Google
  const callsBeforeBadRevoke = googleCalls.length;
  const badRevokeRes = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/revoke', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sealedRefreshToken: 'v1.bad.token', clientId: CLIENT_ID }),
    }),
    env
  );
  assert.equal(badRevokeRes.status, 200);
  assert.deepEqual(await badRevokeRes.json(), { ok: true });
  assert.equal(googleCalls.length, callsBeforeBadRevoke);

  // 8. POST /revoke swallows upstream network errors (best-effort)
  googleMode = 'revoke_throw';
  const netRevokeRes = await handler.fetch(
    new Request('https://nidhi-oauth-proxy.example.workers.dev/revoke', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sealedRefreshToken: d2.sealed_refresh_token, clientId: CLIENT_ID }),
    }),
    env
  );
  assert.equal(netRevokeRes.status, 200);
  assert.deepEqual(await netRevokeRes.json(), { ok: true });
});
