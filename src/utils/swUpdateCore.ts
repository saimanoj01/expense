/**
 * Pure service-worker update logic (no React / toast imports) so it is unit-testable in
 * Node. `swUpdate.ts` wires it to the real toast and navigator.serviceWorker.
 */

export const NEW_VERSION_TOAST = 'A new version of Nidhi is ready.';
export const NEW_VERSION_ACTION = 'Reload';
/** A long-lived (hash-routed, never navigating) tab checks for a new worker at most this often. */
export const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;

export const OPEN_DIALOG_SELECTOR =
  'dialog[open], [role="dialog"]:not(dialog), [role="alertdialog"]:not(dialog)';

type QueryRoot = Pick<Document, 'querySelector'>;

/** True while any modal dialog is open (the update toast must not interrupt it). */
export function isDialogOpen(doc: QueryRoot | null | undefined): boolean {
  if (!doc) return false;
  return Boolean(doc.querySelector(OPEN_DIALOG_SELECTOR));
}

/**
 * A controller change is a *new version* only when this page was already controlled by
 * an older worker; the very first install (no previous controller) is not announced.
 */
export function isUpdateControllerChange(hadController: boolean, alreadyNotified: boolean): boolean {
  return hadController && !alreadyNotified;
}

export interface AnnounceDeps {
  isDialogOpen: () => boolean;
  notify: () => void;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  retryMs?: number;
}

/**
 * Show the toast once no dialog is open, re-checking every `retryMs` (default 2s).
 * Returns a cancel function so newer announcements can cleanly supersede an earlier poll.
 */
export function announceWhenIdle(deps: AnnounceDeps): () => void {
  let cancelled = false;
  let timerHandle: unknown = undefined;

  const tick = () => {
    if (cancelled) return;
    if (deps.isDialogOpen()) {
      timerHandle = deps.setTimeout(tick, deps.retryMs ?? 2000);
      return;
    }
    timerHandle = undefined;
    deps.notify();
  };

  tick();

  return () => {
    cancelled = true;
    if (timerHandle !== undefined && deps.clearTimeout) {
      deps.clearTimeout(timerHandle);
      timerHandle = undefined;
    }
  };
}

export interface UpdateContainer {
  readonly controller: unknown;
  addEventListener(type: 'controllerchange', listener: () => void): void;
}

/**
 * Listen for a new service worker taking control of this page and call `announce` once
 * per distinct controller swap. The very first install claims an uncontrolled page (not
 * an update), while later swaps on a long-lived tab are announced.
 */
export function watchControllerChanges(container: UpdateContainer, announce: () => void): void {
  let hadController = Boolean(container.controller);
  let lastNotifiedController: unknown = container.controller;
  container.addEventListener('controllerchange', () => {
    const current = container.controller;
    const isRepeat =
      hadController && current != null && current === lastNotifiedController;
    const isUpdate = isUpdateControllerChange(hadController, isRepeat);
    hadController = true;
    if (!isUpdate) {
      lastNotifiedController = current;
      return;
    }
    lastNotifiedController = current;
    announce();
  });
}

export interface WaitingWorkerLike {
  readonly state: string;
  postMessage(message: unknown): void;
  addEventListener(type: 'statechange', listener: () => void): void;
}

export interface RegistrationLike {
  readonly waiting: WaitingWorkerLike | null;
  readonly installing: WaitingWorkerLike | null;
  addEventListener(type: 'updatefound', listener: () => void): void;
}

/**
 * Watch a registration for waiting updated workers (safe for React.lazy code-split builds:
 * the new worker stays waiting until the user clicks Reload and sends SKIP_WAITING).
 * Deduplicates per worker instance and keeps listening for subsequent deploys on long-lived tabs.
 */
export function watchWaitingWorker(
  registration: RegistrationLike,
  hasController: () => boolean,
  onUpdateReady: (worker: WaitingWorkerLike) => void
): void {
  const notifiedWorkers = new WeakSet<WaitingWorkerLike>();
  const emitOnce = (worker: WaitingWorkerLike | null) => {
    if (!worker || notifiedWorkers.has(worker) || !hasController()) return;
    notifiedWorkers.add(worker);
    onUpdateReady(worker);
  };

  if (registration.waiting) {
    emitOnce(registration.waiting);
  }

  registration.addEventListener('updatefound', () => {
    const installing = registration.installing;
    if (!installing) return;
    installing.addEventListener('statechange', () => {
      if (installing.state === 'installed') {
        emitOnce(registration.waiting ?? installing);
      }
    });
  });
}

/**
 * Returns a function that triggers `check` at most once per `intervalMs`.
 * Call it on `visibilitychange → visible`.
 */
export function createThrottledUpdateCheck(
  check: () => void,
  now: () => number,
  intervalMs = UPDATE_CHECK_INTERVAL_MS
): () => boolean {
  let last = now();
  return () => {
    const t = now();
    if (t - last < intervalMs) return false;
    last = t;
    check();
    return true;
  };
}
