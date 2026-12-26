self.addEventListener("push", (event) => {
  let payload = { title: "PARTH VISION Alert", body: "Price target triggered." };
  try {
    if (event.data) payload = event.data.json();
  } catch {}
  event.waitUntil(
    self.registration.showNotification(payload.title || "PARTH VISION", {
      body: payload.body || "",
      icon: "./logo.png",
      badge: "./logo.png",
      silent: true
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow("./"));
});
