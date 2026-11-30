import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database, fixture, request } from './helpers/database.mjs';
import { onRequestGet as notifications, onRequestPost as configure } from '../functions/api/owner-notifications.js';
import { onRequestPost as createBooking } from '../functions/api/bookings.js';
import { wakeOwnerPush, drainOwnerPush } from '../functions/_lib/owner-push.js';
import { storeBooking } from '../functions/_lib/booking-storage.js';
import { createECDH, createDecipheriv, hkdfSync } from 'node:crypto';
import { buildPushPayload } from '../functions/_lib/web-push.js';

const bytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const b64 = value => Buffer.from(value).toString('base64url');

async function subscription(suffix) {
  const receiver = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return {
    endpoint: 'https://fcm.googleapis.com/fcm/send/test-device-' + suffix,
    expirationTime: null,
    keys: {
      p256dh: b64(await crypto.subtle.exportKey('raw', receiver.publicKey)),
      auth: b64(crypto.getRandomValues(new Uint8Array(16)))
    }
  };
}

test('owner-only push subscriptions encrypt their credentials and send signed encrypted alerts for a newly saved request', async t => {
  const DB = database();
  await fixture(DB);
  const env = { DB, COMMUNICATIONS_ENCRYPTION_KEY: 'c'.repeat(64), TURNSTILE_SECRET_KEY: 'test-only',
    BOOKING_RATE_LIMITER: { idFromName: value => value, get: () => ({ fetch: async () => Response.json({ allowed: true }) }) } };
  const config = (body, owner = true) => configure({ env, request: request('/api/owner-notifications', body, owner) });
  assert.equal((await notifications({ env, request: request('/api/owner-notifications') })).status, 401);
  assert.equal((await config({ action: 'prepare' }, false)).status, 401);
  const crossOrigin = request('/api/owner-notifications', { action: 'prepare' }, true);
  crossOrigin.headers.set('Origin', 'https://other.invalid');
  assert.equal((await configure({ env, request: crossOrigin })).status, 403);

  const initial = await (await notifications({ env, request: request('/api/owner-notifications', undefined, true) })).json();
  assert.equal(initial.newCount, 1);
  assert.deepEqual(initial.devices, []);
  const setup = await (await config({ action: 'prepare' })).json();
  assert.equal(bytes(setup.publicKey).length, 65);
  assert.equal((await (await config({ action: 'prepare' })).json()).publicKey, setup.publicKey);
  assert.equal(JSON.stringify(setup).includes('private'), false);

  const input = await subscription('one');
  const invalid = { ...input, endpoint: 'https://fcm.googleapis.com.attacker.invalid/send/private' };
  assert.equal((await config({ action: 'subscribe', subscription: invalid })).status, 400);
  const saved = await (await config({ action: 'subscribe', subscription: input })).json();
  assert.match(saved.id, /^[a-f0-9]{64}$/);
  await config({ action: 'subscribe', subscription: input });
  assert.equal((await DB.prepare('SELECT COUNT(*) AS total FROM owner_push_subscriptions').first()).total, 1);
  const stored = await DB.prepare('SELECT subscription_ciphertext FROM owner_push_subscriptions').first();
  assert.equal(stored.subscription_ciphertext.includes(input.endpoint), false);
  assert.equal(stored.subscription_ciphertext.includes(input.keys.auth), false);

  const sends = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      return Response.json({ success: true, hostname: 'www.mvbri.com' });
    }
    sends.push({ url, ...options });
    return new Response('', { status: 201 });
  });
  const booking = {
    name: 'Notification Test', phone: '2025550147', email: 'test@example.invalid',
    pickup: 'Test pickup', destination: 'Test destination', date: '2099-01-01', time: '12:00',
    passengers: '1', trip: 'One-way', turnstileToken: 'test-only', contactPreference: 'none'
  };
  const req = request('/api/bookings', booking);
  req.headers.set('CF-Connecting-IP', '192.0.2.1');
  const response = await createBooking({ env, request: req });
  assert.equal(response.status, 201);
  const { reference } = await response.json();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].url, input.endpoint);
  const headers = new Headers(sends[0].headers);
  assert.equal(headers.get('Content-Encoding'), 'aes128gcm');
  assert.ok(sends[0].body.byteLength > 100);
  assert.equal(Buffer.from(sends[0].body).includes(Buffer.from(booking.name)), false);
  const authorization = headers.get('Authorization');
  assert.match(authorization, /^vapid t=/);
  const token = authorization.match(/t=([^, ]+)/)[1];
  const [header, payload, signature] = token.split('.');
  assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).aud, 'https://fcm.googleapis.com');
  const key = await crypto.subtle.importKey('raw', bytes(setup.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, bytes(signature),
    new TextEncoder().encode(header + '.' + payload)), true);
  assert.equal((await DB.prepare('SELECT status FROM owner_push_deliveries').first()).status, 'accepted');
  await wakeOwnerPush({ env }, reference);
  assert.equal(sends.length, 1);

  const current = await (await notifications({
    env, request: request('/api/owner-notifications', undefined, true)
  })).json();
  assert.equal(current.newCount, 2);
  await storeBooking(DB, reference, 'delete');
  const filtered = await (await notifications({ env, request: request('/api/owner-notifications', undefined, true) })).json();
  assert.equal(filtered.newCount, 1);
  assert.equal((await config({ action: 'unsubscribe', id: saved.id })).status, 200);
  await wakeOwnerPush({ env }, 'RD-ANOTHER001');
  assert.equal(sends.length, 1);
});

test('push failures leave the booking saved, retry safely, and retire expired devices', async t => {
  const DB = database();
  await fixture(DB);
  const env = { DB, COMMUNICATIONS_ENCRYPTION_KEY: 'c'.repeat(64) };
  const config = body => configure({ env, request: request('/api/owner-notifications', body, true) });
  await config({ action: 'prepare' });
  const saved = await (await config({ action: 'subscribe', subscription: await subscription('two') })).json();
  let status = 503;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('', { status }); });
  await wakeOwnerPush({ env }, 'RD-TEST000001');
  assert.equal((await DB.prepare('SELECT status FROM owner_push_deliveries').first()).status, 'pending');
  assert.equal((await DB.prepare('SELECT COUNT(*) AS total FROM bookings').first()).total, 1);
  await drainOwnerPush(env);
  assert.equal(calls, 1);
  await DB.prepare("UPDATE owner_push_deliveries SET updated_at = '2000-01-01T00:00:00.000Z'").run();
  status = 410;
  await drainOwnerPush(env);
  assert.equal(calls, 2);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS total FROM owner_push_subscriptions').first()).total, 0);
  const result = await config({ action: 'test', id: saved.id });
  assert.equal(result.status, 409);
});

test('a delayed iPhone test is saved before the response and reports Apple rejection without exposing credentials', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-30T20:00:00Z') });
  const DB = database();
  await fixture(DB);
  const env = { DB, COMMUNICATIONS_ENCRYPTION_KEY: 'c'.repeat(64) };
  const input = await subscription('apple');
  input.endpoint = 'https://web.push.apple.com/test-device';
  const saved = await (await configure({ env, request: request('/api/owner-notifications', {
    action: 'subscribe', subscription: input
  }, true) })).json();
  let sends = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    sends++;
    return Response.json({ reason: 'BadJwtToken', details: input.endpoint }, { status: 403 });
  });
  const background = [];
  const response = await configure({ env, waitUntil: task => background.push(task),
    request: request('/api/owner-notifications', { action: 'test', id: saved.id, delay: true }, true) });
  assert.equal((await response.json()).status, 'scheduled');
  assert.equal((await DB.prepare('SELECT status FROM owner_push_deliveries').first()).status, 'scheduled');
  await drainOwnerPush(env);
  assert.equal(sends, 0);
  t.mock.timers.tick(10000);
  await Promise.all(background);
  assert.equal(sends, 1);
  const latest = await (await notifications({ env,
    request: request('/api/owner-notifications?device=' + saved.id, undefined, true) })).json();
  assert.equal(latest.lastTest.status, 'failed');
  assert.equal(latest.lastTest.serviceStatus, 403);
  assert.equal(latest.lastTest.errorCode, 'BadJwtToken');
  const serialized = JSON.stringify(latest);
  assert.equal(serialized.includes(input.endpoint), false);
  assert.equal(serialized.includes(input.keys.auth), false);
  assert.equal((await notifications({ env,
    request: request('/api/owner-notifications?device=' + saved.id) })).status, 401);
});

test('the encrypted payload decrypts with independent RFC 8291 receiver primitives', async () => {
  const receiver = createECDH('prime256v1');
  const receiverPublic = receiver.generateKeys();
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const message = { title: 'MVBRI · Test notification', body: 'Notifications are connected on this device.' };
  const { body } = await buildPushPayload({ data: JSON.stringify(message) }, {
    endpoint: 'https://web.push.apple.com/test-device', keys: { p256dh: b64(receiverPublic), auth: b64(auth) }
  }, { subject: 'mailto:mvbriofficial@gmail.com',
    publicKey: b64(await crypto.subtle.exportKey('raw', keys.publicKey)),
    privateKey: (await crypto.subtle.exportKey('jwk', keys.privateKey)).d });
  const payload = Buffer.from(body);
  const salt = payload.subarray(0, 16);
  const senderPublic = payload.subarray(21, 21 + payload[20]);
  const secret = receiver.computeSecret(senderPublic);
  const ikm = hkdfSync('sha256', secret, auth,
    Buffer.concat([Buffer.from('WebPush: info\0'), receiverPublic, senderPublic]), 32);
  const key = hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const encrypted = payload.subarray(21 + payload[20]);
  const decipher = createDecipheriv('aes-128-gcm', Buffer.from(key), Buffer.from(nonce));
  decipher.setAuthTag(encrypted.subarray(-16));
  const padded = Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]);
  let end = padded.length - 1;
  while (padded[end] === 0) end--;
  assert.equal(padded[end], 2);
  assert.deepEqual(JSON.parse(padded.subarray(0, end).toString()), message);
});

test('the Workers-compatible sender rejects redirects without forwarding subscription credentials', async t => {
  const DB = database();
  await fixture(DB);
  const env = { DB, COMMUNICATIONS_ENCRYPTION_KEY: 'c'.repeat(64) };
  const input = await subscription('redirect');
  const saved = await (await configure({ env, request: request('/api/owner-notifications', {
    action: 'subscribe', subscription: input
  }, true) })).json();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    // Emulate the deployed Cloudflare compatibility date, which rejects `error` before connecting.
    if (options.redirect === 'error') throw new TypeError('Invalid redirect value');
    calls.push({ url, redirect: options.redirect });
    return new Response('', { status: 307, headers: { Location: 'https://attacker.invalid/collect' } });
  });
  const response = await configure({ env, request: request('/api/owner-notifications', {
    action: 'test', id: saved.id
  }, true) });
  assert.equal((await response.json()).ok, false);
  assert.deepEqual(calls, [{ url: input.endpoint, redirect: 'manual' }]);
  const latest = await (await notifications({ env,
    request: request('/api/owner-notifications?device=' + saved.id, undefined, true) })).json();
  assert.equal(latest.lastTest.status, 'failed');
  assert.equal(latest.lastTest.serviceStatus, 307);
  assert.equal(latest.lastTest.errorCode, 'redirect_rejected');
});
