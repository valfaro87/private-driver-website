import { json, ownerSession, sameOrigin } from "../_lib/auth.js";
import { storeBooking } from "../_lib/booking-storage.js";

export async function onRequestPatch({ request, env }) {
  if (!env.DB) return json({ error: "Booking storage is unavailable." }, 503);
  if (!sameOrigin(request)) return json({ error: "Request rejected." }, 403);
  if (!await ownerSession(request, env)) return json({ error: "Please sign in as the owner." }, 401);

  let body;
  try {
    const raw = await request.text();
    if (raw.length > 2048) return json({ error: "Request too large." }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid request." }, 400);
  }
  if (typeof body?.reference !== "string" || !/^RD-[A-Z0-9]{8,32}$/.test(body.reference) ||
      !["archive", "delete", "restore"].includes(body.action)) {
    return json({ error: "Choose a valid request and action." }, 400);
  }

  try {
    const booking = await env.DB.prepare("SELECT reference FROM bookings WHERE reference = ?")
      .bind(body.reference).first();
    if (!booking) return json({ error: "Booking not found." }, 404);
    await storeBooking(env.DB, booking.reference, body.action);
    return json({ ok: true, reference: booking.reference, action: body.action });
  } catch {
    return json({ error: "Could not move the request. Please retry." }, 503);
  }
}
