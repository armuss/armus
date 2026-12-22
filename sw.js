// ARMUS service worker - exists only to receive Web Push events and show
// a system notification (migration_98.sql / send-push-notification Edge
// Function). Registered once from dashboard.html's "Bildirimler" section
// (navigator.serviceWorker.register("/sw.js")); applies site-wide since
// it's served from the origin root, but nothing else on the site depends
// on it - every page works identically with no service worker at all.

self.addEventListener("push", event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_e) { /* ignore */ }

  const title = data.title || "ARMUS";
  const options = {
    body: data.body || "",
    icon: "/favicon-32x32.png",
    badge: "/favicon-32x32.png",
    data: { url: data.url || "/dashboard.html" },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("activate", event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  // only a page on this site - a push payload is never allowed to open
  // somewhere else
  let target;
  try {
    target = new URL((event.notification.data && event.notification.data.url) || "/dashboard.html", self.location.origin);
  } catch (_e) {
    target = new URL("/dashboard.html", self.location.origin);
  }
  if (target.origin !== self.location.origin) target = new URL("/dashboard.html", self.location.origin);

  // an open tab is never navigated away: it might be a live lesson
  // (class - the call would drop) or a half-written message or form.
  // The tab already showing this page is brought forward; otherwise the
  // page opens in a new one.
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(clientsArr => {
      const strip = u => u.replace(/\.html(?=$|[?#])/, "").replace(/#.*$/, "");
      const wanted = strip(target.href);
      // a message: an open messages tab is told which conversation to show
      // (it keeps what's half-written per conversation)
      const conversationId = target.searchParams.get("c");
      const isMessages = u => new URL(strip(u)).pathname === "/mesajlar";
      if (conversationId && isMessages(target.href)) {
        const tab = clientsArr.find(client => isMessages(client.url) && "focus" in client);
        if (tab) {
          tab.postMessage({ type: "armus:open-conversation", id: conversationId });
          return tab.focus();
        }
      }
      for (const client of clientsArr) {
        if (strip(client.url) === wanted && "focus" in client) return client.focus();
      }
      return self.clients.openWindow(target.href);
    }),
  );
});
