self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', event => { event.waitUntil(clients.claim()); });

const pushChannel = new BroadcastChannel('home-push');
const BADGE_DB_NAME = 'gg-app-badge';
const BADGE_STORE = 'badge';

function openBadgeDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(BADGE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(BADGE_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function readStoredBadgeCount(db) {
  return new Promise((resolve) => {
    const request = db.transaction(BADGE_STORE, 'readonly').objectStore(BADGE_STORE).get('count');
    request.onsuccess = () => {
      const value = request.result;
      resolve(typeof value === 'number' && value > 0 ? Math.floor(value) : 0);
    };
    request.onerror = () => resolve(0);
  });
}

function writeStoredBadgeCount(db, count) {
  return new Promise((resolve) => {
    const tx = db.transaction(BADGE_STORE, 'readwrite');
    tx.objectStore(BADGE_STORE).put(count, 'count');
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

// iOS only updates the home-screen icon while the app is backgrounded if the
// service worker sets the badge inside the push event. The page later replaces
// this with the real count (turns, invites, and friend requests).
async function setAppIconBadge(count) {
  const next = Math.max(0, Math.floor(count));
  try {
    const db = await openBadgeDb();
    await writeStoredBadgeCount(db, next);
    db.close();
  } catch {
    // The icon can still update when storage is unavailable.
  }
  if (!self.navigator || typeof self.navigator.setAppBadge !== 'function') return;
  if (next > 0) {
    await self.navigator.setAppBadge(next);
  } else if (typeof self.navigator.clearAppBadge === 'function') {
    await self.navigator.clearAppBadge();
  }
}

async function incrementAppIconBadge() {
  let current = 0;
  try {
    const db = await openBadgeDb();
    current = await readStoredBadgeCount(db);
    db.close();
  } catch {
    current = 0;
  }
  await setAppIconBadge(current + 1);
}

self.addEventListener('message', event => {
  if (event.data?.type !== 'SET_APP_BADGE') return;
  const count = Number(event.data.count);
  if (!Number.isFinite(count)) return;
  event.waitUntil(setAppIconBadge(count).catch(() => {}));
});

self.addEventListener('push', event => {
  if (!event.data) return;
  let payload;
  try { payload = event.data.json(); } catch { payload = {}; }
  const title = payload.title || 'Gaza Galaxy';
  const notificationData = payload.data || {};
  const options = {
    body: payload.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: notificationData,
  };
  const refreshMessage = {
    type: 'NOTIFICATION_RECEIVED',
    event: notificationData.event,
    game_id: notificationData.game_id,
  };
  event.waitUntil((async () => {
    await Promise.all([
      self.registration.showNotification(title, options),
      incrementAppIconBadge().catch(() => {}),
    ]);
    // Tell open pages only after the icon badge is stored, so their refresh
    // replaces that count instead of racing ahead of it.
    const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    pushChannel.postMessage(refreshMessage);
    for (const client of clientList) {
      client.postMessage(refreshMessage);
    }
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const gameId = event.notification.data?.game_id;
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.postMessage({ type: 'NOTIFICATION_CLICK', game_id: gameId });
          return client.focus();
        }
      }
      return clients.openWindow(gameId ? `/?game_id=${gameId}` : '/');
    })
  );
});
