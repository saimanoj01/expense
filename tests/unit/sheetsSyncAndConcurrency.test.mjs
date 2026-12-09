import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');

const { GoogleSheetsAdapter } = await import(
  pathToFileURL(path.join(repoRoot, 'src/services/storage.ts')).href
);

function makeJsonResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => (text ? JSON.parse(text) : {}),
  };
}

test('P0-B1: GoogleSheetsAdapter deduplicates concurrent cold-load batchGet calls', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'dedup-proj', name: 'Dedup', spreadsheetId: 'sheet-dedup' }])
  );
  const origFetch = globalThis.fetch;
  let batchGetCalls = 0;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/drive/v3/files/sheet-dedup?fields=modifiedTime')) {
      return makeJsonResponse(200, { modifiedTime: '2026-11-20T08:00:00.000Z' });
    }
    if (u.includes('/values:batchGet')) {
      batchGetCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return makeJsonResponse(200, {
        valueRanges: [
          { values: [['id', 'date', 'category', 'subCategory', 'amount', 'type', 'description', 'notes', 'labels', 'hash', 'spendingBucket', 'meta']] },
          { values: [['id', 'name', 'color', 'emoji', 'parentId', 'defaultBucket']] },
          { values: [['category', 'amount']] },
          { values: [['month', 'locked', 'lockedAt']] },
          { values: [['key', 'note']] },
        ],
      });
    }
    return makeJsonResponse(200, {});
  };

  try {
    const adapter = new GoogleSheetsAdapter(() => 'tok-1');
    await Promise.all([
      adapter.getTransactions('dedup-proj'),
      adapter.getCategories('dedup-proj'),
      adapter.getBudgets('dedup-proj'),
      adapter.getLocks('dedup-proj'),
      adapter.getIngestState('dedup-proj'),
    ]);
    assert.equal(batchGetCalls, 1, 'Expected 5 concurrent reads to coalesce into 1 batchGet call');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('P0-B2: GoogleSheetsAdapter detects external Spark sync via Drive modifiedTime and merges instead of clobbering', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'sync-proj', name: 'Sync', spreadsheetId: 'sheet-sync' }])
  );
  const origFetch = globalThis.fetch;

  let remoteModTime = '2026-11-20T07:00:00.000Z';
  let remoteTxRows = [
    ['id', 'date', 'category', 'subCategory', 'amount', 'type', 'description', 'notes', 'labels', 'hash', 'spendingBucket', 'meta'],
    ['tx-existing', '2026-11-19', 'food', 'food-takeout', 15, 'expense', 'Chipotle', '', '[]', 'h1', 'flexible', '{}'],
  ];

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const method = (init?.method || 'GET').toUpperCase();
    if (u.includes('/drive/v3/files/sheet-sync?fields=modifiedTime')) {
      return makeJsonResponse(200, { modifiedTime: remoteModTime });
    }
    if (u.includes('/values:batchGet')) {
      return makeJsonResponse(200, {
        valueRanges: [
          { values: remoteTxRows.map((r) => [...r]) },
          { values: [['id', 'name', 'color', 'emoji', 'parentId', 'defaultBucket']] },
          { values: [['category', 'amount']] },
          { values: [['month', 'locked', 'lockedAt']] },
          { values: [['key', 'note']] },
        ],
      });
    }
    if (method === 'PUT' && u.includes('/values/Transactions!')) {
      const parsed = JSON.parse(String(init?.body || '{}'));
      remoteTxRows = parsed.values;
      remoteModTime = '2026-11-20T09:05:00.000Z';
      return makeJsonResponse(200, { updatedRows: remoteTxRows.length });
    }
    return makeJsonResponse(200, {});
  };

  try {
    const adapter = new GoogleSheetsAdapter(() => 'tok-2');
    // 1. User opens tab at 7:00 AM
    const initial = await adapter.getTransactions('sync-proj');
    assert.equal(initial.length, 1);

    // 2. At 8:00 AM, Gemini Spark externally appends a new transaction and advances Drive modifiedTime
    remoteTxRows.push([
      'tx-spark-8am',
      '2026-11-20',
      'groceries',
      'groceries-supermarket',
      42.5,
      'expense',
      'Trader Joes',
      'Bilt Palladium (7702)',
      '[]',
      'h-spark',
      'flexible',
      JSON.stringify({ sources: ['gpay-plaid'], account: 'bilt' }),
    ]);
    remoteModTime = '2026-11-20T08:00:05.000Z';

    // 3. At 9:00 AM, user edits tx-existing in their still-open tab
    await adapter.saveTransaction('sync-proj', {
      ...initial[0],
      notes: 'Lunch with team',
    });

    // Both tx-existing (edited) AND tx-spark-8am (from external Spark run) MUST be preserved!
    const idsInSheet = remoteTxRows.slice(1).map((r) => r[0]);
    assert.deepEqual(idsInSheet, ['tx-existing', 'tx-spark-8am']);
    assert.equal(remoteTxRows[1][7], 'Lunch with team');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('P0-B3: GoogleSheetsAdapter does not silently drop Notes on 500, rethrows Notes write failures, preserves __meta_ingest_lock__, and persists Categories!A:F defaultBucket', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'safe-proj', name: 'Safe', spreadsheetId: 'sheet-safe' }])
  );
  const origFetch = globalThis.fetch;
  let failBatchGet500 = true;
  let failNotesPut429 = false;

  let storedCatRows = [
    ['id', 'name', 'color', 'emoji', 'parentId', 'defaultBucket'],
  ];
  let storedNotesRows = [
    ['key', 'note'],
    [
      '__meta_ingest_lock__',
      JSON.stringify({
        text: JSON.stringify({ holderId: 'spark-cron', expiresAt: '2099-01-01T00:00:00Z' }),
        updatedAt: '2026-11-20T08:00:00Z',
      }),
    ],
  ];

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const method = (init?.method || 'GET').toUpperCase();
    if (u.includes('/drive/v3/files/sheet-safe?fields=modifiedTime')) {
      return makeJsonResponse(200, { modifiedTime: '2026-11-20T08:00:00Z' });
    }
    if (u.includes('/values:batchGet')) {
      if (failBatchGet500) {
        return makeJsonResponse(500, 'Internal Server Error');
      }
      return makeJsonResponse(200, {
        valueRanges: [
          { values: [['id', 'date', 'category', 'subCategory', 'amount', 'type', 'description', 'notes', 'labels', 'hash', 'spendingBucket', 'meta']] },
          { values: storedCatRows.map((r) => [...r]) },
          { values: [['category', 'amount']] },
          { values: [['month', 'locked', 'lockedAt']] },
          { values: storedNotesRows.map((r) => [...r]) },
        ],
      });
    }
    if (method === 'PUT' && u.includes('/values/Categories!')) {
      storedCatRows = JSON.parse(String(init?.body || '{}')).values;
      return makeJsonResponse(200, {});
    }
    if (method === 'PUT' && u.includes('/values/Notes!')) {
      if (failNotesPut429) {
        return makeJsonResponse(429, 'Quota exceeded');
      }
      storedNotesRows = JSON.parse(String(init?.body || '{}')).values;
      return makeJsonResponse(200, {});
    }
    return makeJsonResponse(200, {});
  };

  try {
    const adapter = new GoogleSheetsAdapter(() => 'tok-3');

    // 1. Transient 500 on batchGet MUST throw (not silently fall back without Notes!)
    await assert.rejects(() => adapter.getTransactions('safe-proj'), /API Error 500/);

    // 2. Now succeed load, save a custom category with defaultBucket='fixed', invalidate cache, and reload
    failBatchGet500 = false;
    await adapter.saveCategory('safe-proj', {
      id: 'child-care',
      name: 'Child Care',
      color: '#f5f83a',
      emoji: '👶',
      parentId: null,
      defaultBucket: 'fixed',
    });
    adapter.invalidateCache('safe-proj');
    const reloadedCats = await adapter.getCategories('safe-proj');
    const childCare = reloadedCats.find((c) => c.id === 'child-care');
    assert.ok(childCare);
    assert.equal(childCare.defaultBucket, 'fixed', 'defaultBucket must round-trip via Categories!A:F');

    // 3. saveIngestState MUST preserve __meta_ingest_lock__ in Notes!A:B
    await adapter.saveIngestState('safe-proj', {
      version: 1,
      tombstones: ['abc1234567890123'],
      sources: {},
      recentRuns: [],
    });
    assert.ok(
      storedNotesRows.some((r) => r[0] === '__meta_ingest_lock__'),
      '__meta_ingest_lock__ must not be stripped by saveIngestState'
    );

    // 4. 429 error on Notes write MUST throw (never silently swallowed)
    failNotesPut429 = true;
    await assert.rejects(
      () =>
        adapter.saveIngestState('safe-proj', {
          version: 1,
          tombstones: ['abc1234567890123', 'def4567890123456'],
          sources: {},
          recentRuns: [],
        }),
      /API Error 429/
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('P0-B4: invalidateCache mid-flight epoch guard discards obsolete load and unrelated HTTP 400 does not trigger Notes fallback', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'epoch-proj', name: 'Epoch', spreadsheetId: 'sheet-epoch' }])
  );
  const origFetch = globalThis.fetch;

  let callCount = 0;
  let resolveFirstLoad;
  const firstLoadStarted = new Promise((r) => {
    resolveFirstLoad = r;
  });
  let releaseFirstLoad;
  const firstLoadGate = new Promise((r) => {
    releaseFirstLoad = r;
  });

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/drive/v3/files/sheet-epoch?fields=modifiedTime')) {
      return makeJsonResponse(200, { modifiedTime: callCount <= 1 ? '2026-11-20T07:00:00Z' : '2026-11-20T08:00:00Z' });
    }
    if (u.includes('/values:batchGet')) {
      callCount += 1;
      const myCall = callCount;
      if (myCall === 1) {
        resolveFirstLoad();
        await firstLoadGate;
        return makeJsonResponse(200, {
          valueRanges: [
            {
              values: [
                ['id', 'date', 'category', 'subCategory', 'amount', 'type', 'description', 'notes', 'labels', 'hash', 'spendingBucket', 'meta'],
                ['stale-tx', '2026-11-19', 'food', '', 10, 'expense', 'Stale', '', '[]', 'h-stale', 'flexible', '{}'],
              ],
            },
            { values: [['id', 'name', 'color', 'emoji', 'parentId', 'defaultBucket']] },
            { values: [['category', 'amount']] },
            { values: [['month', 'locked', 'lockedAt']] },
            { values: [['key', 'note']] },
          ],
        });
      }
      return makeJsonResponse(200, {
        valueRanges: [
          {
            values: [
              ['id', 'date', 'category', 'subCategory', 'amount', 'type', 'description', 'notes', 'labels', 'hash', 'spendingBucket', 'meta'],
              ['fresh-tx', '2026-11-20', 'food', '', 25, 'expense', 'Fresh', '', '[]', 'h-fresh', 'flexible', '{}'],
            ],
          },
          { values: [['id', 'name', 'color', 'emoji', 'parentId', 'defaultBucket']] },
          { values: [['category', 'amount']] },
          { values: [['month', 'locked', 'lockedAt']] },
          { values: [['key', 'note']] },
        ],
      });
    }
    return makeJsonResponse(200, {});
  };

  try {
    const adapter = new GoogleSheetsAdapter(() => 'tok-epoch');
    const p1 = adapter.getTransactions('epoch-proj');
    await firstLoadStarted;

    // Invalidate mid-flight and start a newer load #2 that finishes BEFORE load #1
    adapter.invalidateCache('epoch-proj');
    const txs2 = await adapter.getTransactions('epoch-proj');
    assert.deepEqual(txs2.map((t) => t.id), ['fresh-tx']);

    // Release slow obsolete load #1 — it MUST NOT overwrite fresh cache!
    releaseFirstLoad();
    const txs1 = await p1;
    assert.deepEqual(txs1.map((t) => t.id), ['fresh-tx']);

    const afterBoth = await adapter.getTransactions('epoch-proj');
    assert.deepEqual(afterBoth.map((t) => t.id), ['fresh-tx']);

    // Verify unrelated HTTP 400 mentioning "Notes" does NOT fall back without Notes
    adapter.invalidateCache('epoch-proj');
    globalThis.fetch = async (url) => {
      if (String(url).includes('/values:batchGet')) {
        return makeJsonResponse(400, 'Invalid argument: malformed request near Notes field');
      }
      return makeJsonResponse(200, {});
    };
    await assert.rejects(() => adapter.getTransactions('epoch-proj'), /API Error 400/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

function makeEmptyValueRanges(txRows = []) {
  return {
    valueRanges: [
      {
        values: [
          ['id', 'date', 'category', 'subCategory', 'amount', 'type', 'description', 'notes', 'labels', 'hash', 'spendingBucket', 'meta'],
          ...txRows,
        ],
      },
      { values: [['id', 'name', 'color', 'emoji', 'parentId', 'defaultBucket']] },
      { values: [['category', 'amount']] },
      { values: [['month', 'locked', 'lockedAt']] },
      { values: [['key', 'note']] },
    ],
  };
}

function getAuthHeader(init) {
  if (!init?.headers) return null;
  if (init.headers instanceof Headers) return init.headers.get('Authorization');
  if (Array.isArray(init.headers)) {
    const found = init.headers.find(([k]) => k.toLowerCase() === 'authorization');
    return found ? found[1] : null;
  }
  const key = Object.keys(init.headers).find((k) => k.toLowerCase() === 'authorization');
  return key ? init.headers[key] : null;
}

test('OAuth-401-1: fetchApi refreshes once on 401, replays with fresh Bearer token preserving method/body/headers, and skips onAuthError', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'r1-proj', name: 'Retry1', spreadsheetId: 'sheet-r1' }])
  );
  const origFetch = globalThis.fetch;
  let currentToken = 'expired-tok';
  let refreshCalls = 0;
  const authErrors = [];
  const recordedCalls = [];

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const auth = getAuthHeader(init);
    const method = (init?.method || 'GET').toUpperCase();
    const contentType = init?.headers instanceof Headers ? init.headers.get('Content-Type') : null;
    const customHeader = init?.headers instanceof Headers ? init.headers.get('X-Custom-Header') : null;
    recordedCalls.push({ url: u, method, auth, contentType, customHeader, body: init?.body });

    if (u.includes('/drive/v3/files/sheet-r1?fields=modifiedTime')) {
      return makeJsonResponse(200, { modifiedTime: '2026-12-01T10:00:00.000Z' });
    }
    if (u.includes('/values:batchGet')) {
      return makeJsonResponse(
        200,
        makeEmptyValueRanges([
          ['tx-1', '2026-12-01', 'food', '', 12, 'expense', 'Coffee', '', '[]', 'h1', 'flexible', '{}'],
          ['tx-2', '2026-12-01', 'food', '', 20, 'expense', 'Lunch', '', '[]', 'h2', 'flexible', '{}'],
        ])
      );
    }
    if (method === 'PUT' && u.includes('/values/Transactions!')) {
      return makeJsonResponse(200, { updatedRows: 2 });
    }
    // Simulate token expiring right between PUT and trailing-row :clear inside writeSheet
    if (method === 'POST' && u.includes(':clear')) {
      if (auth === 'Bearer expired-tok') {
        return makeJsonResponse(401, 'Unauthorized');
      }
      if (auth === 'Bearer fresh-tok') {
        return makeJsonResponse(200, {});
      }
      return makeJsonResponse(401, 'Unexpected token');
    }
    if (method === 'POST' && u.includes('/permissions')) {
      if (auth === 'Bearer expired-tok') {
        return makeJsonResponse(401, 'Unauthorized');
      }
      if (auth === 'Bearer fresh-tok') {
        return makeJsonResponse(200, { id: 'perm-1' });
      }
      return makeJsonResponse(401, 'Unexpected token');
    }
    return makeJsonResponse(200, {});
  };

  try {
    const adapter = new GoogleSheetsAdapter(
      () => currentToken,
      (status) => authErrors.push(status),
      async () => {
        refreshCalls += 1;
        currentToken = 'fresh-tok';
        return currentToken;
      }
    );

    // 1. Direct fetchApi POST with body preserves method/body/Content-Type on 401 replay
    const shared = await adapter.shareProject('r1-proj', 'partner@example.com');
    assert.deepEqual(shared.collaborators, ['partner@example.com']);
    assert.equal(refreshCalls, 1);
    assert.deepEqual(authErrors, []);

    const permCalls = recordedCalls.filter((c) => c.url.includes('/permissions'));
    assert.equal(permCalls.length, 2);
    assert.equal(permCalls[0].auth, 'Bearer expired-tok');
    assert.equal(permCalls[1].auth, 'Bearer fresh-tok');
    assert.equal(permCalls[1].method, 'POST');
    assert.equal(permCalls[1].contentType, 'application/json');
    assert.equal(permCalls[1].body, permCalls[0].body);

    // 2. Per-request retry inside writeSheet: PUT succeeds, :clear hits 401 -> refreshes & replays ONLY :clear
    await adapter.getTransactions('r1-proj');
    currentToken = 'expired-tok';
    const putBefore = recordedCalls.filter((c) => c.method === 'PUT').length;
    await adapter.deleteTransaction('r1-proj', 'tx-2');
    const putAfter = recordedCalls.filter((c) => c.method === 'PUT').length;
    const clearCalls = recordedCalls.filter((c) => c.url.includes(':clear'));

    assert.equal(putAfter - putBefore, 1, 'PUT must not be replayed when only :clear received 401');
    assert.equal(clearCalls.length, 2, 'Only :clear should replay once with fresh token');
    assert.equal(clearCalls[0].auth, 'Bearer expired-tok');
    assert.equal(clearCalls[1].auth, 'Bearer fresh-tok');
    // 3. Custom request headers are preserved alongside updated Authorization header on 401 replay
    currentToken = 'expired-tok';
    const customRes = await adapter.fetchApi('https://www.googleapis.com/drive/v3/files/sheet-r1/permissions', {
      method: 'POST',
      headers: { 'X-Custom-Header': 'preserve-me', Authorization: 'Bearer stale-caller-header' },
      body: JSON.stringify({ role: 'reader' }),
    });
    assert.deepEqual(customRes, { id: 'perm-1' });
    const latestPermCalls = recordedCalls.filter((c) => c.url.includes('/permissions')).slice(-2);
    assert.equal(latestPermCalls[0].auth, 'Bearer expired-tok');
    assert.equal(latestPermCalls[1].auth, 'Bearer fresh-tok');
    assert.equal(latestPermCalls[1].customHeader, 'preserve-me');
    assert.equal(latestPermCalls[1].body, JSON.stringify({ role: 'reader' }));
    assert.equal(refreshCalls, 3);
    assert.deepEqual(authErrors, []);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('OAuth-401-2: fetchDriveModifiedTime refreshes once on 401, replays, returns valid modifiedTime, and preserves stale-write conflict detection', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'drive-proj', name: 'Drive', spreadsheetId: 'sheet-drive' }])
  );
  const origFetch = globalThis.fetch;
  let currentToken = 'tok-initial';
  let refreshCalls = 0;
  const authErrors = [];
  let driveCalls = 0;
  let remoteModTime = '2026-12-01T08:00:00.000Z';
  let remoteTxRows = [
    ['id', 'date', 'category', 'subCategory', 'amount', 'type', 'description', 'notes', 'labels', 'hash', 'spendingBucket', 'meta'],
    ['tx-a', '2026-12-01', 'food', '', 10, 'expense', 'Bagel', '', '[]', 'ha', 'flexible', '{}'],
  ];

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const auth = getAuthHeader(init);
    const method = (init?.method || 'GET').toUpperCase();

    if (u.includes('/drive/v3/files/sheet-drive?fields=modifiedTime')) {
      driveCalls += 1;
      if (auth === 'Bearer expired-tok') {
        return makeJsonResponse(401, 'Unauthorized');
      }
      return makeJsonResponse(200, { modifiedTime: remoteModTime });
    }
    if (u.includes('/values:batchGet')) {
      return makeJsonResponse(200, makeEmptyValueRanges(remoteTxRows.slice(1).map((r) => [...r])));
    }
    if (method === 'PUT' && u.includes('/values/Transactions!')) {
      remoteTxRows = JSON.parse(String(init?.body || '{}')).values;
      remoteModTime = '2026-12-01T10:00:00.000Z';
      return makeJsonResponse(200, {});
    }
    return makeJsonResponse(200, {});
  };

  try {
    const adapter = new GoogleSheetsAdapter(
      () => currentToken,
      (status) => authErrors.push(status),
      async () => {
        refreshCalls += 1;
        currentToken = 'fresh-tok';
        return currentToken;
      }
    );

    // 1. Direct fetchDriveModifiedTime recovers from 401 and returns valid modifiedTime
    currentToken = 'expired-tok';
    const directModTime = await adapter.fetchDriveModifiedTime('sheet-drive');
    assert.equal(directModTime, '2026-12-01T08:00:00.000Z');
    assert.equal(refreshCalls, 1);
    assert.deepEqual(authErrors, []);

    // 2. Cold load succeeds with fresh token
    const initial = await adapter.getTransactions('drive-proj');
    assert.equal(initial.length, 1);

    // 3. Simulate external change + token expiry before the next write
    remoteTxRows.push(['tx-ext', '2026-12-01', 'groceries', '', 35, 'expense', 'Market', '', '[]', 'hext', 'flexible', '{}']);
    remoteModTime = '2026-12-01T09:00:00.000Z';
    currentToken = 'expired-tok';

    const driveBefore = driveCalls;
    await adapter.saveTransaction('drive-proj', { ...initial[0], notes: 'Updated after 401 refresh' });

    assert.equal(refreshCalls, 2);
    assert.deepEqual(authErrors, []);
    assert.ok(driveCalls - driveBefore >= 2, 'fetchDriveModifiedTime must retry after 401');
    // Stale conflict detection worked because fetchDriveModifiedTime recovered and returned the new modifiedTime
    assert.deepEqual(
      remoteTxRows.slice(1).map((r) => r[0]),
      ['tx-a', 'tx-ext']
    );
    assert.equal(remoteTxRows[1][7], 'Updated after 401 refresh');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('OAuth-401-3: concurrent 401s across simultaneous fetchApi and fetchDriveModifiedTime coalesce into a single refreshAccessToken call', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([
      { id: 'c1-proj', name: 'C1', spreadsheetId: 'sheet-c1' },
      { id: 'c2-proj', name: 'C2', spreadsheetId: 'sheet-c2' },
    ])
  );
  const origFetch = globalThis.fetch;
  let currentToken = 'seed-tok';
  let refreshCalls = 0;
  const authErrors = [];
  let releaseRefresh;
  const refreshGate = new Promise((r) => {
    releaseRefresh = r;
  });
  let fourOhOneCount = 0;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const auth = getAuthHeader(init);
    if (u.includes('/drive/v3/files?q=')) {
      return makeJsonResponse(200, { files: [] });
    }
    if (auth === 'Bearer expired-tok') {
      fourOhOneCount += 1;
      // Release refresh gate once all 4 concurrent requests (2 drive + 2 batchGet) have hit 401
      if (fourOhOneCount >= 4) {
        releaseRefresh();
      }
      return makeJsonResponse(401, 'Unauthorized');
    }
    if (auth !== 'Bearer fresh-shared-tok') {
      return makeJsonResponse(401, 'Wrong token');
    }
    if (u.includes('/drive/v3/files/sheet-c1?fields=modifiedTime')) {
      return makeJsonResponse(200, { modifiedTime: '2026-12-01T11:00:00.000Z' });
    }
    if (u.includes('/drive/v3/files/sheet-c2?fields=modifiedTime')) {
      return makeJsonResponse(200, { modifiedTime: '2026-12-01T12:00:00.000Z' });
    }
    if (u.includes('/spreadsheets/sheet-c1/values:batchGet')) {
      return makeJsonResponse(
        200,
        makeEmptyValueRanges([['tx-c1', '2026-12-01', 'food', '', 5, 'expense', 'C1', '', '[]', 'hc1', 'flexible', '{}']])
      );
    }
    if (u.includes('/spreadsheets/sheet-c2/values:batchGet')) {
      return makeJsonResponse(
        200,
        makeEmptyValueRanges([['tx-c2', '2026-12-01', 'food', '', 9, 'expense', 'C2', '', '[]', 'hc2', 'flexible', '{}']])
      );
    }
    return makeJsonResponse(200, {});
  };

  try {
    const adapter = new GoogleSheetsAdapter(
      () => currentToken,
      (status) => authErrors.push(status),
      async () => {
        refreshCalls += 1;
        await refreshGate;
        currentToken = 'fresh-shared-tok';
        return currentToken;
      }
    );

    // Pre-seed projectsCache so the concurrent loads go straight to 2x Drive + 2x batchGet
    await adapter.getProjects();
    currentToken = 'expired-tok';

    const [txs1, txs2] = await Promise.all([
      adapter.getTransactions('c1-proj'),
      adapter.getTransactions('c2-proj'),
    ]);

    assert.equal(fourOhOneCount, 4, 'Expected 2 batchGet + 2 Drive modifiedTime requests to hit 401');
    assert.equal(refreshCalls, 1, 'All 4 concurrent 401s must coalesce into exactly 1 refreshAccessToken call');
    assert.deepEqual(authErrors, []);
    assert.deepEqual(txs1.map((t) => t.id), ['tx-c1']);
    assert.deepEqual(txs2.map((t) => t.id), ['tx-c2']);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('OAuth-401-4: permanent refresh failure (resolves null) invokes onAuthError(401) and rejects', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'perm-proj', name: 'Perm', spreadsheetId: 'sheet-perm' }])
  );
  const origFetch = globalThis.fetch;
  let refreshCalls = 0;
  let fetchCalls = 0;
  const authErrors = [];

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/drive/v3/files?q=')) {
      return makeJsonResponse(200, { files: [] });
    }
    fetchCalls += 1;
    return makeJsonResponse(401, 'Invalid Credentials');
  };

  try {
    const adapter = new GoogleSheetsAdapter(
      () => 'expired-tok',
      (status) => authErrors.push(status),
      async () => {
        refreshCalls += 1;
        return null;
      }
    );

    // 1. fetchApi permanent refresh failure -> onAuthError(401) + rejects without replaying
    await assert.rejects(() => adapter.shareProject('perm-proj', 'a@b.com'), /API Error 401/);
    assert.equal(refreshCalls, 1);
    assert.equal(fetchCalls, 1, 'Must not replay request when refresh resolves null');
    assert.deepEqual(authErrors, [401]);

    // 2. fetchDriveModifiedTime permanent refresh failure -> onAuthError(401) + returns null
    const modTime = await adapter.fetchDriveModifiedTime('sheet-perm');
    assert.equal(modTime, null);
    assert.equal(refreshCalls, 2);
    assert.equal(fetchCalls, 2);
    assert.deepEqual(authErrors, [401, 401]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('OAuth-401-5: second 401 after refresh invokes onAuthError(401) once and does NOT infinite-loop', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'loop-proj', name: 'Loop', spreadsheetId: 'sheet-loop' }])
  );
  const origFetch = globalThis.fetch;
  let currentToken = 'expired-tok';
  let refreshCalls = 0;
  let permFetchCalls = 0;
  let driveFetchCalls = 0;
  const authErrors = [];

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/drive/v3/files?q=')) {
      return makeJsonResponse(200, { files: [] });
    }
    if (u.includes('/permissions')) {
      permFetchCalls += 1;
      return makeJsonResponse(401, 'Still Unauthorized');
    }
    if (u.includes('/drive/v3/files/sheet-loop?fields=modifiedTime')) {
      driveFetchCalls += 1;
      return makeJsonResponse(401, 'Still Unauthorized');
    }
    return makeJsonResponse(200, {});
  };

  try {
    const adapter = new GoogleSheetsAdapter(
      () => currentToken,
      (status) => authErrors.push(status),
      async () => {
        refreshCalls += 1;
        currentToken = `fresh-tok-${refreshCalls}`;
        return currentToken;
      }
    );

    // 1. fetchApi: 401 -> refresh -> replay -> 401 -> onAuthError(401) once, stop
    await assert.rejects(() => adapter.shareProject('loop-proj', 'a@b.com'), /API Error 401/);
    assert.equal(refreshCalls, 1);
    assert.equal(permFetchCalls, 2, 'Exactly 1 initial fetch + 1 replay');
    assert.deepEqual(authErrors, [401]);

    // 2. fetchDriveModifiedTime: 401 -> refresh -> replay -> 401 -> onAuthError(401) once, stop
    const modTime = await adapter.fetchDriveModifiedTime('sheet-loop');
    assert.equal(modTime, null);
    assert.equal(refreshCalls, 2);
    assert.equal(driveFetchCalls, 2, 'Exactly 1 initial fetch + 1 replay');
    assert.deepEqual(authErrors, [401, 401]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('OAuth-401-6: transient refresh error (rejects) does NOT invoke onAuthError(401) and allows future recovery', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'trans-proj', name: 'Trans', spreadsheetId: 'sheet-trans' }])
  );
  const origFetch = globalThis.fetch;
  let currentToken = 'expired-tok';
  let refreshCalls = 0;
  let shouldFailTransiently = true;
  const authErrors = [];

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const auth = getAuthHeader(init);
    if (u.includes('/drive/v3/files?q=')) {
      return makeJsonResponse(200, { files: [] });
    }
    if (auth === 'Bearer expired-tok') {
      return makeJsonResponse(401, 'Unauthorized');
    }
    if (u.includes('/permissions') && auth === 'Bearer recovered-tok') {
      return makeJsonResponse(200, { id: 'perm-ok' });
    }
    if (u.includes('/drive/v3/files/sheet-trans?fields=modifiedTime') && auth === 'Bearer recovered-tok') {
      return makeJsonResponse(200, { modifiedTime: '2026-12-01T15:00:00.000Z' });
    }
    return makeJsonResponse(200, {});
  };

  try {
    const adapter = new GoogleSheetsAdapter(
      () => currentToken,
      (status) => authErrors.push(status),
      async () => {
        refreshCalls += 1;
        if (shouldFailTransiently) {
          throw new Error('Network offline during refresh');
        }
        currentToken = 'recovered-tok';
        return currentToken;
      }
    );

    // 1. fetchApi transient refresh failure -> rethrows transient error, zero onAuthError calls
    await assert.rejects(
      () => adapter.shareProject('trans-proj', 'offline@example.com'),
      /Network offline during refresh/
    );
    assert.equal(refreshCalls, 1);
    assert.deepEqual(authErrors, []);

    // 2. fetchDriveModifiedTime transient refresh failure -> returns null cleanly, zero onAuthError calls
    const modTimeOffline = await adapter.fetchDriveModifiedTime('sheet-trans');
    assert.equal(modTimeOffline, null);
    assert.equal(refreshCalls, 2);
    assert.deepEqual(authErrors, []);

    // 3. After network recovers, inflightTokenRefresh is clear and next call succeeds cleanly
    shouldFailTransiently = false;
    const shared = await adapter.shareProject('trans-proj', 'online@example.com');
    assert.deepEqual(shared.collaborators, ['online@example.com']);
    const modTimeOnline = await adapter.fetchDriveModifiedTime('sheet-trans');
    assert.equal(modTimeOnline, '2026-12-01T15:00:00.000Z');
    assert.equal(refreshCalls, 3);
    assert.deepEqual(authErrors, []);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('OAuth-401-7: null initial token recovers via refreshAccessToken before fetching (and handles null/transient/401-after-recovery cleanly)', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'null-proj', name: 'NullTok', spreadsheetId: 'sheet-null' }])
  );
  const origFetch = globalThis.fetch;
  let currentToken = null;
  let refreshCalls = 0;
  let fetchCalls = 0;
  let refreshMode = 'succeed';
  let force401EvenWithFresh = false;
  const authErrors = [];

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const auth = getAuthHeader(init);
    fetchCalls += 1;
    if (force401EvenWithFresh) {
      return makeJsonResponse(401, 'Rejected fresh token');
    }
    if (auth !== 'Bearer bootstrapped-tok') {
      return makeJsonResponse(401, 'Expected bootstrapped token');
    }
    if (u.includes('/drive/v3/files/sheet-null?fields=modifiedTime')) {
      return makeJsonResponse(200, { modifiedTime: '2026-12-01T16:00:00.000Z' });
    }
    if (u.includes('/values:batchGet')) {
      return makeJsonResponse(
        200,
        makeEmptyValueRanges([['tx-null', '2026-12-01', 'food', '', 14, 'expense', 'Recovered', '', '[]', 'hnull', 'flexible', '{}']])
      );
    }
    if (u.includes('/drive/v3/files?q=')) {
      return makeJsonResponse(200, { files: [] });
    }
    return makeJsonResponse(200, {});
  };

  try {
    const adapter = new GoogleSheetsAdapter(
      () => currentToken,
      (status) => authErrors.push(status),
      async () => {
        refreshCalls += 1;
        if (refreshMode === 'null') return null;
        if (refreshMode === 'transient') throw new Error('Refresh proxy 503');
        currentToken = 'bootstrapped-tok';
        return currentToken;
      }
    );

    // 1. Null initial token recovers before fetching (getTransactions + Drive modifiedTime)
    const txs = await adapter.getTransactions('null-proj');
    assert.deepEqual(txs.map((t) => t.id), ['tx-null']);
    assert.equal(refreshCalls, 1);
    assert.deepEqual(authErrors, []);

    // 2. Null initial token on fetchDriveModifiedTime directly
    currentToken = null;
    const modTime = await adapter.fetchDriveModifiedTime('sheet-null');
    assert.equal(modTime, '2026-12-01T16:00:00.000Z');
    assert.equal(refreshCalls, 2);
    assert.deepEqual(authErrors, []);

    // 3. Null initial token + refresh resolves null -> invokes onAuthError(401) and throws Not authenticated
    currentToken = null;
    refreshMode = 'null';
    const fetchBeforeNull = fetchCalls;
    await assert.rejects(() => adapter.createProject('ShouldFail'), /Not authenticated/);
    assert.equal(fetchCalls, fetchBeforeNull, 'Must not call fetch when refresh returns null');
    assert.deepEqual(authErrors, [401]);

    // 4. Null initial token + transient refresh error -> propagates without calling onAuthError
    currentToken = null;
    refreshMode = 'transient';
    await assert.rejects(() => adapter.createProject('OfflineFail'), /Refresh proxy 503/);
    assert.deepEqual(authErrors, [401]);

    // 5. Null initial token recovers, but immediate fetch returns 401 -> does NOT refresh a 2nd time
    currentToken = null;
    refreshMode = 'succeed';
    force401EvenWithFresh = true;
    const refreshBefore = refreshCalls;
    await assert.rejects(() => adapter.createProject('Immediate401'), /API Error 401/);
    assert.equal(refreshCalls - refreshBefore, 1, 'Must not refresh twice when null-recovered token gets 401');
    assert.deepEqual(authErrors, [401, 401]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('OAuth-401-8: backward compatibility without refreshAccessToken preserves exact 2-arg behavior', async () => {
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: 'compat-proj', name: 'Compat', spreadsheetId: 'sheet-compat' }])
  );
  const origFetch = globalThis.fetch;
  const authErrors = [];
  let fetchCalls = 0;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/drive/v3/files?q=')) {
      return makeJsonResponse(200, { files: [] });
    }
    fetchCalls += 1;
    return makeJsonResponse(401, 'Unauthorized');
  };

  try {
    let token = 'tok-compat';
    const adapter = new GoogleSheetsAdapter(
      () => token,
      (status) => authErrors.push(status)
    );

    await assert.rejects(() => adapter.shareProject('compat-proj', 'x@y.com'), /API Error 401/);
    assert.equal(fetchCalls, 1);
    assert.deepEqual(authErrors, [401]);

    const modTime = await adapter.fetchDriveModifiedTime('sheet-compat');
    assert.equal(modTime, null);
    assert.equal(fetchCalls, 2);
    assert.deepEqual(authErrors, [401, 401]);

    token = null;
    await assert.rejects(() => adapter.createProject('NoAuth'), /Not authenticated/);
    const modTimeNoTok = await adapter.fetchDriveModifiedTime('sheet-compat');
    assert.equal(modTimeNoTok, null);
    assert.deepEqual(authErrors, [401, 401], 'Null token without refreshAccessToken must not call onAuthError');
  } finally {
    globalThis.fetch = origFetch;
  }
});
