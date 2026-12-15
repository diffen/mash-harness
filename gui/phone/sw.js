self.addEventListener("push", (event) => {
  let message = event.data?.text();
  // Older versions of iOS need the worker to display declarative payloads.
  // A push already in transit from an older Mac build can still be plain text.
  if (message?.startsWith("{")) {
    try {
      message = JSON.parse(message).notification?.title;
    } catch {
      message = null;
    }
  }
  const options = { tag: "mash", icon: "/icon.png" };
  if (message === "Alerts are working!") {
    options.tag = "mash-test";
    options.body = "You'll get an alert when mash needs your input or finishes work.";
  } else if (!["Mash needs input", "Mash finished"].includes(message)) {
    message = "Check mash";
  }
  event.waitUntil(self.registration.showNotification(message, options));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      if (!list.length) return self.clients.openWindow("/");
      list[0].postMessage("refresh");
      return list[0].focus();
    }),
  );
});
