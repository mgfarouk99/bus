/* ERC Transportation — service worker
   Purpose: make the app shell load offline and installable.
   Rules:
   - Only same-origin shell files (the two HTML pages, manifest, icons) are ever cached.
   - Firebase / Firestore / gstatic / cdnjs / map tiles / any live data always go to the network.
   - Pages use network-first, so a new upload shows up on the next launch; the cache is only a fallback. */
var VERSION = 'erc-shell-v1';
var SHELL = [
  './index.html',
  './index-map.html',
  './manifest.json',
  './icon.svg'
];
/* anything matching this is live data or third party: never touched */
var NEVER = /(firebase|firestore|googleapis|gstatic|firebaseio|cdnjs|jsdelivr|unpkg|nominatim|openstreetmap|tile\.|basemaps)/i;

function shellPath(pathname) {
  var scope = new URL(self.registration.scope).pathname;
  if (pathname.indexOf(scope) !== 0) return null;
  var rel = pathname.slice(scope.length);
  if (rel === '' || rel === 'index.html' || rel === 'index-map.html') return './' + (rel || 'index.html');
  if (SHELL.indexOf('./' + rel) !== -1) return './' + rel;
  return null;
}

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(VERSION).then(function (cache) {
      /* cache each file on its own so one missing icon cannot block the install */
      return Promise.all(SHELL.map(function (u) {
        return cache.add(new Request(u, { cache: 'reload' })).catch(function () {});
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        if (k.indexOf('erc-shell-') === 0 && k !== VERSION) return caches.delete(k);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;          /* Firebase, Leaflet, tiles: straight to network */
  if (NEVER.test(url.hostname + url.pathname)) return;      /* belt and braces */
  if (url.pathname.indexOf('/sw.js') !== -1) return;        /* never serve the worker itself from cache */
  var key = shellPath(url.pathname);
  if (!key) return;                                         /* not part of the shell: no caching */

  if (req.mode === 'navigate') {
    /* network-first: a fresh upload always wins, cache is the offline fallback.
       'no-cache' forces revalidation, so a new upload shows up on the next launch
       even if the host told the browser to keep the page for a few minutes. */
    var netReq;
    try { netReq = new Request(req, { cache: 'no-cache' }); } catch (err) { netReq = req; }
    e.respondWith(
      fetch(netReq).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(VERSION).then(function (c) { c.put(key, copy); });
        }
        return res;
      }).catch(function () {
        return caches.match(key).then(function (hit) {
          return hit || caches.match('./index.html');
        });
      })
    );
    return;
  }

  /* static shell assets: cache first, refresh in the background */
  e.respondWith(
    caches.match(key).then(function (hit) {
      var net = fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(VERSION).then(function (c) { c.put(key, copy); });
        }
        return res;
      }).catch(function () { return hit; });
      return hit || net;
    })
  );
});

/* إشعار «الباص قرب»: بيوصل من غير محتوى، والنص ثابت هنا */
self.addEventListener('push', function (e) {
  e.waitUntil(self.registration.showNotification('🔔 الباص قرب من محطتك', {
    body: 'انزل دلوقتي، وافتح التطبيق وأكد إنك واقف.',
    icon: './icon-192.png', lang: 'ar', dir: 'rtl', tag: 'bus-near', renotify: true, vibrate: [300, 100, 300]
  }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (cs) {
    for (var i = 0; i < cs.length; i++) if (cs[i].url.indexOf(self.registration.scope) === 0) return cs[i].focus();
    return self.clients.openWindow('./index.html');
  }));
});
