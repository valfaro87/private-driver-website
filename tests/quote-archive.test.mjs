import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database, fixture, request, squareEnv, testToken } from './helpers/database.mjs';
import { onRequestGet as listQuotes, onRequestPatch as updateArchive } from '../functions/api/owner-quotes.js';
import { onRequestGet as getBookings } from '../functions/api/bookings.js';
import { onRequestGet as getBalances } from '../functions/api/owner-balances.js';
import { onRequestGet as getCustomerQuote } from '../functions/api/quotes/customer.js';
import { onRequestPatch as storeBooking } from '../functions/api/owner-bookings.js';
import { onRequestGet as quoteBookings } from '../functions/api/quotes.js';
import { onRequestGet as customerMessages } from '../functions/api/owner-messages.js';

test('owner quote archives move quotes between views while preserving the ride and payment records', async () => {
  const DB = database();
  await fixture(DB);
  const env = squareEnv(DB);
  const reference = 'QT-TEST000001';
  const ownerQuotes = (view, owner = true) =>
    listQuotes({ env, request: request('/api/owner-quotes?view=' + view, undefined, owner) });
  const setArchive = (archived, owner = true, origin = 'https://test.invalid') => {
    const original = request('/api/owner-quotes', { reference, archived }, owner);
    original.headers.set('Origin', origin);
    return updateArchive({ env, request: new Request(original, { method: 'PATCH' }) });
  };
  const bookings = async () =>
    (await getBookings({ env, request: request('/api/bookings', undefined, true) })).json();
  const balances = async () =>
    (await getBalances({ env, request: request('/api/owner-balances', undefined, true) })).json();
  const customer = async () =>
    (await getCustomerQuote({ env, request: request('/api/quotes/customer?token=' + testToken) })).json();

  assert.equal((await ownerQuotes('current', false)).status, 401);
  assert.equal((await setArchive(true, false)).status, 401);
  assert.equal((await setArchive(true, true, 'https://unrelated.invalid')).status, 403);
  assert.deepEqual(await (await ownerQuotes('archived')).json(), { quotes: [] });

  await DB.prepare(`
    INSERT INTO square_payments (quote_reference, booking_reference, payment_type, amount_cents,
      status, square_environment, square_payment_id, created_at, updated_at)
    VALUES (?, 'RD-TEST000001', 'deposit', 5001, 'paid', 'sandbox', 'deposit-paid', 'now', 'now')
  `).bind(reference).run();
  const originalQuote = (await customer()).quote;
  const normal = await (await ownerQuotes('current')).json();
  assert.equal(normal.quotes[0].reference, reference);
  assert.equal(normal.quotes[0].final_fare_cents, 10001);
  assert.equal('customer_token_hash' in normal.quotes[0], false);
  assert.equal((await balances()).balances[0].reference, reference);

  assert.equal((await setArchive(true)).status, 200);
  const archived = await (await ownerQuotes('archived')).json();
  assert.equal(archived.quotes[0].reference, reference);
  assert.equal(archived.quotes[0].status, 'accepted');
  assert.ok(archived.quotes[0].archived_at);
  assert.equal((await setArchive(true)).status, 200);
  assert.deepEqual(await (await ownerQuotes('archived')).json(), archived);
  assert.deepEqual(await (await ownerQuotes('current')).json(), { quotes: [] });
  assert.deepEqual(await balances(), { balances: [] });
  const activeBooking = (await bookings()).bookings[0];
  assert.equal(activeBooking.reference, 'RD-TEST000001');
  assert.equal(activeBooking.accepted_quote_reference, null);
  assert.deepEqual((await customer()).quote, originalQuote);
  assert.equal((await DB.prepare('SELECT status FROM square_payments').first()).status, 'paid');

  assert.equal((await setArchive(false)).status, 200);
  assert.equal((await setArchive(false)).status, 200);
  assert.deepEqual(await (await ownerQuotes('archived')).json(), { quotes: [] });
  assert.deepEqual(await (await ownerQuotes('current')).json(), normal);
  assert.equal((await balances()).balances[0].reference, reference);
  assert.equal((await bookings()).bookings[0].accepted_quote_reference, reference);
});

test('deleted requests can be restored with their original quotes and verified payments', async t => {
  const DB = database();
  await fixture(DB);
  const env = squareEnv(DB);
  await DB.prepare(`
    INSERT INTO square_payments (quote_reference, booking_reference, payment_type, amount_cents,
      status, square_environment, square_payment_id, created_at, updated_at)
    VALUES ('QT-TEST000001', 'RD-TEST000001', 'deposit', 5001, 'paid', 'sandbox', 'saved-deposit', 'now', 'now')
  `).run();
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Storage actions must not contact a provider'); });
  const originalBooking = await DB.prepare('SELECT * FROM bookings').first();
  const originalQuote = await DB.prepare('SELECT * FROM ride_quotes').first();
  const originalPayment = await DB.prepare('SELECT * FROM square_payments').first();
  const view = async (folder, status = '') =>
    (await getBookings({ env, request: request('/api/bookings?view=' + folder + '&status=' + status, undefined, true) })).json();
  const change = async (action, owner = true, origin = 'https://test.invalid', reference = 'RD-TEST000001') => {
    const req = request('/api/owner-bookings', { reference, action }, owner);
    req.headers.set('Origin', origin);
    return storeBooking({ env, request: new Request(req, { method: 'PATCH' }) });
  };
  const balances = async () =>
    (await getBalances({ env, request: request('/api/owner-balances', undefined, true) })).json();

  assert.deepEqual(await view('archived'), { bookings: [] });
  assert.deepEqual(await view('trash'), { bookings: [] });
  assert.equal((await change('delete', false)).status, 401);
  assert.equal((await change('delete', true, 'https://other.invalid')).status, 403);
  assert.equal((await change('purge')).status, 400);
  assert.equal((await change('delete', true, 'https://test.invalid', 'RD-MISSING001')).status, 404);

  assert.equal((await change('archive')).status, 200);
  assert.equal((await view('current')).bookings.length, 0);
  assert.equal((await view('archived', 'new')).bookings[0].reference, originalBooking.reference);
  assert.deepEqual(await view('archived', 'completed'), { bookings: [] });
  assert.equal((await change('delete')).status, 200);
  assert.equal((await change('delete')).status, 200);
  assert.deepEqual(await view('archived'), { bookings: [] });
  assert.equal((await view('trash')).bookings[0].storage_folder, 'trash');
  assert.deepEqual(await balances(), { balances: [] });
  const selectable = await quoteBookings({ env, request: request('/api/quotes', undefined, true) });
  assert.deepEqual((await selectable.json()).bookings, []);
  const messages = await customerMessages({ env, request: request('/api/owner-messages', undefined, true) });
  assert.deepEqual((await messages.json()).customers, []);

  assert.equal((await change('restore')).status, 200);
  assert.equal((await change('restore')).status, 200);
  assert.deepEqual(await view('trash'), { bookings: [] });
  assert.equal((await view('current')).bookings[0].reference, originalBooking.reference);
  assert.equal((await balances()).balances[0].reference, originalQuote.reference);
  assert.deepEqual(await DB.prepare('SELECT * FROM bookings').first(), originalBooking);
  assert.deepEqual(await DB.prepare('SELECT * FROM ride_quotes').first(), originalQuote);
  assert.deepEqual(await DB.prepare('SELECT * FROM square_payments').first(), originalPayment);
  assert.equal((await DB.prepare('SELECT COUNT(*) AS total FROM notification_events').first()).total, 0);
});

test('deleted quotes leave current and archived views and restore to Current with legacy archive controls supported', async t => {
  const DB = database();
  await fixture(DB);
  const env = squareEnv(DB);
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Storage actions must not contact a provider'); });
  const list = async view =>
    (await listQuotes({ env, request: request('/api/owner-quotes?view=' + view, undefined, true) })).json();
  const change = body =>
    updateArchive({ env, request: new Request(request('/api/owner-quotes', body, true), { method: 'PATCH' }) });
  const reference = 'QT-TEST000001';
  const original = await DB.prepare('SELECT * FROM ride_quotes').first();

  assert.deepEqual(await list('trash'), { quotes: [] });
  assert.equal((await change({ reference, archived: true })).status, 200);
  assert.equal((await list('archived')).quotes.length, 1);
  assert.equal((await change({ reference, action: 'delete' })).status, 200);
  const deleted = await list('trash');
  assert.equal(deleted.quotes[0].reference, reference);
  assert.ok(deleted.quotes[0].deleted_at);
  assert.deepEqual(await list('current'), { quotes: [] });
  assert.deepEqual(await list('archived'), { quotes: [] });
  assert.equal((await change({ reference, action: 'delete' })).status, 200);
  assert.deepEqual(await list('trash'), deleted);
  assert.equal((await change({ reference, action: 'archive' })).status, 409);
  assert.equal((await change(null)).status, 400);
  assert.equal((await change({ reference, action: 'purge' })).status, 400);
  assert.equal((await change({ reference, action: 'restore' })).status, 200);
  assert.deepEqual(await list('trash'), { quotes: [] });
  assert.deepEqual(await list('archived'), { quotes: [] });
  assert.equal((await list('current')).quotes[0].reference, reference);
  assert.deepEqual(await DB.prepare('SELECT * FROM ride_quotes').first(), original);
});
