import { buildPushPayload } from "./web-push.js";
import { sha256Hex } from "./auth.js";
import { decryptMessage, encryptMessage, hasCommunicationsKey } from "./communications-crypto.js";

const now = () => new Date().toISOString();
const base64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function preparePushResults(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS owner_push_results (
    delivery_id TEXT PRIMARY KEY NOT NULL,
    service_status INTEGER,
    error_code TEXT,
    updated_at TEXT NOT NULL
  )`).run();
}

export async function lastOwnerPushTest(env, deviceId) {
  if (!await ownerPushExists(env.DB)) return null;
  const resultsExist = await env.DB.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'owner_push_results'"
  ).first();
  return env.DB.prepare(`
    SELECT d.status, d.attempts, d.updated_at AS updatedAt,
      ${resultsExist ? 'r.service_status' : 'NULL'} AS serviceStatus,
      ${resultsExist ? 'r.error_code' : 'NULL'} AS errorCode
    FROM owner_push_deliveries d
    ${resultsExist ? 'LEFT JOIN owner_push_results r ON r.delivery_id = d.id' : ''}
    WHERE d.subscription_id = ? AND d.event_key LIKE 'test:%'
    ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1
  `).bind(deviceId).first();
}

export async function ownerPushExists(db) {
  return Boolean(await db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'owner_push_subscriptions'"
  ).first());
}

export function validatePushSubscription(value) {
  if (!value || typeof value.endpoint !== "string" || value.endpoint.length > 4096) {
    throw new Error("This device did not provide a valid notification subscription.");
  }
  const url = new URL(value.endpoint);
  const trusted = url.hostname === "fcm.googleapis.com" ||
    url.hostname === "web.push.apple.com" ||
    url.hostname.endsWith(".push.services.mozilla.com") ||
    url.hostname.endsWith(".notify.windows.com");
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash || !trusted) {
    throw new Error("This device uses an unsupported notification service.");
  }
  const decode = key => Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const { p256dh, auth } = value.keys || {};
  if (typeof p256dh !== "string" || typeof auth !== "string" ||
      !/^[A-Za-z0-9_-]{87}=?$/.test(p256dh) || !/^[A-Za-z0-9_-]{22}={0,2}$/.test(auth) ||
      decode(p256dh).length !== 65 || decode(p256dh)[0] !== 4 || decode(auth).length !== 16) {
    throw new Error("This device did not provide valid notification keys.");
  }
  return { endpoint: url.href, expirationTime: null, keys: { p256dh, auth } };
}

export async function prepareOwnerPush(env) {
  if (!hasCommunicationsKey(env)) throw new Error("Notification encryption needs to be configured.");
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS owner_push_keys (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      public_key TEXT NOT NULL,
      private_key_ciphertext TEXT NOT NULL
    )
  `).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS owner_push_subscriptions (
      id TEXT PRIMARY KEY NOT NULL,
      subscription_ciphertext TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS owner_push_deliveries (
      id TEXT PRIMARY KEY NOT NULL,
      event_key TEXT NOT NULL,
      subscription_id TEXT NOT NULL REFERENCES owner_push_subscriptions(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (event_key, subscription_id)
    )
  `).run();
  let saved = await env.DB.prepare("SELECT public_key FROM owner_push_keys WHERE id = 1").first();
  if (!saved) {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = base64url(await crypto.subtle.exportKey("raw", keys.publicKey));
    const privateKey = (await crypto.subtle.exportKey("jwk", keys.privateKey)).d;
    await env.DB.prepare("INSERT OR IGNORE INTO owner_push_keys VALUES (1, ?, ?)")
      .bind(publicKey, await encryptMessage(env, { privateKey })).run();
    saved = await env.DB.prepare("SELECT public_key FROM owner_push_keys WHERE id = 1").first();
  }
  return saved.public_key;
}

export async function saveOwnerPush(env, input) {
  const subscription = validatePushSubscription(input);
  await prepareOwnerPush(env);
  const id = await sha256Hex(subscription.endpoint);
  const time = now();
  await env.DB.prepare(`
    INSERT INTO owner_push_subscriptions (id, subscription_ciphertext, created_at, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      subscription_ciphertext = excluded.subscription_ciphertext, updated_at = excluded.updated_at
  `).bind(id, await encryptMessage(env, subscription), time, time).run();
  return id;
}

export async function queueOwnerPush(env, eventKey, payload, deviceId = null, { delay = false } = {}) {
  if (!hasCommunicationsKey(env) || !await ownerPushExists(env.DB)) return;
  const time = now();
  const devices = deviceId
    ? [await env.DB.prepare("SELECT id FROM owner_push_subscriptions WHERE id = ?").bind(deviceId).first()].filter(Boolean)
    : (await env.DB.prepare("SELECT id FROM owner_push_subscriptions").all()).results || [];
  for (const device of devices) {
    await env.DB.prepare(`
      INSERT OR IGNORE INTO owner_push_deliveries
        (id, event_key, subscription_id, payload, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(crypto.randomUUID(), eventKey, device.id, JSON.stringify(payload), delay ? 'scheduled' : 'pending', time, time).run();
  }
}

export async function drainOwnerPush(env) {
  if (!hasCommunicationsKey(env) || !await ownerPushExists(env.DB)) return;
  await preparePushResults(env.DB);
  const keys = await env.DB.prepare("SELECT * FROM owner_push_keys WHERE id = 1").first();
  if (!keys) return;
  const { privateKey } = await decryptMessage(env, keys.private_key_ciphertext);
  const time = now();
  const stale = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  await env.DB.prepare(`
    UPDATE owner_push_deliveries SET status = 'expired', updated_at = ?
    WHERE status IN ('scheduled', 'pending', 'sending') AND created_at < ?
  `).bind(time, new Date(Date.now() - 86400000).toISOString()).run();
  await env.DB.prepare(`
    UPDATE owner_push_deliveries SET status = 'pending'
    WHERE status = 'scheduled' AND created_at <= ?
  `).bind(new Date(Date.now() - 10000).toISOString()).run();
  await env.DB.prepare(`
    UPDATE owner_push_deliveries SET status = 'pending'
    WHERE status = 'sending' AND updated_at < ? AND attempts < 3
  `).bind(stale).run();
  const pending = (await env.DB.prepare(`
    SELECT d.*, s.subscription_ciphertext FROM owner_push_deliveries d
    JOIN owner_push_subscriptions s ON s.id = d.subscription_id
    WHERE d.status = 'pending' AND d.attempts < 3 AND (d.attempts = 0 OR d.updated_at < ?)
    ORDER BY d.created_at LIMIT 20
  `).bind(new Date(Date.now() - 30 * 1000).toISOString()).all()).results || [];
  await Promise.all(pending.map(async job => {
    const claim = await env.DB.prepare(`
      UPDATE owner_push_deliveries SET status = 'sending', attempts = attempts + 1, updated_at = ?
      WHERE id = ? AND status = 'pending'
    `).bind(time, job.id).run();
    if (!claim.meta?.changes) return;
    let status = "failed";
    let serviceStatus = null;
    let errorCode = null;
    let stage = "encryption";
    try {
      const subscription = validatePushSubscription(await decryptMessage(env, job.subscription_ciphertext));
      const request = await buildPushPayload({
        data: job.payload,
        options: { ttl: 86400, urgency: "high" }
      }, subscription, { subject: "mailto:mvbriofficial@gmail.com", publicKey: keys.public_key, privateKey });
      stage = "connection";
      const response = await fetch(subscription.endpoint, {
        // The deployed Workers compatibility date supports manual redirect handling.
        // Never forward the signed request to a redirect destination.
        ...request, redirect: "manual", signal: AbortSignal.timeout(10000)
      });
      serviceStatus = response.status;
      if (!response.ok) {
        // Keep only a provider's short error identifier, never its raw response or credentials.
        let reason;
        try { reason = (await response.json()).reason; } catch {}
        errorCode = response.status >= 300 && response.status < 400 ? 'redirect_rejected' :
          typeof reason === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(reason)
          ? reason : 'HTTP_' + response.status;
      }
      if (response.status === 404 || response.status === 410) {
        await env.DB.prepare("DELETE FROM owner_push_subscriptions WHERE id = ?").bind(job.subscription_id).run();
      }
      status = response.ok ? "accepted" : (response.status === 429 || response.status >= 500) && job.attempts < 2 ? "pending" : "failed";
    } catch (error) {
      errorCode = error.name === 'TimeoutError' || error.name === 'AbortError' ? 'send_timeout' : stage + '_error';
      status = job.attempts < 2 ? "pending" : "failed";
    }
    await env.DB.prepare(`
      INSERT INTO owner_push_results (delivery_id, service_status, error_code, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(delivery_id) DO UPDATE SET service_status = excluded.service_status,
        error_code = excluded.error_code, updated_at = excluded.updated_at
    `).bind(job.id, serviceStatus, errorCode, now()).run();
    await env.DB.prepare("UPDATE owner_push_deliveries SET status = ?, updated_at = ? WHERE id = ?")
      .bind(status, now(), job.id).run();
  }));
}

export function wakeOwnerPush(context, reference) {
  if (!context.env.DB || !hasCommunicationsKey(context.env)) return;
  const task = (async () => {
    await queueOwnerPush(context.env, "request:" + reference, {
      title: "MVBRI · New ride request",
      body: "A new ride request is waiting in your owner dashboard.",
      tag: "mvbri-request-" + reference,
      url: "/owner?requests=new"
    });
    await drainOwnerPush(context.env);
  })().catch(() => console.error("Owner notification delivery needs review."));
  if (typeof context.waitUntil === "function") context.waitUntil(task);
  else return task;
}
