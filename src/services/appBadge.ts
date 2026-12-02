// The installed phone app only badges its icon from the service worker while
// the page is in the background. The page still sets the badge when it is
// open, and tells the worker the real count so the next push adds to it.

type BadgeNavigator = Navigator & {
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

export function applyAppBadge(count: number): void {
  if (typeof navigator === 'undefined') return;

  const next = Math.max(0, Math.floor(count));
  const badgeNavigator = navigator as BadgeNavigator;

  if (next > 0 && typeof badgeNavigator.setAppBadge === 'function') {
    void badgeNavigator.setAppBadge(next).catch(() => {});
  } else if (next === 0 && typeof badgeNavigator.clearAppBadge === 'function') {
    void badgeNavigator.clearAppBadge().catch(() => {});
  }

  if (!('serviceWorker' in navigator)) return;
  void navigator.serviceWorker.ready
    .then((registration) => {
      registration.active?.postMessage({ type: 'SET_APP_BADGE', count: next });
    })
    .catch(() => {});
}
