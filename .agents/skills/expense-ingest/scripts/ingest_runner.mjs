/**
 * Nebula Expense Tracker — Checked-In Node.js Runner for `ingest_transactions.py`
 *
 * Safety:
 * - Static checked-in module (eliminates inline `node -e` dynamic execution).
 * - Derives `repoRoot` strictly from `import.meta.url` (no env-controlled import paths).
 * - Hardcodes Google OAuth2 token endpoint (`https://oauth2.googleapis.com/token`) and
 *   rejects any service account JSON with a non-Google `token_uri` (prevents SSRF /
 *   credential exfiltration).
 * - Never writes outside the caller-specified `--state-file` (with `.lock` and `.tmp`
 *   in the same directory) or the explicitly authorized Google Spreadsheet.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import module from 'node:module';

const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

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

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..', '..', '..', '..');

const { LocalStorageAdapter, GoogleSheetsAdapter, DEFAULT_CATEGORIES } = await import(
  pathToFileURL(path.join(repoRoot, 'src/services/storage.ts')).href
);
const { ingestTransactions } = await import(
  pathToFileURL(path.join(repoRoot, 'src/services/ingestion/transactionIngestService.ts')).href
);

async function mintServiceAccountAccessToken(saCreds) {
  if (saCreds.token_uri && saCreds.token_uri !== GOOGLE_OAUTH_TOKEN_URL) {
    throw new Error(
      `Refusing non-Google service account token_uri: expected ${GOOGLE_OAUTH_TOKEN_URL}`
    );
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claimSet = Buffer.from(
    JSON.stringify({
      iss: saCreds.client_email,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: GOOGLE_OAUTH_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  ).toString('base64url');

  const signingInput = `${header}.${claimSet}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(saCreds.private_key, 'base64url');
  const assertion = `${signingInput}.${signature}`;

  const res = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Failed to mint Service Account token (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return data.access_token;
}

async function resolveGoogleAccessToken(cfg) {
  if (cfg.accessToken) return cfg.accessToken;
  const rawSaJson =
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON ||
    (cfg.serviceAccountFile && fs.existsSync(path.resolve(cfg.serviceAccountFile))
      ? fs.readFileSync(path.resolve(cfg.serviceAccountFile), 'utf8')
      : null);
  if (rawSaJson) {
    const saCreds = JSON.parse(rawSaJson);
    return await mintServiceAccountAccessToken(saCreds);
  }
  return null;
}

const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const { request, config } = payload;
const projectId = request.projectId;

let releaseStateLock = null;
let existingStateData = null;
let adapter;

if (config.spreadsheetId) {
  const token = await resolveGoogleAccessToken(config);
  if (!token) {
    throw new Error(
      '`--spreadsheet-id` was provided without credentials. Supply `--access-token` / `GOOGLE_ACCESS_TOKEN` or `--service-account` / `GOOGLE_SERVICE_ACCOUNT_JSON`.'
    );
  }
  globalThis.localStorage.setItem(
    'expense_google_projects',
    JSON.stringify([{ id: projectId, name: projectId, spreadsheetId: config.spreadsheetId }])
  );
  adapter = new GoogleSheetsAdapter(() => token);
} else {
  if (config.stateFile && !config.spreadsheetId) {
    const lockPath = `${path.resolve(config.stateFile)}.lock`;
    const deadline = Date.now() + 30000;
    for (;;) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        fs.closeSync(fd);
        releaseStateLock = () => {
          try {
            fs.unlinkSync(lockPath);
          } catch {}
        };
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try {
          if (Date.now() - fs.statSync(lockPath).mtimeMs > 120000) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {}
        if (Date.now() > deadline) {
          throw new Error('Timed out waiting for state-file lock: ' + lockPath);
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  if (config.stateFile) {
    const stateFilePath = path.resolve(config.stateFile);
    // Pre-populate expense_projects before constructing LocalStorageAdapter so seedMockDatabase() never leaks demo data
    globalThis.localStorage.setItem(
      'expense_projects',
      JSON.stringify([{ id: projectId, name: projectId }])
    );
    if (fs.existsSync(stateFilePath)) {
      const stateData = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
      if (!stateData || typeof stateData !== 'object' || Array.isArray(stateData)) {
        throw new Error(`State file must contain a JSON object: ${stateFilePath}`);
      }
      existingStateData = stateData;
      globalThis.localStorage.setItem(
        `expense_txs_${projectId}`,
        JSON.stringify(Array.isArray(stateData.transactions) ? stateData.transactions : [])
      );
      globalThis.localStorage.setItem(
        `expense_categories_${projectId}`,
        JSON.stringify(Array.isArray(stateData.categories) ? stateData.categories : DEFAULT_CATEGORIES)
      );
      if (Array.isArray(stateData.budgets)) {
        globalThis.localStorage.setItem(
          `expense_budgets_${projectId}`,
          JSON.stringify(stateData.budgets)
        );
      }
      if (Array.isArray(stateData.locks)) {
        globalThis.localStorage.setItem(
          `expense_locks_${projectId}`,
          JSON.stringify(stateData.locks)
        );
      }
      if (stateData.notes && typeof stateData.notes === 'object' && !Array.isArray(stateData.notes)) {
        globalThis.localStorage.setItem(
          `expense_budget_notes_${projectId}`,
          JSON.stringify(stateData.notes)
        );
      }
      if (stateData.ingestState) {
        globalThis.localStorage.setItem(
          `expense_ingest_state_${projectId}`,
          JSON.stringify(stateData.ingestState)
        );
      }
    } else {
      globalThis.localStorage.setItem(`expense_txs_${projectId}`, '[]');
      globalThis.localStorage.setItem(
        `expense_categories_${projectId}`,
        JSON.stringify(DEFAULT_CATEGORIES)
      );
    }
  }
  adapter = new LocalStorageAdapter();
}

let response;
try {
  response = await ingestTransactions(request, adapter);

  if (config.stateFile && !config.spreadsheetId && !response.dryRun) {
    const stateFilePath = path.resolve(config.stateFile);
    const updatedTransactions = await adapter.getTransactions(projectId);
    const updatedCategories = await adapter.getCategories(projectId);
    const updatedIngestState = await adapter.getIngestState(projectId);
    const tmpPath = `${stateFilePath}.${process.pid}.tmp`;
    const nextStatePayload = {
      ...(existingStateData && typeof existingStateData === 'object' && !Array.isArray(existingStateData)
        ? existingStateData
        : {}),
      projectId,
      updatedAt: new Date().toISOString(),
      transactions: updatedTransactions,
      categories: updatedCategories,
      ingestState: updatedIngestState,
    };
    fs.writeFileSync(tmpPath, JSON.stringify(nextStatePayload, null, 2), 'utf8');
    fs.renameSync(tmpPath, stateFilePath);
  }
} finally {
  if (releaseStateLock) releaseStateLock();
}

process.stdout.write(JSON.stringify(response));
