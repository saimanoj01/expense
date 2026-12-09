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
  retryMs?: number;
}

/** Show the toast once no dialog is open, re-checking every `retryMs` (default 2s). */
export function announceWhenIdle(deps: AnnounceDeps): void {
  if (deps.isDialogOpen()) {
    deps.setTimeout(() => announceWhenIdle(deps), deps.retryMs ?? 2000);
    return;
  }
  deps.notify();
}

export interface UpdateContainer {
  readonly controller: unknown;
  addEventListener(type: 'controllerchange', listener: () => void): void;
}

/**
 * Listen for a new service worker taking control of this page and call `announce` once.
 * The controller is tracked live: the first-ever install claims an uncontrolled page (not
 * an update), while a later swap in the same tab (old worker → new worker) is announced.
 */
export function watchControllerChanges(container: UpdateContainer, announce: () => void): void {
  let hadController = Boolean(container.controller);
  let notified = false;
  container.addEventListener('controllerchange', () => {
    const isUpdate = isUpdateControllerChange(hadController, notified);
    hadController = true;
    if (!isUpdate) return;
    notified = true;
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
 * Watch a registration for a waiting updated worker (safe for React.lazy code-split builds:
 * the new worker stays waiting until the user clicks Reload and sends SKIP_WAITING).
 */
export function watchWaitingWorker(
  registration: RegistrationLike,
  hasController: () => boolean,
  onUpdateReady: (worker: WaitingWorkerLike) => void
): void {
  let notified = false;
  const emitOnce = (worker: WaitingWorkerLike | null) => {
    if (!worker || notified || !hasController()) return;
    notified = true;
    onUpdateReady(worker);
  };

  if (registration.waiting) {
    emitOnce(registration.waiting);
    return;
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
