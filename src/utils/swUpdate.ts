import { showToast } from './toast';
import {
  NEW_VERSION_ACTION,
  NEW_VERSION_TOAST,
  type WaitingWorkerLike,
  announceWhenIdle,
  createThrottledUpdateCheck,
  isDialogOpen,
  watchControllerChanges,
  watchWaitingWorker,
} from './swUpdateCore';

export { NEW_VERSION_ACTION, NEW_VERSION_TOAST };

let pendingReload = false;
let reloadTriggered = false;
let cancelPendingAnnouncement: (() => void) | null = null;

function reloadOnce(): void {
  if (reloadTriggered) return;
  reloadTriggered = true;
  window.location.reload();
}

function showNewVersionToast(onReload: () => void): void {
  showToast(NEW_VERSION_TOAST, 'info', {
    id: 'sw-update',
    duration: Infinity,
    action: {
      label: NEW_VERSION_ACTION,
      testId: 'sw-update-reload-btn',
      onClick: onReload,
    },
  });
}

/**
 * Offer a Reload toast once a new worker is ready — deferred while a modal dialog is open.
 * Cancels any earlier pending poll so newer update notifications supersede stale ones.
 */
export function announceNewVersionWhenIdle(
  onReload = reloadOnce,
  retryMs = 2000
): void {
  cancelPendingAnnouncement?.();
  cancelPendingAnnouncement = announceWhenIdle({
    isDialogOpen: () => isDialogOpen(document),
    notify: () => {
      cancelPendingAnnouncement = null;
      showNewVersionToast(onReload);
    },
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: handle => window.clearTimeout(handle as number),
    retryMs,
  });
}

/**
 * Wire a ServiceWorkerRegistration to announce updates when a new worker finishes
 * installing and enters the waiting state.
 */
export function attachRegistrationUpdates(
  registration: ServiceWorkerRegistration,
  container: ServiceWorkerContainer
): void {
  watchWaitingWorker(
    registration,
    () => Boolean(container.controller),
    (waiting: WaitingWorkerLike) => {
      announceNewVersionWhenIdle(() => {
        // If another tab already activated this worker or a newer deploy superseded it,
        // reload immediately rather than posting a no-op SKIP_WAITING.
        if (
          waiting.state === 'activated' ||
          waiting.state === 'redundant' ||
          container.controller === waiting
        ) {
          reloadOnce();
          return;
        }
        if (pendingReload) return;
        pendingReload = true;
        waiting.addEventListener('statechange', () => {
          if (waiting.state === 'activated' || waiting.state === 'redundant') {
            reloadOnce();
          }
        });
        waiting.postMessage({ type: 'SKIP_WAITING' });
        // Fallback in case controllerchange/statechange does not fire promptly.
        window.setTimeout(reloadOnce, 1500);
      });
    }
  );
}

/** Listen for service worker controller changes and periodically check for updates. */
export function watchServiceWorkerUpdates(container: ServiceWorkerContainer): void {
  watchControllerChanges(container, () => {
    if (pendingReload) {
      reloadOnce();
      return;
    }
    announceNewVersionWhenIdle(reloadOnce);
  });

  // A hash-routed tab never navigates, so check for a new worker when it becomes visible
  // again (throttled to every 30 min).
  const checkForUpdate = createThrottledUpdateCheck(
    () => {
      container
        .getRegistration()
        .then(reg => reg?.update())
        .catch(() => {});
    },
    () => Date.now()
  );
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkForUpdate();
  });
}
