/* global self, URL */
const message = {
  en: {
    update: 'You have a support update in Jambo Finance.',
    test: 'This is a test notification from Jambo Finance.',
  },
  sw: {
    update: 'Una taarifa mpya ya msaada kwenye Jambo Finance.',
    test: 'Hii ni arifa ya majaribio kutoka Jambo Finance.',
  },
};

self.addEventListener('push', event => {
  let payload;
  try { payload = event.data?.json(); } catch { return; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || Object.keys(payload).some(key => !['id', 'locale', 'test'].includes(key))
    || typeof payload.id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(payload.id)
    || (payload.locale !== 'en' && payload.locale !== 'sw')
    || (payload.test !== undefined && typeof payload.test !== 'boolean')) return;

  event.waitUntil(self.registration.showNotification('Jambo Finance', {
    body: message[payload.locale][payload.test ? 'test' : 'update'],
    icon: '/icons/jambo-finance-apple-touch-icon.png',
    tag: `jambo-finance-staff-${payload.id}`,
    data: { locale: payload.locale },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const locale = event.notification.data?.locale;
  if (locale !== 'en' && locale !== 'sw') return;
  const target = new URL(`/${locale}/staff/work`, self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
    const open = clients.find(client => client.url === target);
    return open ? open.focus() : self.clients.openWindow(target);
  }));
});
