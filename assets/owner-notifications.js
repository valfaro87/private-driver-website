const ownerAlertSummary = document.getElementById('ownerAlertSummary');
const ownerAlertStatus = document.getElementById('ownerAlertStatus');
const enableOwnerAlerts = document.getElementById('enableOwnerAlerts');
const disableOwnerAlerts = document.getElementById('disableOwnerAlerts');
const testOwnerAlerts = document.getElementById('testOwnerAlerts');
let ownerAlertTimer;
let ownerAlertGeneration = 0;
let ownerAlertBusy = false;
let ownerPushRegistration = null;
let ownerPushDevice = null;
let ownerPushReady = false;
const supportsOwnerPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function ownerDeviceId(subscription) {
  if (!subscription) return null;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subscription.endpoint));
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
}

function renderOwnerAlertButtons() {
  enableOwnerAlerts.disabled = !supportsOwnerPush() || ownerPushReady;
  disableOwnerAlerts.disabled = !ownerPushReady;
  testOwnerAlerts.disabled = !ownerPushReady;
}

async function checkOwnerAlerts(generation) {
  if (!ownerActive || ownerAlertBusy || generation !== ownerAlertGeneration) return;
  ownerAlertBusy = true;
  try {
    const result = await api('/api/owner-notifications');
    if (!ownerActive || generation !== ownerAlertGeneration) return;
    ownerAlertSummary.textContent = result.newCount === 1 ? '1 new ride request' :
      result.newCount + ' new ride requests';
    ownerPushReady = Boolean(supportsOwnerPush() && Notification.permission === 'granted' &&
      ownerPushDevice && result.devices.includes(ownerPushDevice));
    if (ownerPushReady) {
      ownerAlertStatus.textContent = 'Notifications are enabled on this device, including when the owner app is closed.';
    }
    renderOwnerAlertButtons();
  } catch (error) {
    if (ownerActive && generation === ownerAlertGeneration) ownerAlertStatus.textContent = error.message;
  } finally {
    ownerAlertBusy = false;
  }
}

async function startOwnerNotifications() {
  const generation = ++ownerAlertGeneration;
  clearInterval(ownerAlertTimer);
  ownerAlertBusy = false;
  ownerPushReady = false;
  ownerPushDevice = null;
  ownerAlertStatus.textContent = supportsOwnerPush()
    ? 'Enable notifications on this device to receive alerts when the owner app is closed.'
    : 'On iPhone or iPad, add this owner page to your Home Screen in Safari, then open the saved app to enable notifications.';
  renderOwnerAlertButtons();
  await checkOwnerAlerts(generation);
  if (!ownerActive || generation !== ownerAlertGeneration) return;
  ownerAlertTimer = setInterval(() => checkOwnerAlerts(generation), 30000);
  if (supportsOwnerPush()) {
    try {
      ownerPushRegistration = await navigator.serviceWorker.register('/owner-sw.js', {
        scope: '/owner', updateViaCache: 'none'
      });
      const subscription = await ownerPushRegistration.pushManager.getSubscription();
      if (!ownerActive || generation !== ownerAlertGeneration) return;
      ownerPushDevice = await ownerDeviceId(subscription);
      await checkOwnerAlerts(generation);
    } catch {
      if (ownerActive && generation === ownerAlertGeneration) {
        ownerAlertStatus.textContent = 'Phone notification setup could not load. Refresh the owner page and try again.';
      }
    }
  }
}

function stopOwnerNotifications() {
  ownerAlertGeneration++;
  clearInterval(ownerAlertTimer);
  ownerAlertTimer = undefined;
  ownerPushDevice = null;
  ownerPushReady = false;
  ownerAlertSummary.textContent = '';
  ownerAlertStatus.textContent = '';
}

enableOwnerAlerts.addEventListener('click', async () => {
  const generation = ownerAlertGeneration;
  enableOwnerAlerts.disabled = true;
  try {
    // Start the permission request directly from the owner's tap.
    const permission = await Notification.requestPermission();
    if (!ownerActive || generation !== ownerAlertGeneration) return;
    if (permission !== 'granted') {
      ownerAlertStatus.textContent = 'Notifications are blocked. Allow notifications for MVBRI in your phone or browser settings, then try again.';
      return;
    }
    const setup = await api('/api/owner-notifications', { method: 'POST', body: JSON.stringify({ action: 'prepare' }) });
    if (!ownerActive || generation !== ownerAlertGeneration) return;
    ownerPushRegistration = await navigator.serviceWorker.register('/owner-sw.js', { scope: '/owner', updateViaCache: 'none' });
    await navigator.serviceWorker.ready;
    const rawKey = setup.publicKey.replace(/-/g, '+').replace(/_/g, '/');
    const applicationServerKey = Uint8Array.from(atob(rawKey), c => c.charCodeAt(0));
    const subscription = await ownerPushRegistration.pushManager.getSubscription() ||
      await ownerPushRegistration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    if (!ownerActive || generation !== ownerAlertGeneration) return;
    const saved = await api('/api/owner-notifications', {
      method: 'POST', body: JSON.stringify({ action: 'subscribe', subscription: subscription.toJSON() })
    });
    if (!ownerActive || generation !== ownerAlertGeneration) return;
    ownerPushDevice = saved.id;
    ownerPushReady = true;
    ownerAlertStatus.textContent = 'Notifications are enabled on this device. Use Test background alert to check them with the owner app closed.';
  } catch (error) {
    if (ownerActive && generation === ownerAlertGeneration) ownerAlertStatus.textContent = error.message || 'Could not enable notifications.';
  } finally {
    renderOwnerAlertButtons();
  }
});

disableOwnerAlerts.addEventListener('click', async () => {
  disableOwnerAlerts.disabled = true;
  try {
    await api('/api/owner-notifications', { method: 'POST', body: JSON.stringify({ action: 'unsubscribe', id: ownerPushDevice }) });
    const subscription = await ownerPushRegistration?.pushManager.getSubscription();
    if (subscription) await subscription.unsubscribe();
    if (!ownerActive) return;
    ownerPushDevice = null;
    ownerPushReady = false;
    ownerAlertStatus.textContent = 'Notifications are disabled on this device.';
  } catch (error) {
    if (ownerActive) ownerAlertStatus.textContent = error.message;
  } finally {
    renderOwnerAlertButtons();
  }
});

testOwnerAlerts.addEventListener('click', async () => {
  testOwnerAlerts.disabled = true;
  try {
    const result = await api('/api/owner-notifications', {
      method: 'POST', body: JSON.stringify({ action: 'test', id: ownerPushDevice, delay: true })
    });
    if (!ownerActive) return;
    ownerAlertStatus.textContent = result.status === 'scheduled'
      ? 'A test is scheduled for 10 seconds from now. Close the owner app to check that it arrives.'
      : result.ok ? 'The test notification was accepted by your device’s notification service.'
      : 'The notification service has not accepted the test. Try again shortly.';
  } catch (error) {
    if (ownerActive) ownerAlertStatus.textContent = error.message;
  } finally {
    renderOwnerAlertButtons();
  }
});

document.getElementById('viewNewRequests').addEventListener('click', async () => {
  bookingView.value = 'current';
  document.getElementById('filter').value = 'new';
  await loadBookings();
  document.getElementById('bookingList').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

navigator.serviceWorker?.addEventListener('message', () => {
  if (ownerActive) checkOwnerAlerts(ownerAlertGeneration);
});
