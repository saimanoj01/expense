import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');

const {
  PRECACHE_PLACEHOLDER,
  BUILD_ID_PLACEHOLDER,
  SHELL_FILES,
  buildPrecacheList,
  computeBuildId,
  injectSwManifest,
  injectIntoDist,
} = await import(pathToFileURL(path.join(repoRoot, 'scripts/swPrecache.mjs')).href);

const {
  NEW_VERSION_TOAST,
  NEW_VERSION_ACTION,
  UPDATE_CHECK_INTERVAL_MS,
  isDialogOpen,
  announceWhenIdle,
  watchControllerChanges,
  watchWaitingWorker,
  createThrottledUpdateCheck,
} = await import(pathToFileURL(path.join(repoRoot, 'src/utils/swUpdateCore.ts')).href);

test('swPrecache: buildPrecacheList keeps shell files & hashed assets while skipping source maps', () => {
  const list = buildPrecacheList([
    './index.html',
    'manifest.webmanifest',
    'icon-192.png',
    'icon-512.png',
    'apple-touch-icon.png',
    'assets\\index-abc123.js',
    'assets/vendor-react-def456.js',
    'assets/index-abc123.js.map',
    'sw.js',
    'og-banner.jpg',
    'assets/index-abc123.js', // duplicate
  ]);

  assert.deepEqual(list, [
    'apple-touch-icon.png',
    'assets/index-abc123.js',
    'assets/vendor-react-def456.js',
    'icon-192.png',
    'icon-512.png',
    'index.html',
    'manifest.webmanifest',
  ]);
  assert.ok(SHELL_FILES.includes('manifest.webmanifest'));
});

test('swPrecache: computeBuildId produces deterministic 12-hex hash and rotates when shell content changes', () => {
  const list = ['index.html', 'assets/app-111.js'];
  const id1 = computeBuildId(list, { 'index.html': 'v1', 'assets/app-111.js': 'js1' });
  const id2 = computeBuildId([...list].reverse(), { 'index.html': 'v1', 'assets/app-111.js': 'js1' });
  const id3 = computeBuildId(list, { 'index.html': 'v2', 'assets/app-111.js': 'js1' });

  assert.match(id1, /^[0-9a-f]{12}$/);
  assert.equal(id1, id2);
  assert.notEqual(id1, id3);
});

test('swPrecache: injectSwManifest replaces placeholders and rejects invalid inputs', () => {
  const template = `const P = ${PRECACHE_PLACEHOLDER}; const B = ${BUILD_ID_PLACEHOLDER};`;
  const out = injectSwManifest(template, ['index.html'], 'a1b2c3d4e5f6');
  assert.equal(out, 'const P = ["index.html"]; const B = "a1b2c3d4e5f6";');

  assert.throws(() => injectSwManifest('no placeholders', ['index.html'], 'a1b2c3d4e5f6'));
  assert.throws(() => injectSwManifest(template, ['index.html'], 'not-hex'));
});

test('swPrecache: injectIntoDist rewrites dist/sw.js and supports templatePath re-injection', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nidhi-sw-unit-'));
  try {
    fs.mkdirSync(path.join(tmp, 'assets'));
    fs.writeFileSync(path.join(tmp, 'index.html'), '<html>v1</html>');
    fs.writeFileSync(path.join(tmp, 'manifest.webmanifest'), '{}');
    fs.writeFileSync(path.join(tmp, 'assets/index-123.js'), 'console.log(1);');
    fs.writeFileSync(path.join(tmp, 'assets/index-123.js.map'), '{}');
    const templatePath = path.join(repoRoot, 'public/sw.js');
    fs.copyFileSync(templatePath, path.join(tmp, 'sw.js'));

    const res1 = injectIntoDist(tmp, { templatePath });
    assert.ok(res1);
    assert.match(res1.buildId, /^[0-9a-f]{12}$/);
    assert.deepEqual(res1.list, ['assets/index-123.js', 'index.html', 'manifest.webmanifest']);

    const builtSw = fs.readFileSync(path.join(tmp, 'sw.js'), 'utf8');
    assert.ok(!builtSw.includes('__EXPENSE_BUILD_ID__'));
    assert.ok(builtSw.includes(res1.buildId));
    assert.ok(builtSw.includes('assets/index-123.js'));

    // Re-inject after an unhashed shell file changes (watch-mode rebuild)
    fs.writeFileSync(path.join(tmp, 'index.html'), '<html>v2</html>');
    const res2 = injectIntoDist(tmp, { templatePath });
    assert.ok(res2);
    assert.notEqual(res2.buildId, res1.buildId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function fakeContainer(controller) {
  const target = new EventTarget();
  return {
    controller,
    addEventListener: (type, fn) => target.addEventListener(type, fn),
    fire: () => target.dispatchEvent(new Event('controllerchange')),
  };
}

test('swUpdateCore: watchControllerChanges stays silent on first install and announces distinct controlled swaps', () => {
  let count = 0;
  const fresh = fakeContainer(null);
  watchControllerChanges(fresh, () => {
    count += 1;
  });
  fresh.controller = { id: 'sw-v1' };
  fresh.fire(); // first install
  assert.equal(count, 0);
  fresh.controller = { id: 'sw-v2' };
  fresh.fire(); // subsequent swap
  assert.equal(count, 1);
  fresh.fire(); // duplicate event for same controller
  assert.equal(count, 1);
  fresh.controller = { id: 'sw-v3' };
  fresh.fire(); // another deploy on long-lived tab
  assert.equal(count, 2);

  let controlledCount = 0;
  const controlled = fakeContainer({ id: 'old-sw' });
  watchControllerChanges(controlled, () => {
    controlledCount += 1;
  });
  controlled.controller = { id: 'new-sw' };
  controlled.fire();
  controlled.fire();
  assert.equal(controlledCount, 1);
});

test('swUpdateCore: watchWaitingWorker handles pre-existing waiting worker and subsequent updatefound deploys', () => {
  const regTarget = new EventTarget();
  const initialWaiting = {
    state: 'installed',
    postMessage() {},
    addEventListener() {},
  };

  const registration = {
    waiting: initialWaiting,
    installing: null,
    addEventListener: (type, fn) => regTarget.addEventListener(type, fn),
  };

  const readyWorkers = [];
  watchWaitingWorker(registration, () => true, w => readyWorkers.push(w));
  assert.equal(readyWorkers.length, 1);
  assert.equal(readyWorkers[0], initialWaiting);

  // Subsequent deploy on the same long-lived tab still notifies once
  const workerTarget = new EventTarget();
  const nextWorker = {
    state: 'installing',
    postMessage() {},
    addEventListener: (type, fn) => workerTarget.addEventListener(type, fn),
  };
  registration.installing = nextWorker;
  regTarget.dispatchEvent(new Event('updatefound'));
  nextWorker.state = 'installed';
  registration.waiting = nextWorker;
  workerTarget.dispatchEvent(new Event('statechange'));
  workerTarget.dispatchEvent(new Event('statechange'));

  assert.equal(readyWorkers.length, 2);
  assert.equal(readyWorkers[1], nextWorker);
});

test('swUpdateCore: announceWhenIdle defers while a modal dialog is open, supports cancellation, and notifies once closed', () => {
  let dialogOpen = true;
  const timers = [];
  let cleared = 0;
  let notified = 0;
  const deps = {
    isDialogOpen: () => dialogOpen,
    notify: () => {
      notified += 1;
    },
    setTimeout: (fn, ms) => {
      const handle = { fn, ms };
      timers.push(handle);
      return handle;
    },
    clearTimeout: () => {
      cleared += 1;
    },
    retryMs: 2000,
  };

  const cancelFirst = announceWhenIdle(deps);
  assert.equal(notified, 0);
  assert.equal(timers.length, 1);
  cancelFirst();
  assert.equal(cleared, 1);
  timers.shift().fn(); // cancelled callback is a no-op
  assert.equal(notified, 0);

  announceWhenIdle(deps);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 2000);
  timers.shift().fn(); // still open -> re-schedules
  assert.equal(notified, 0);
  assert.equal(timers.length, 1);

  dialogOpen = false;
  timers.shift().fn();
  assert.equal(notified, 1);
  assert.equal(timers.length, 0);

  const doc = sel => ({ querySelector: q => (q.includes(sel) ? {} : null) });
  assert.equal(isDialogOpen({ querySelector: () => null }), false);
  assert.equal(isDialogOpen(doc('[role="dialog"]')), true);
  assert.equal(NEW_VERSION_TOAST, 'A new version of Nidhi is ready.');
  assert.equal(NEW_VERSION_ACTION, 'Reload');
});

test('swUpdateCore: throttled update check fires at most once per 30-minute interval', () => {
  let t = 1000;
  let checks = 0;
  const check = createThrottledUpdateCheck(
    () => {
      checks += 1;
    },
    () => t,
    UPDATE_CHECK_INTERVAL_MS
  );
  assert.equal(check(), false);
  t += UPDATE_CHECK_INTERVAL_MS - 1;
  assert.equal(check(), false);
  t += 1;
  assert.equal(check(), true);
  assert.equal(check(), false);
  assert.equal(checks, 1);
});

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.deepEqual(buf.subarray(0, 8), pngMagic, `Invalid PNG header for ${filePath}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

test('PWA assets: manifest.webmanifest, PNG icons (with exact dimensions), and public/sw.js satisfy Android installability criteria', () => {
  const manifestPath = path.join(repoRoot, 'public/manifest.webmanifest');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.name, 'Nidhi');
  assert.equal(manifest.short_name, 'Nidhi');
  assert.equal(manifest.id, './');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');

  const has192 = manifest.icons.some(i => i.sizes === '192x192' && i.type === 'image/png');
  const has512Any = manifest.icons.some(
    i => i.sizes === '512x512' && i.type === 'image/png' && String(i.purpose).includes('any')
  );
  const has512Maskable = manifest.icons.some(
    i => i.sizes === '512x512' && i.type === 'image/png' && String(i.purpose).includes('maskable')
  );
  assert.equal(has192, true);
  assert.equal(has512Any, true);
  assert.equal(has512Maskable, true);

  // Verify every icon file referenced by manifest exists and matches declared PNG dimensions
  for (const icon of manifest.icons) {
    const file = path.join(repoRoot, 'public', icon.src.replace(/^\.\//, ''));
    assert.equal(fs.existsSync(file), true, `Missing icon ${file}`);
    const [expectedW, expectedH] = icon.sizes.split('x').map(Number);
    const dims = readPngDimensions(file);
    assert.deepEqual(dims, { width: expectedW, height: expectedH });
  }

  // Verify apple-touch-icon exists and is 180x180 PNG
  const appleIcon = path.join(repoRoot, 'public/apple-touch-icon.png');
  assert.equal(fs.existsSync(appleIcon), true);
  assert.deepEqual(readPngDimensions(appleIcon), { width: 180, height: 180 });

  // Verify public/sw.js retains placeholders, scopes cache matches, and has Nidhi offline screen
  const swSource = fs.readFileSync(path.join(repoRoot, 'public/sw.js'), 'utf8');
  assert.ok(swSource.includes(PRECACHE_PLACEHOLDER));
  assert.ok(swSource.includes(BUILD_ID_PLACEHOLDER));
  assert.ok(swSource.includes("You're offline · Nidhi"));
  assert.ok(swSource.includes('matchInShell('));
  assert.ok(!swSource.includes('caches.match('));
});
