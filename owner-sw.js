self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

// Dashboard pages and customer records always load from the server.
self.addEventListener("push", event => {
  let message = {};
  try { message = event.data?.json() || {}; } catch {}
  const url = message.url === "/owner?requests=new" ? message.url : "/owner";
  event.waitUntil((async () => {
    await self.registration.showNotification(message.title || "MVBRI", {
      body: message.body || "Open your owner dashboard for an update.",
      icon: "/assets/apple-touch-icon.png",
      tag: message.tag || "mvbri-owner-update",
      data: { url }
    });
    const windows = await self.clients.matchAll({ type: "window" });
    for (const client of windows) client.postMessage({ type: "mvbri-owner-update" });
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/owner", self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const owner = windows.find(client => new URL(client.url).origin === self.location.origin &&
      new URL(client.url).pathname.startsWith("/owner"));
    if (owner) {
      await owner.navigate(url);
      return owner.focus();
    }
    return self.clients.openWindow(url);
  })());
});
