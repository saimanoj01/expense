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
 */
export function announceNewVersionWhenIdle(onReload = () => window.location.reload(), retryMs = 2000): void {
  announceWhenIdle({
    isDialogOpen: () => isDialogOpen(document),
    notify: () => showNewVersionToast(onReload),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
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
        pendingReload = true;
        waiting.postMessage({ type: 'SKIP_WAITING' });
      });
    }
  );
}

/** Listen for service worker controller changes and periodically check for updates. */
export function watchServiceWorkerUpdates(container: ServiceWorkerContainer): void {
  watchControllerChanges(container, () => {
    if (pendingReload) {
      window.location.reload();
      return;
    }
    announceNewVersionWhenIdle();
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
