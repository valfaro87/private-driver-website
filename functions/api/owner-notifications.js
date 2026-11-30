import { json, ownerSession, sameOrigin } from "../_lib/auth.js";
import { excludeStoredBookings } from "../_lib/booking-storage.js";
import { hasCommunicationsKey } from "../_lib/communications-crypto.js";
import { ownerPushExists, prepareOwnerPush, saveOwnerPush, queueOwnerPush, drainOwnerPush, validatePushSubscription, lastOwnerPushTest } from "../_lib/owner-push.js";

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "Notifications are unavailable." }, 503);
  if (!await ownerSession(request, env)) return json({ error: "Please sign in as the owner." }, 401);
  try {
    const filter = await excludeStoredBookings(env.DB);
    const counts = await env.DB.prepare(`
      SELECT COUNT(*) AS new_count FROM bookings b WHERE b.status = 'new' ${filter}
    `).first();
    const devices = await ownerPushExists(env.DB)
      ? (await env.DB.prepare("SELECT id FROM owner_push_subscriptions").all()).results || [] : [];
    const deviceId = new URL(request.url).searchParams.get('device');
    const lastTest = /^[a-f0-9]{64}$/.test(deviceId || '') ? await lastOwnerPushTest(env, deviceId) : null;
    return json({
      newCount: counts.new_count,
      pushAvailable: hasCommunicationsKey(env), devices: devices.map(device => device.id), lastTest
    });
  } catch {
    return json({ error: "Could not check owner notifications." }, 503);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) return json({ error: "Notifications are unavailable." }, 503);
  if (!sameOrigin(request)) return json({ error: "Request rejected." }, 403);
  if (!await ownerSession(request, env)) return json({ error: "Please sign in as the owner." }, 401);
  let body;
  try {
    const raw = await request.text();
    if (raw.length > 8192) return json({ error: "Request too large." }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid notification request." }, 400);
  }
  if (!["prepare", "subscribe", "unsubscribe", "test"].includes(body?.action)) {
    return json({ error: "Choose a valid notification action." }, 400);
  }
  try {
    if (body.action === "prepare") return json({ publicKey: await prepareOwnerPush(env) });
    if (body.action === "subscribe") {
      let subscription;
      try {
        subscription = validatePushSubscription(body.subscription);
      } catch (error) {
        return json({ error: error.message }, 400);
      }
      return json({ id: await saveOwnerPush(env, subscription) });
    }
    if (typeof body.id !== "string" || !/^[a-f0-9]{64}$/.test(body.id)) {
      return json({ error: "Choose a registered notification device." }, 400);
    }
    if (!await ownerPushExists(env.DB)) return json({ error: "Enable notifications on this device first." }, 409);
    const device = await env.DB.prepare("SELECT id FROM owner_push_subscriptions WHERE id = ?").bind(body.id).first();
    if (body.action === "unsubscribe") {
      await env.DB.prepare("DELETE FROM owner_push_subscriptions WHERE id = ?").bind(body.id).run();
      return json({ ok: true });
    }
    if (!device) return json({ error: "Enable notifications on this device first." }, 409);
    const eventKey = "test:" + crypto.randomUUID();
    // Save the test before acknowledging it, so an interrupted background task remains visible.
    await queueOwnerPush(env, eventKey, {
      title: "MVBRI · Test notification", body: "Notifications are connected on this device.",
      tag: eventKey, url: "/owner"
    }, device.id, { delay: body.delay === true });
    const deliverTest = async () => {
      if (body.delay === true) await new Promise(resolve => setTimeout(resolve, 10000));
      await drainOwnerPush(env);
    };
    if (body.delay === true && typeof context.waitUntil === "function") {
      context.waitUntil(deliverTest().catch(() => console.error("Owner test notification needs review.")));
      return json({ ok: true, status: "scheduled" });
    }
    await deliverTest();
    const result = await env.DB.prepare("SELECT status FROM owner_push_deliveries WHERE event_key = ? AND subscription_id = ?")
      .bind(eventKey, device.id).first();
    return json({ ok: result?.status === "accepted", status: result?.status || "pending" });
  } catch {
    return json({ error: "Could not update notifications. Please retry." }, 503);
  }
}
