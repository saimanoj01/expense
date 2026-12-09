import { test, expect, type Page, type Route } from '@playwright/test';

const TEST_CLIENT_ID =
  process.env.VITE_GOOGLE_CLIENT_ID || 'test-nidhi-client-id.apps.googleusercontent.com';
const TEST_PROXY_URL = 'https://oauth-proxy.nidhi.test';
const TEST_USER = {
  email: 'nidhi.tester@example.com',
  name: 'Nidhi Tester',
};
const TEST_PROJECT = {
  id: 'sheet-nidhi-1',
  name: 'Main Budget',
  spreadsheetId: 'sheet-nidhi-1',
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockTransactionRow {
  id: string;
  date: string;
  category: string;
  amount: number;
  type: 'expense' | 'income' | 'transfer';
  description: string;
  spendingBucket?: 'fixed' | 'flexible' | 'non-monthly';
}

function buildBatchGetPayload(txs: MockTransactionRow[]) {
  return {
    spreadsheetId: TEST_PROJECT.spreadsheetId,
    valueRanges: [
      {
        range: 'Transactions!A:L',
        values: [
          [
            'id',
            'date',
            'category',
            'subCategory',
            'amount',
            'type',
            'description',
            'notes',
            'labels',
            'hash',
            'spendingBucket',
            'meta',
          ],
          ...txs.map(t => [
            t.id,
            t.date,
            t.category,
            '',
            String(t.amount),
            t.type,
            t.description,
            '',
            '[]',
            `hash-${t.id}`,
            t.spendingBucket || 'flexible',
            '',
          ]),
        ],
      },
      {
        range: 'Categories!A:F',
        values: [['id', 'name', 'color', 'emoji', 'parentId', 'defaultBucket']],
      },
      {
        range: 'Budgets!A:B',
        values: [
          ['category', 'amount'],
          ['food', '600'],
        ],
      },
      {
        range: 'Locks!A:C',
        values: [['month', 'locked', 'lockedAt']],
      },
      {
        range: 'Notes!A:B',
        values: [['key', 'value']],
      },
    ],
  };
}

interface SeedGoogleSessionOptions {
  token: string;
  expiresAtMs: number;
  sealedToken?: string;
  user?: { email: string; name: string };
  projects?: Array<{ id: string; name: string; spreadsheetId: string }>;
  activeProjectId?: string;
  pendingTx?: Record<string, unknown>;
  installTimeOffset?: boolean;
  trackDomSelectors?: string[];
}

async function configureProxyEnv(
  page: Page,
  options: {
    installTimeOffset?: boolean;
    trackDomSelectors?: string[];
  } = {}
) {
  await page.addInitScript(
    ({ clientId, proxyUrl, installTimeOffset, trackDomSelectors }) => {
      const win = window as unknown as Record<string, unknown>;
      win.__PLAYWRIGHT__ = true;
      win.VITE_GOOGLE_CLIENT_ID = clientId;
      window.localStorage.setItem('expense_google_auth_proxy_url', proxyUrl);

      if (installTimeOffset) {
        win.__TEST_TIME_OFFSET_MS__ = 0;
        const realNow = Date.now.bind(Date);
        Date.now = () => realNow() + Number(win.__TEST_TIME_OFFSET_MS__ || 0);
      }

      if (trackDomSelectors && trackDomSelectors.length > 0) {
        const seen: Record<string, boolean> = {};
        for (const sel of trackDomSelectors) {
          seen[sel] = false;
        }
        win.__TIER18_SEEN_SELECTORS__ = seen;

        const scan = () => {
          for (const sel of trackDomSelectors) {
            if (!seen[sel] && document.querySelector(sel)) {
              seen[sel] = true;
            }
          }
        };

        const observer = new MutationObserver(scan);
        const startObserver = () => {
          scan();
          if (document.documentElement) {
            observer.observe(document.documentElement, {
              childList: true,
              subtree: true,
              attributes: true,
            });
          }
        };

        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', startObserver, { once: true });
        } else {
          startObserver();
        }
      }
    },
    {
      clientId: TEST_CLIENT_ID,
      proxyUrl: TEST_PROXY_URL,
      installTimeOffset: Boolean(options.installTimeOffset),
      trackDomSelectors: options.trackDomSelectors || [],
    }
  );
}

async function seedGoogleSession(page: Page, seed: SeedGoogleSessionOptions) {
  await configureProxyEnv(page, {
    installTimeOffset: seed.installTimeOffset,
    trackDomSelectors: seed.trackDomSelectors,
  });

  await page.addInitScript(
    ({ clientId, proxyUrl, s }) => {
      window.localStorage.setItem('pref_mock_mode', 'false');
      window.localStorage.removeItem('expense_mock_session');
      window.localStorage.setItem('expense_google_token', s.token);
      window.localStorage.setItem(
        'expense_google_token_expires_at',
        JSON.stringify({ token: s.token, expiresAt: s.expiresAtMs })
      );
      const user = s.user || { email: 'nidhi.tester@example.com', name: 'Nidhi Tester' };
      window.localStorage.setItem('expense_google_user', JSON.stringify(user));

      const projects = s.projects || [
        { id: 'sheet-nidhi-1', name: 'Main Budget', spreadsheetId: 'sheet-nidhi-1' },
      ];
      window.localStorage.setItem('expense_google_projects', JSON.stringify(projects));
      window.localStorage.setItem(
        'expense_active_project_id',
        s.activeProjectId || projects[0].id
      );

      if (s.sealedToken) {
        window.localStorage.setItem(
          'expense_google_sealed_refresh_v1',
          JSON.stringify({
            v: 1,
            sealedToken: s.sealedToken,
            clientId,
            proxyUrl,
            email: user.email,
            updatedAt: Date.now() - 86_400_000,
          })
        );
      }

      if (s.pendingTx) {
        const serialized = JSON.stringify(s.pendingTx);
        window.localStorage.setItem('expense_oauth_pending_tx_v1', serialized);
        window.sessionStorage.setItem('expense_oauth_pending_tx_v1', serialized);
      }
    },
    { clientId: TEST_CLIENT_ID, proxyUrl: TEST_PROXY_URL, s: seed }
  );
}

async function mockGoogleUserInfo(
  page: Page,
  user: { email: string; name: string } = TEST_USER
) {
  await page.route(/googleapis\.com\/oauth2\/v[23]\/userinfo/, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(user),
    });
  });
}

async function mockGoogleDriveAndSheets(
  page: Page,
  options: {
    txs: MockTransactionRow[];
    onDriveRequest?: (route: Route) => Promise<boolean>;
    onBatchGetRequest?: (route: Route) => Promise<boolean>;
  }
) {
  await page.route(/googleapis\.com\/drive\/v3\/files/, async route => {
    if (options.onDriveRequest && (await options.onDriveRequest(route))) {
      return;
    }
    const url = route.request().url();
    if (url.includes('fields=modifiedTime')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ modifiedTime: '2026-11-15T10:00:00.000Z' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        files: [{ id: TEST_PROJECT.spreadsheetId, name: `Nidhi - ${TEST_PROJECT.name}` }],
      }),
    });
  });

  await page.route(/sheets\.googleapis\.com\/v4\/spreadsheets\/.*\/values:batchGet/, async route => {
    if (options.onBatchGetRequest && (await options.onBatchGetRequest(route))) {
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(buildBatchGetPayload(options.txs)),
    });
  });
}

test.describe('Tier 18: OAuth Login Persistence (PKCE + Sealed Refresh Proxy)', () => {
  test('1. PKCE login survives Android Custom Tab sessionStorage wipe and restores return hash', async ({
    page,
  }) => {
    await configureProxyEnv(page);
    await mockGoogleUserInfo(page);
    await mockGoogleDriveAndSheets(page, {
      txs: [
        {
          id: 'tx-pkce-1',
          date: '2026-11-12',
          category: 'food',
          amount: 125,
          type: 'expense',
          description: 'PKCE Restored Groceries',
          spendingBucket: 'flexible',
        },
      ],
    });

    let exchangeCalls = 0;
    let exchangeBody: Record<string, unknown> | null = null;
    await page.route(`${TEST_PROXY_URL}/exchange`, async route => {
      exchangeCalls += 1;
      exchangeBody = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          access_token: 'ya29.pkce-fresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
          sealed_refresh_token: 'v1.pkce-iv.pkce-ct-initial',
        }),
      });
    });

    await page.goto('/#/month/2026-11');
    const googleLoginBtn = page.getByTestId('google-login-btn');
    await expect(googleLoginBtn).toBeVisible();
    await googleLoginBtn.click();

    // Wait for async PKCE generation + auth URL capture
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __LAST_OAUTH_URL__?: string }).__LAST_OAUTH_URL__ || ''
        )
      )
      .toContain('accounts.google.com/o/oauth2/v2/auth');

    const lastOAuthUrl = await page.evaluate(
      () => (window as unknown as { __LAST_OAUTH_URL__?: string }).__LAST_OAUTH_URL__ || ''
    );
    const parsedAuthUrl = new URL(lastOAuthUrl);
    expect(parsedAuthUrl.searchParams.get('response_type')).toBe('code');
    expect(parsedAuthUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsedAuthUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(parsedAuthUrl.searchParams.get('access_type')).toBe('offline');
    expect(parsedAuthUrl.searchParams.get('prompt')).toBe('consent');
    const state = parsedAuthUrl.searchParams.get('state') || '';
    expect(state.length).toBeGreaterThan(10);

    // Read pending PKCE transaction from localStorage before wiping sessionStorage
    const pendingBeforeWipe = await page.evaluate(() => {
      const raw = window.localStorage.getItem('expense_oauth_pending_tx_v1');
      return raw ? JSON.parse(raw) : null;
    });
    expect(pendingBeforeWipe).not.toBeNull();
    expect(pendingBeforeWipe.codeVerifier).toBeTruthy();
    expect(pendingBeforeWipe.returnHash).toBe('#/month/2026-11');

    // Simulate Android Chrome Custom Tab killing the PWA process and wiping sessionStorage
    const storageAfterWipe = await page.evaluate(() => {
      window.sessionStorage.clear();
      return {
        sessionLen: window.sessionStorage.length,
        localPendingPresent: Boolean(window.localStorage.getItem('expense_oauth_pending_tx_v1')),
      };
    });
    expect(storageAfterWipe.sessionLen).toBe(0);
    expect(storageAfterWipe.localPendingPresent).toBe(true);

    // Simulate OAuth callback redirect back to the app root with ?code=&state=
    await page.goto(`/?code=mock-pkce-code&state=${encodeURIComponent(state)}`);

    await expect(page.getByTestId('dashboard-header')).toBeVisible();
    await expect(page.getByTestId('kpi-total-expenses')).toContainText('$125.00');

    expect(exchangeCalls).toBe(1);
    expect(exchangeBody).toMatchObject({
      code: 'mock-pkce-code',
      codeVerifier: pendingBeforeWipe.codeVerifier,
      redirectUri: pendingBeforeWipe.redirectUri,
      clientId: TEST_CLIENT_ID,
    });

    const postCallbackState = await page.evaluate(() => ({
      search: window.location.search,
      hash: window.location.hash,
      token: window.localStorage.getItem('expense_google_token'),
      sealedRaw: window.localStorage.getItem('expense_google_sealed_refresh_v1'),
      localPending: window.localStorage.getItem('expense_oauth_pending_tx_v1'),
      sessionPending: window.sessionStorage.getItem('expense_oauth_pending_tx_v1'),
    }));
    expect(postCallbackState.search).toBe('');
    expect(postCallbackState.hash).toBe('#/month/2026-11');
    expect(postCallbackState.token).toBe('ya29.pkce-fresh-token');
    expect(postCallbackState.localPending).toBeNull();
    expect(postCallbackState.sessionPending).toBeNull();

    const sealedRecord = JSON.parse(postCallbackState.sealedRaw || 'null');
    expect(sealedRecord).toMatchObject({
      v: 1,
      sealedToken: 'v1.pkce-iv.pkce-ct-initial',
      clientId: TEST_CLIENT_ID,
      proxyUrl: TEST_PROXY_URL,
      email: TEST_USER.email,
    });

    // Settings -> Account must display Auto-Refresh Active badge
    await page.getByTestId('nav-item-settings').click();
    await expect(page.getByTestId('settings-section-account')).toBeVisible();
    const badge = page.getByTestId('auth-persistence-badge');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute('data-status', 'auto-refresh');
    await expect(badge).toContainText('Auto-Refresh Active');
  });

  test('2. Cold-boot expired token silently refreshes with zero login flash and rotates sealed refresh token', async ({
    page,
  }) => {
    await seedGoogleSession(page, {
      token: 'ya29.expired-cold-boot-token',
      expiresAtMs: Date.now() - 120_000,
      sealedToken: 'v1.initial-iv.initial-ct',
      trackDomSelectors: ['[data-testid="google-login-btn"]'],
    });
    await mockGoogleUserInfo(page);

    const sheetAuthHeaders: string[] = [];
    await mockGoogleDriveAndSheets(page, {
      txs: [
        {
          id: 'tx-boot-1',
          date: '2026-11-10',
          category: 'food',
          amount: 210,
          type: 'expense',
          description: 'Cold Boot Sync Dinner',
          spendingBucket: 'flexible',
        },
      ],
      onBatchGetRequest: async route => {
        sheetAuthHeaders.push(route.request().headers()['authorization'] || '');
        return false;
      },
    });

    const refreshStarted = createDeferred<void>();
    const releaseRefresh = createDeferred<void>();
    let refreshCount = 0;
    let refreshBody: Record<string, unknown> | null = null;

    await page.route(`${TEST_PROXY_URL}/refresh`, async route => {
      refreshCount += 1;
      refreshBody = route.request().postDataJSON() as Record<string, unknown>;
      refreshStarted.resolve();
      await releaseRefresh.promise;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          access_token: 'ya29.rotated-fresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
          sealed_refresh_token: 'v1.rotated-iv.rotated-ct',
        }),
      });
    });

    await page.goto('/#/month/2026-11');
    await refreshStarted.promise;

    // While refresh is held in-flight, recovering screen MUST be visible and login button MUST NOT appear
    await expect(page.getByTestId('auth-recovering-screen')).toBeVisible();
    await expect(page.getByTestId('google-login-btn')).not.toBeVisible();
    await expect(page.getByTestId('mock-login-btn')).not.toBeVisible();

    // Release refresh response with rotated sealed token
    releaseRefresh.resolve();

    await expect(page.getByTestId('auth-recovering-screen')).not.toBeVisible();
    await expect(page.getByTestId('dashboard-header')).toBeVisible();
    await expect(page.getByTestId('kpi-total-expenses')).toContainText('$210.00');

    expect(refreshCount).toBe(1);
    expect(refreshBody).toMatchObject({
      sealedRefreshToken: 'v1.initial-iv.initial-ct',
      clientId: TEST_CLIENT_ID,
    });
    expect(sheetAuthHeaders).toEqual(['Bearer ya29.rotated-fresh-token']);

    const storageAfterBoot = await page.evaluate(() => ({
      token: window.localStorage.getItem('expense_google_token'),
      expiresAtRaw: window.localStorage.getItem('expense_google_token_expires_at'),
      sealedRaw: window.localStorage.getItem('expense_google_sealed_refresh_v1'),
      loginBtnSeen: (
        window as unknown as { __TIER18_SEEN_SELECTORS__?: Record<string, boolean> }
      ).__TIER18_SEEN_SELECTORS__?.['[data-testid="google-login-btn"]'],
    }));
    expect(storageAfterBoot.loginBtnSeen).toBe(false);
    expect(storageAfterBoot.token).toBe('ya29.rotated-fresh-token');
    const expiresObj = JSON.parse(storageAfterBoot.expiresAtRaw || 'null');
    expect(expiresObj.token).toBe('ya29.rotated-fresh-token');
    expect(expiresObj.expiresAt).toBeGreaterThan(Date.now());
    const rotatedSealed = JSON.parse(storageAfterBoot.sealedRaw || 'null');
    expect(rotatedSealed.sealedToken).toBe('v1.rotated-iv.rotated-ct');
  });

  test('3. Mid-session 401 triggers single silent rotation and transparent Sheets replay without session-expired modal', async ({
    page,
  }) => {
    await seedGoogleSession(page, {
      token: 'stale-tok',
      expiresAtMs: Date.now() + 30 * 60_000,
      sealedToken: 'v1.midsession-iv.midsession-ct',
      trackDomSelectors: ['[data-testid="session-expired-modal"]'],
    });
    await mockGoogleUserInfo(page);

    let refreshCount = 0;
    await page.route(`${TEST_PROXY_URL}/refresh`, async route => {
      refreshCount += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          access_token: 'refreshed-tok',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      });
    });

    const batchGetAuthHeaders: string[] = [];
    const replayPayload = buildBatchGetPayload([
      {
        id: 'tx-replay-1',
        date: '2026-11-14',
        category: 'food',
        amount: 345,
        type: 'expense',
        description: 'Transparent Replay Dinner',
        spendingBucket: 'flexible',
      },
    ]);

    await mockGoogleDriveAndSheets(page, {
      txs: [],
      onBatchGetRequest: async route => {
        const auth = route.request().headers()['authorization'] || '';
        batchGetAuthHeaders.push(auth);
        if (auth === 'Bearer stale-tok') {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }),
          });
          return true;
        }
        if (auth === 'Bearer refreshed-tok') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(replayPayload),
          });
          return true;
        }
        await route.fulfill({ status: 403, body: JSON.stringify({ error: 'unexpected_token' }) });
        return true;
      },
    });

    await page.goto('/#/month/2026-11');
    await expect(page.getByTestId('dashboard-header')).toBeVisible();
    await expect(page.getByTestId('kpi-total-expenses')).toContainText('$345.00');

    expect(refreshCount).toBe(1);
    expect(batchGetAuthHeaders).toEqual(['Bearer stale-tok', 'Bearer refreshed-tok']);
    await expect(page.getByTestId('session-expired-modal')).not.toBeVisible();

    // Triggering a manual refresh afterward reuses refreshed-tok with zero extra /refresh calls
    const manualSyncBatchGet = page.waitForRequest(req =>
      req.url().includes('/values:batchGet')
    );
    await page.getByTestId('header-refresh-sync-btn').click();
    const manualReq = await manualSyncBatchGet;
    expect(manualReq.headers()['authorization']).toBe('Bearer refreshed-tok');
    expect(refreshCount).toBe(1);

    const stateAfterReplay = await page.evaluate(() => ({
      token: window.localStorage.getItem('expense_google_token'),
      modalEverSeen: (
        window as unknown as { __TIER18_SEEN_SELECTORS__?: Record<string, boolean> }
      ).__TIER18_SEEN_SELECTORS__?.['[data-testid="session-expired-modal"]'],
    }));
    expect(stateAfterReplay.token).toBe('refreshed-tok');
    expect(stateAfterReplay.modalEverSeen).toBe(false);
  });

  test('4. visibilitychange (>60s) proactively renews near-expiry token before Sheets batchGet sync', async ({
    page,
  }) => {
    await seedGoogleSession(page, {
      token: 'near-expiry-tok',
      expiresAtMs: Date.now() + 2 * 60_000,
      sealedToken: 'v1.vis-iv.vis-ct',
      installTimeOffset: true,
    });
    await mockGoogleUserInfo(page);

    let recordingPostResume = false;
    const postResumeEvents: string[] = [];
    const postResumeBatchAuths: string[] = [];
    let refreshCount = 0;

    const refreshStarted = createDeferred<void>();
    const releaseRefresh = createDeferred<void>();
    const postResumeBatchDone = createDeferred<void>();

    await page.route(`${TEST_PROXY_URL}/refresh`, async route => {
      refreshCount += 1;
      if (recordingPostResume) {
        postResumeEvents.push('POST /refresh');
        refreshStarted.resolve();
        await releaseRefresh.promise;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          access_token: 'proactive-refreshed-tok',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      });
    });

    const initialPayload = buildBatchGetPayload([
      {
        id: 'tx-vis-1',
        date: '2026-11-05',
        category: 'food',
        amount: 88,
        type: 'expense',
        description: 'Initial Coffee',
        spendingBucket: 'flexible',
      },
    ]);
    const refreshedPayload = buildBatchGetPayload([
      {
        id: 'tx-vis-1',
        date: '2026-11-05',
        category: 'food',
        amount: 88,
        type: 'expense',
        description: 'Initial Coffee',
        spendingBucket: 'flexible',
      },
      {
        id: 'tx-vis-2',
        date: '2026-11-16',
        category: 'food',
        amount: 111,
        type: 'expense',
        description: 'Synced After Visibility Resume',
        spendingBucket: 'flexible',
      },
    ]);

    await mockGoogleDriveAndSheets(page, {
      txs: [],
      onBatchGetRequest: async route => {
        const auth = route.request().headers()['authorization'] || '';
        if (recordingPostResume) {
          postResumeEvents.push('GET values:batchGet');
          postResumeBatchAuths.push(auth);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(refreshedPayload),
          });
          postResumeBatchDone.resolve();
          return true;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(initialPayload),
        });
        return true;
      },
    });

    await page.goto('/#/month/2026-11');
    await expect(page.getByTestId('dashboard-header')).toBeVisible();
    await expect(page.getByTestId('kpi-total-expenses')).toContainText('$88.00');
    expect(refreshCount).toBe(0);

    // Begin tracking post-resume sequence and simulate tab hidden >60s then returning visible
    recordingPostResume = true;
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));

      // Advance Date.now() by 65 seconds (> 60s threshold) while token remains inside 5-min proactive window
      (window as unknown as { __TEST_TIME_OFFSET_MS__?: number }).__TEST_TIME_OFFSET_MS__ =
        65_000;

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await refreshStarted.promise;
    // While POST /refresh is held in-flight, Sheets batchGet MUST NOT have fired yet
    expect(postResumeEvents).toEqual(['POST /refresh']);

    releaseRefresh.resolve();
    await postResumeBatchDone.promise;

    expect(refreshCount).toBe(1);
    expect(postResumeEvents[0]).toBe('POST /refresh');
    expect(postResumeEvents.indexOf('POST /refresh')).toBeLessThan(
      postResumeEvents.indexOf('GET values:batchGet')
    );
    expect(postResumeBatchAuths).toEqual(['Bearer proactive-refreshed-tok']);
    await expect(page.getByTestId('kpi-total-expenses')).toContainText('$199.00');
  });

  test('5. Offline / Proxy 503 preserves credentials with offline banner and auto-recovers on online event', async ({
    page,
  }) => {
    await seedGoogleSession(page, {
      token: 'ya29.expired-offline-tok',
      expiresAtMs: Date.now() - 120_000,
      sealedToken: 'v1.offline-iv.offline-ct',
    });
    await mockGoogleUserInfo(page);

    let proxyHealthy = false;
    let offlineRefreshAttempts = 0;
    let onlineRefreshCount = 0;
    const onlineRefreshDone = createDeferred<void>();

    await page.route(`${TEST_PROXY_URL}/refresh`, async route => {
      if (!proxyHealthy) {
        offlineRefreshAttempts += 1;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'upstream_error', transient: true }),
        });
        return;
      }
      onlineRefreshCount += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          access_token: 'ya29.recovered-online-tok',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      });
      onlineRefreshDone.resolve();
    });

    const onlinePayload = buildBatchGetPayload([
      {
        id: 'tx-online-1',
        date: '2026-11-18',
        category: 'food',
        amount: 512,
        type: 'expense',
        description: 'Recovered After Online Event',
        spendingBucket: 'flexible',
      },
    ]);

    await mockGoogleDriveAndSheets(page, {
      txs: [],
      onDriveRequest: async route => {
        const auth = route.request().headers()['authorization'] || '';
        if (auth !== 'Bearer ya29.recovered-online-tok') {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 401, message: 'Expired token' } }),
          });
          return true;
        }
        return false;
      },
      onBatchGetRequest: async route => {
        const auth = route.request().headers()['authorization'] || '';
        if (auth !== 'Bearer ya29.recovered-online-tok') {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 401, message: 'Expired token' } }),
          });
          return true;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(onlinePayload),
        });
        return true;
      },
    });

    await page.goto('/#/month/2026-11');

    // Offline banner is shown, session-expired modal is NOT shown
    await expect(page.getByTestId('offline-session-banner')).toBeVisible();
    await expect(page.getByTestId('session-expired-modal')).not.toBeVisible();
    expect(offlineRefreshAttempts).toBeGreaterThanOrEqual(1);

    // Sealed refresh token and cached user MUST be preserved
    const preservedState = await page.evaluate(() => ({
      sealedRaw: window.localStorage.getItem('expense_google_sealed_refresh_v1'),
      userRaw: window.localStorage.getItem('expense_google_user'),
    }));
    expect(JSON.parse(preservedState.sealedRaw || 'null')?.sealedToken).toBe(
      'v1.offline-iv.offline-ct'
    );
    expect(JSON.parse(preservedState.userRaw || 'null')?.email).toBe(TEST_USER.email);

    // Settings badge shows offline status
    await page.getByTestId('nav-item-settings').click();
    const badge = page.getByTestId('auth-persistence-badge');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute('data-status', 'offline');
    await expect(badge).toContainText('Offline');

    // Return to Overview and bring proxy back online, then dispatch browser 'online' event
    await page.getByTestId('nav-item-overview').click();
    await expect(page.getByTestId('offline-session-banner')).toBeVisible();

    proxyHealthy = true;
    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
    });

    await onlineRefreshDone.promise;
    expect(onlineRefreshCount).toBe(1);
    await expect(page.getByTestId('offline-session-banner')).not.toBeVisible();
    await expect(page.getByTestId('session-expired-modal')).not.toBeVisible();
    await expect(page.getByTestId('kpi-total-expenses')).toContainText('$512.00');

    // Confirm Settings badge transitions back to auto-refresh
    await page.getByTestId('nav-item-settings').click();
    await expect(page.getByTestId('auth-persistence-badge')).toHaveAttribute(
      'data-status',
      'auto-refresh'
    );
  });

  test('6. Permanent invalid_grant revocation clears sealed token and 1-tap Reconnect starts PKCE with login_hint without wiping projects or calling revoke', async ({
    page,
  }) => {
    await seedGoogleSession(page, {
      token: 'ya29.revoked-boot-tok',
      expiresAtMs: Date.now() - 120_000,
      sealedToken: 'v1.revoked-iv.revoked-ct',
    });

    let revokeCalled = false;
    await page.route(`${TEST_PROXY_URL}/revoke`, async route => {
      revokeCalled = true;
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });
    await page.route('https://oauth2.googleapis.com/revoke*', async route => {
      revokeCalled = true;
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.route(`${TEST_PROXY_URL}/refresh`, async route => {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'invalid_grant', revoked: true }),
      });
    });

    await page.goto('/#/month/2026-11');

    const modal = page.getByTestId('session-expired-modal');
    await expect(modal).toBeVisible();
    await expect(page.getByTestId('modal-reconnect-btn')).toBeVisible();
    await expect(page.getByTestId('modal-ok-btn')).toBeVisible();

    const stateOnRevocation = await page.evaluate(() => ({
      sealed: window.localStorage.getItem('expense_google_sealed_refresh_v1'),
      token: window.localStorage.getItem('expense_google_token'),
      projectsRaw: window.localStorage.getItem('expense_google_projects'),
    }));
    expect(stateOnRevocation.sealed).toBeNull();
    expect(stateOnRevocation.token).toBeNull();
    expect(JSON.parse(stateOnRevocation.projectsRaw || '[]')).toHaveLength(1);

    // Click 1-tap Reconnect Google
    await page.getByTestId('modal-reconnect-btn').click();

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __LAST_OAUTH_URL__?: string }).__LAST_OAUTH_URL__ || ''
        )
      )
      .toContain('accounts.google.com/o/oauth2/v2/auth');

    const reconnectUrl = await page.evaluate(
      () => (window as unknown as { __LAST_OAUTH_URL__?: string }).__LAST_OAUTH_URL__ || ''
    );
    const parsedReconnect = new URL(reconnectUrl);
    expect(parsedReconnect.searchParams.get('response_type')).toBe('code');
    expect(parsedReconnect.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsedReconnect.searchParams.get('access_type')).toBe('offline');
    expect(parsedReconnect.searchParams.get('prompt')).toBe('consent');
    expect(parsedReconnect.searchParams.get('login_hint')).toBe(TEST_USER.email);

    const projectsAfterReconnect = await page.evaluate(() =>
      JSON.parse(window.localStorage.getItem('expense_google_projects') || '[]')
    );
    expect(projectsAfterReconnect).toEqual([TEST_PROJECT]);
    expect(revokeCalled).toBe(false);
  });

  test('7. Explicit Sign Out calls POST /revoke with sealed token and clears all auth and project storage keys', async ({
    page,
  }) => {
    await seedGoogleSession(page, {
      token: 'ya29.active-logout-tok',
      expiresAtMs: Date.now() + 45 * 60_000,
      sealedToken: 'v1.logout-iv.logout-ct',
      pendingTx: {
        state: 'leftover-pending-state',
        codeVerifier: 'leftover-code-verifier',
        redirectUri: 'http://localhost:3000/',
        createdAt: Date.now(),
        mode: 'pkce',
      },
    });
    await mockGoogleUserInfo(page);
    await mockGoogleDriveAndSheets(page, {
      txs: [
        {
          id: 'tx-logout-1',
          date: '2026-11-08',
          category: 'food',
          amount: 55,
          type: 'expense',
          description: 'Before Logout',
          spendingBucket: 'flexible',
        },
      ],
    });

    const revokePayloadDeferred = createDeferred<Record<string, unknown>>();
    await page.route(`${TEST_PROXY_URL}/revoke`, async route => {
      revokePayloadDeferred.resolve(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true }),
      });
    });
    await page.route('https://oauth2.googleapis.com/revoke*', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({}),
      });
    });

    await page.goto('/#/month/2026-11');
    await expect(page.getByTestId('dashboard-header')).toBeVisible();

    await page.getByTestId('nav-item-settings').click();
    const logoutBtn = page.getByTestId('settings-logout-btn');
    await expect(logoutBtn).toBeVisible();
    await logoutBtn.click();

    const revokeBody = await revokePayloadDeferred.promise;
    expect(revokeBody).toMatchObject({
      sealedRefreshToken: 'v1.logout-iv.logout-ct',
      clientId: TEST_CLIENT_ID,
    });

    await expect(page.getByTestId('google-login-btn')).toBeVisible();

    const clearedStorage = await page.evaluate(() => ({
      sealedRefresh: window.localStorage.getItem('expense_google_sealed_refresh_v1'),
      pendingLocal: window.localStorage.getItem('expense_oauth_pending_tx_v1'),
      pendingSession: window.sessionStorage.getItem('expense_oauth_pending_tx_v1'),
      token: window.localStorage.getItem('expense_google_token'),
      expiresAt: window.localStorage.getItem('expense_google_token_expires_at'),
      user: window.localStorage.getItem('expense_google_user'),
      projects: window.localStorage.getItem('expense_google_projects'),
      activeProjectId: window.localStorage.getItem('expense_active_project_id'),
    }));
    expect(clearedStorage).toEqual({
      sealedRefresh: null,
      pendingLocal: null,
      pendingSession: null,
      token: null,
      expiresAt: null,
      user: null,
      projects: null,
      activeProjectId: null,
    });
  });

  test('8. ?error=access_denied query callback scrubs URL params and renders auth error toast', async ({
    page,
  }) => {
    await configureProxyEnv(page);
    await page.addInitScript(() => {
      const pending = JSON.stringify({
        state: 'some-state',
        codeVerifier: 'verifier-to-clear',
        redirectUri: 'http://localhost:3000/',
        createdAt: Date.now(),
        mode: 'pkce',
      });
      window.localStorage.setItem('expense_oauth_pending_tx_v1', pending);
      window.sessionStorage.setItem('expense_oauth_pending_tx_v1', pending);
    });

    await page.goto('/?error=access_denied&state=some-state');

    const toast = page.getByTestId('notification-toast');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText('Access Denied');
    await expect(page.getByTestId('google-login-btn')).toBeVisible();

    const stateAfterError = await page.evaluate(() => ({
      search: window.location.search,
      pendingLocal: window.localStorage.getItem('expense_oauth_pending_tx_v1'),
      pendingSession: window.sessionStorage.getItem('expense_oauth_pending_tx_v1'),
    }));
    expect(stateAfterError.search).toBe('');
    expect(stateAfterError.pendingLocal).toBeNull();
    expect(stateAfterError.pendingSession).toBeNull();
  });
});
