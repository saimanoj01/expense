import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');

const {
  parseOAuthCallbackHash,
  validateOAuthCsrfState,
  generateOAuthCsrfState,
} = await import(pathToFileURL(path.join(repoRoot, 'src/utils/oauth.ts')).href);

test('parseOAuthCallbackHash extracts state when Google returns state before access_token', () => {
  const googleHash =
    '#state=550e8400-e29b-41d4-a716-446655440000' +
    '&access_token=ya29.a0AXooCgTestToken123' +
    '&token_type=Bearer' +
    '&expires_in=3599' +
    '&scope=email%20profile%20https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fspreadsheets' +
    '&authuser=0&prompt=none';

  const parsed = parseOAuthCallbackHash(googleHash);
  assert.equal(parsed.state, '550e8400-e29b-41d4-a716-446655440000');
  assert.equal(parsed.accessToken, 'ya29.a0AXooCgTestToken123');
  assert.equal(parsed.expiresIn, '3599');
  assert.equal(parsed.error, null);
  assert.equal(
    validateOAuthCsrfState('550e8400-e29b-41d4-a716-446655440000', parsed.state),
    true
  );
});

test('parseOAuthCallbackHash handles access_token before state and URL-encoded state values', () => {
  const hash =
    '#access_token=google-oauth-token-123&token_type=Bearer&expires_in=3600&state=abc%2F123%2Bxyz';
  const parsed = parseOAuthCallbackHash(hash);

  assert.equal(parsed.accessToken, 'google-oauth-token-123');
  assert.equal(parsed.state, 'abc/123+xyz');
  assert.equal(parsed.expiresIn, '3600');
  assert.equal(parsed.error, null);
});

test('parseOAuthCallbackHash handles nested fragments, route-prefixed callbacks, and error hashes', () => {
  const nested = parseOAuthCallbackHash('#/month/2026-12#state=st-1&access_token=tok-1&expires_in=1800');
  assert.equal(nested.state, 'st-1');
  assert.equal(nested.accessToken, 'tok-1');
  assert.equal(nested.expiresIn, '1800');

  const routePrefixed = parseOAuthCallbackHash('#/callback?state=st-2&access_token=tok-2');
  assert.equal(routePrefixed.state, 'st-2');
  assert.equal(routePrefixed.accessToken, 'tok-2');

  const denied = parseOAuthCallbackHash('#state=st-3&error=access_denied');
  assert.equal(denied.error, 'access_denied');
  assert.equal(denied.state, 'st-3');
  assert.equal(denied.accessToken, null);
});

test('parseOAuthCallbackHash ignores normal SPA hash routes and search text containing access_token=', () => {
  for (const routeHash of [
    '',
    '#',
    '#/',
    '#/month/2026-12',
    '#/transactions?month=2026-12&q=access_token=not-an-oauth-callback',
  ]) {
    const parsed = parseOAuthCallbackHash(routeHash);
    assert.equal(parsed.accessToken, null, `Expected null accessToken for ${routeHash}`);
    assert.equal(parsed.state, null, `Expected null state for ${routeHash}`);
    assert.equal(parsed.error, null, `Expected null error for ${routeHash}`);
  }
});

test('validateOAuthCsrfState enforces strict non-empty equality', () => {
  assert.equal(validateOAuthCsrfState('abc', 'abc'), true);
  assert.equal(validateOAuthCsrfState('abc', 'xyz'), false);
  assert.equal(validateOAuthCsrfState('abc', null), false);
  assert.equal(validateOAuthCsrfState(null, 'abc'), false);
  assert.equal(validateOAuthCsrfState('', ''), false);
  assert.equal(validateOAuthCsrfState(undefined, 'abc'), false);
});

test('generateOAuthCsrfState creates unique non-empty tokens', () => {
  const a = generateOAuthCsrfState();
  const b = generateOAuthCsrfState();
  assert.ok(a.length >= 16, 'Expected CSRF token with sufficient length');
  assert.ok(b.length >= 16, 'Expected CSRF token with sufficient length');
  assert.notEqual(a, b);
});
