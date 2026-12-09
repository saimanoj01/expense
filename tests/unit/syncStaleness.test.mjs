import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import module from 'node:module';

// Register extensionless TypeScript resolver hook for Node 24
if (typeof module.registerHooks === 'function') {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !path.extname(specifier) &&
        context.parentURL
      ) {
        const parentPath = fileURLToPath(context.parentURL);
        const parentDir = path.dirname(parentPath);
        for (const ext of ['.ts', '.tsx', '.mjs', '.js']) {
          const candidate = path.resolve(parentDir, `${specifier}${ext}`);
          if (fs.existsSync(candidate)) {
            return nextResolve(pathToFileURL(candidate).href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../..');

const { DEFAULT_CATEGORIES } = await import(
  pathToFileURL(path.join(repoRoot, 'src/services/storage.ts')).href
);
const {
  SYNC_STALE_THRESHOLD_MS,
  computeWorkspaceHygieneReport,
  formatLocalIsoDateFromTimestamp,
  isSyncTimestampStale,
  resolveLatestSyncAt,
} = await import(
  pathToFileURL(path.join(repoRoot, 'src/utils/workspacePortability.ts')).href
);

function makeTxn(overrides = {}) {
  return {
    id: overrides.id ?? 'tx-1',
    date: overrides.date ?? '2026-12-08',
    category: overrides.category ?? 'food',
    subCategory: overrides.subCategory ?? null,
    amount: overrides.amount ?? 25,
    type: overrides.type ?? 'expense',
    description: overrides.description ?? 'Coffee Shop',
    notes: overrides.notes ?? '',
    labels: overrides.labels ?? [],
    hash: overrides.hash ?? 'abc123',
    spendingBucket: overrides.spendingBucket ?? 'flexible',
    meta: overrides.meta,
  };
}

test('resolveLatestSyncAt sorts mixed timezone offsets and fractional seconds numerically (not lexicographically)', () => {
  // Lexicographically '2026-12-08T15:00:00Z' > '2026-12-08T10:00:00-08:00',
  // but numerically 10:00:00-08:00 == 18:00:00Z (3 hours later).
  const ingestState = {
    version: 1,
    tombstones: [],
    sources: {
      'gpay-plaid': {
        sourceId: 'gpay-plaid',
        lastSyncAt: '2026-12-08T15:00:00Z',
        totalIngested: 10,
      },
      'amazon-email': {
        sourceId: 'amazon-email',
        lastSyncAt: '2026-12-08T10:00:00-08:00',
        totalIngested: 4,
      },
    },
    recentRuns: [
      {
        runId: 'run-1',
        sourceId: 'gpay-plaid',
        timestamp: '2026-12-08T15:00:00.500Z',
        inserted: 1,
        flagged: 0,
        merged: 0,
        updated: 0,
        removed: 0,
        skipped: 0,
      },
    ],
  };

  assert.equal(resolveLatestSyncAt(ingestState, []), '2026-12-08T10:00:00-08:00');

  // Lexicographically 'Z' (90) > '.' (46), so '...:00Z' wrongly beat '...:00.500Z' under Array.sort().
  const fractionalState = {
    version: 1,
    tombstones: [],
    sources: {
      'gpay-plaid': {
        sourceId: 'gpay-plaid',
        lastSyncAt: '2026-12-08T16:00:00Z',
      },
    },
    recentRuns: [
      {
        runId: 'run-frac',
        sourceId: 'gpay-plaid',
        timestamp: '2026-12-08T16:00:00.500Z',
        inserted: 0,
        flagged: 0,
        merged: 0,
        updated: 0,
        removed: 0,
        skipped: 3,
      },
    ],
  };

  assert.equal(resolveLatestSyncAt(fractionalState, []), '2026-12-08T16:00:00.500Z');
});

test('resolveLatestSyncAt harvests valid transaction meta.ingestedAt alongside ingestState and ignores invalid timestamps', () => {
  const frozenIngestState = {
    version: 1,
    tombstones: [],
    sources: {
      'gpay-plaid': {
        sourceId: 'gpay-plaid',
        lastSyncAt: '2026-11-06T20:00:00Z',
        totalIngested: 23,
      },
      'corrupt-src': {
        sourceId: 'corrupt-src',
        lastSyncAt: 'zzzz-not-a-timestamp',
      },
    },
    recentRuns: [
      {
        runId: 'run-old',
        sourceId: 'gpay-plaid',
        timestamp: '2026-11-06T20:00:00Z',
        inserted: 23,
        flagged: 0,
        merged: 0,
        updated: 0,
        removed: 0,
        skipped: 0,
      },
    ],
  };

  const transactions = [
    makeTxn({ id: 'tx-old', date: '2026-11-06', meta: { ingestedAt: '2026-11-06T20:00:00Z' } }),
    makeTxn({ id: 'tx-bad', date: '2026-12-08', meta: { ingestedAt: 'invalid-date' } }),
    makeTxn({ id: 'tx-new', date: '2026-12-08', meta: { ingestedAt: '2026-12-08T16:07:35Z' } }),
  ];

  assert.equal(
    resolveLatestSyncAt(frozenIngestState, transactions),
    '2026-12-08T16:07:35Z'
  );

  // Also works when ingestState is null/missing completely
  assert.equal(resolveLatestSyncAt(null, transactions), '2026-12-08T16:07:35Z');
});

test('resolveLatestSyncAt does NOT fabricate sync recency from manual tx.date without meta.ingestedAt', () => {
  const manualTxns = [
    makeTxn({ id: 'tx-manual-1', date: '2026-12-08', meta: undefined }),
    makeTxn({ id: 'tx-manual-2', date: '2026-12-09', meta: { account: 'cash' } }),
  ];

  assert.equal(resolveLatestSyncAt(null, manualTxns), null);

  const staleIngest = {
    version: 1,
    tombstones: [],
    sources: {
      'gpay-plaid': {
        sourceId: 'gpay-plaid',
        lastSyncAt: '2026-11-06T20:00:00Z',
      },
    },
    recentRuns: [],
  };

  assert.equal(resolveLatestSyncAt(staleIngest, manualTxns), '2026-11-06T20:00:00Z');
});

test('resolveLatestSyncAt picks newer ingestState timestamp on 0-new-transaction runs', () => {
  const freshZeroInsertIngest = {
    version: 1,
    tombstones: [],
    sources: {
      'gpay-plaid': {
        sourceId: 'gpay-plaid',
        lastSyncAt: '2026-12-08T16:05:00Z',
        totalIngested: 23,
      },
    },
    recentRuns: [
      {
        runId: 'run-zero',
        sourceId: 'gpay-plaid',
        timestamp: '2026-12-08T16:05:00Z',
        inserted: 0,
        flagged: 0,
        merged: 0,
        updated: 0,
        removed: 0,
        skipped: 5,
      },
    ],
  };

  const olderTxns = [
    makeTxn({ id: 'tx-older', date: '2026-12-01', meta: { ingestedAt: '2026-12-01T16:00:00Z' } }),
  ];

  assert.equal(
    resolveLatestSyncAt(freshZeroInsertIngest, olderTxns),
    '2026-12-08T16:05:00Z'
  );
});

test('isSyncTimestampStale enforces the >36h threshold accurately', () => {
  assert.equal(SYNC_STALE_THRESHOLD_MS, 36 * 60 * 60 * 1000);

  const nowMs = Date.parse('2026-12-09T06:00:00Z');

  // Missing or invalid timestamps are never marked stale
  assert.equal(isSyncTimestampStale(null, nowMs), false);
  assert.equal(isSyncTimestampStale(undefined, nowMs), false);
  assert.equal(isSyncTimestampStale('', nowMs), false);
  assert.equal(isSyncTimestampStale('not-a-date', nowMs), false);

  // Recent (<36h) and future timestamps are fresh
  assert.equal(isSyncTimestampStale('2026-12-08T16:00:00Z', nowMs), false); // 14h ago
  assert.equal(isSyncTimestampStale('2026-12-09T07:00:00Z', nowMs), false); // 1h in future

  // Exact 36h boundary is NOT stale (strict > 36h)
  const exactBoundaryIso = new Date(nowMs - SYNC_STALE_THRESHOLD_MS).toISOString();
  assert.equal(isSyncTimestampStale(exactBoundaryIso, nowMs), false);

  // 36h + 1ms IS stale
  const justOverBoundaryIso = new Date(nowMs - SYNC_STALE_THRESHOLD_MS - 1).toISOString();
  assert.equal(isSyncTimestampStale(justOverBoundaryIso, nowMs), true);

  // 32 days ago (Nov 6 viewed on Dec 9) IS stale
  assert.equal(isSyncTimestampStale('2026-11-06T20:00:00Z', nowMs), true);

  // Timezone-offset timestamp 14h ago is fresh, 40h ago is stale
  assert.equal(isSyncTimestampStale('2026-12-08T08:00:00-08:00', nowMs), false); // 16:00Z -> 14h ago
  assert.equal(isSyncTimestampStale('2026-12-07T06:00:00-08:00', nowMs), true);  // 14:00Z -> 40h ago
});

test('computeWorkspaceHygieneReport uses numeric sorting and harvests meta.ingestedAt', () => {
  const ingestState = {
    version: 1,
    tombstones: ['deadbeef12345678'],
    sources: {
      'gpay-plaid': {
        sourceId: 'gpay-plaid',
        lastSyncAt: '2026-12-08T15:00:00Z',
        totalIngested: 5,
      },
      'amazon-email': {
        sourceId: 'amazon-email',
        lastSyncAt: '2026-12-08T09:00:00-08:00', // 17:00:00Z (later than 15:00:00Z)
        totalIngested: 2,
      },
    },
    recentRuns: [],
  };

  const transactions = [
    makeTxn({ id: 'tx-1', date: '2026-12-08', meta: { ingestedAt: '2026-12-08T18:30:00Z' } }),
  ];

  const report = computeWorkspaceHygieneReport({
    transactions,
    categories: DEFAULT_CATEGORIES,
    locks: [],
    ingestState,
  });

  assert.equal(report.syncSummary.lastSyncAt, '2026-12-08T18:30:00Z');
  assert.deepEqual(report.syncSummary.sourceIds, ['gpay-plaid', 'amazon-email']);
  assert.equal(report.syncSummary.tombstoneCount, 1);

  // Without a newer tx meta.ingestedAt, numeric sort still picks 09:00:00-08:00 over 15:00:00Z
  const reportWithoutNewerTx = computeWorkspaceHygieneReport({
    transactions: [makeTxn({ id: 'tx-2', date: '2026-12-08' })],
    categories: DEFAULT_CATEGORIES,
    locks: [],
    ingestState,
  });
  assert.equal(reportWithoutNewerTx.syncSummary.lastSyncAt, '2026-12-08T09:00:00-08:00');
});

test('resolveLatestSyncAt ignores manual-only sources (csv-import, manual, receipt) so CSV imports cannot suppress stale-sync alerts', () => {
  const staleIngest = {
    version: 1,
    tombstones: [],
    sources: {
      'gpay-plaid': {
        sourceId: 'gpay-plaid',
        lastSyncAt: '2026-11-06T20:00:00Z',
      },
    },
    recentRuns: [],
  };

  const manualImportTxns = [
    makeTxn({
      id: 'tx-csv',
      date: '2026-12-08',
      meta: { sources: ['csv-import'], ingestedAt: '2026-12-08T18:00:00Z' },
    }),
    makeTxn({
      id: 'tx-manual',
      date: '2026-12-08',
      meta: { sources: ['manual'], ingestedAt: '2026-12-08T19:00:00Z' },
    }),
    makeTxn({
      id: 'tx-receipt',
      date: '2026-12-08',
      meta: { sources: ['Receipt', 'csv-import'], ingestedAt: '2026-12-08T20:00:00Z' },
    }),
  ];

  // Manual-only rows must not hide stale automated ingestState or fabricate lastSyncAt
  assert.equal(resolveLatestSyncAt(staleIngest, manualImportTxns), '2026-11-06T20:00:00Z');
  assert.equal(resolveLatestSyncAt(null, manualImportTxns), null);

  // Automated sources, source-less automated ingest rows, and CSV rows later claimed by an automated source ARE harvested
  const automatedTxns = [
    ...manualImportTxns,
    makeTxn({
      id: 'tx-sourceless',
      date: '2026-12-07',
      meta: { ingestedAt: '2026-12-07T16:00:00Z' },
    }),
  ];
  assert.equal(resolveLatestSyncAt(staleIngest, automatedTxns), '2026-12-07T16:00:00Z');

  const mixedClaimedTxns = [
    ...automatedTxns,
    makeTxn({
      id: 'tx-csv-then-plaid',
      date: '2026-12-08',
      meta: { sources: ['csv-import', 'gpay-plaid'], ingestedAt: '2026-12-08T16:15:00Z' },
    }),
  ];
  assert.equal(resolveLatestSyncAt(staleIngest, mixedClaimedTxns), '2026-12-08T16:15:00Z');
});

test('formatLocalIsoDateFromTimestamp converts valid timestamps to local YYYY-MM-DD and rejects invalid inputs', () => {
  assert.equal(formatLocalIsoDateFromTimestamp(null), null);
  assert.equal(formatLocalIsoDateFromTimestamp(undefined), null);
  assert.equal(formatLocalIsoDateFromTimestamp(''), null);
  assert.equal(formatLocalIsoDateFromTimestamp('not-a-date'), null);

  const iso = '2026-12-09T02:30:00Z';
  const expectedDate = new Date(Date.parse(iso));
  const expectedLocal = `${expectedDate.getFullYear()}-${String(expectedDate.getMonth() + 1).padStart(2, '0')}-${String(expectedDate.getDate()).padStart(2, '0')}`;
  assert.equal(formatLocalIsoDateFromTimestamp(iso), expectedLocal);
});
