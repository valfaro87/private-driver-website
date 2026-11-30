import { json, ownerSession, sameOrigin } from "../_lib/auth.js";
import { quoteArchiveExists, quoteTrashExists, setQuoteArchived, setQuoteTrashed } from "../_lib/quote-archive.js";

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "Quote history is unavailable." }, 503);
  if (!await ownerSession(request, env)) return json({ error: "Please sign in as the owner." }, 401);

  const view = new URL(request.url).searchParams.get("view") || "current";
  if (!["current", "archived", "trash"].includes(view)) {
    return json({ error: "Choose a valid quote view." }, 400);
  }
  try {
    const hasArchive = await quoteArchiveExists(env.DB);
    const hasTrash = await quoteTrashExists(env.DB);
    if (view === "archived" && !hasArchive || view === "trash" && !hasTrash) return json({ quotes: [] });
    const conditions = [];
    if (hasArchive && view !== "trash") {
      conditions.push(view === "archived" ? "a.quote_reference IS NOT NULL" : "a.quote_reference IS NULL");
    }
    if (hasTrash) {
      conditions.push(view === "trash" ? "t.quote_reference IS NOT NULL" : "t.quote_reference IS NULL");
    }
    const order = view === "trash" ? "t.deleted_at" : view === "archived" ? "a.archived_at" : "q.created_at";

    const result = await env.DB.prepare(`
      SELECT q.reference, q.booking_reference, q.status, q.final_fare_cents,
        q.created_at, b.name, ${hasArchive ? "a.archived_at" : "NULL AS archived_at"},
        ${hasTrash ? "t.deleted_at" : "NULL AS deleted_at"}
      FROM ride_quotes q JOIN bookings b ON b.reference = q.booking_reference
      ${hasArchive ? "LEFT JOIN owner_quote_archives a ON a.quote_reference = q.reference" : ""}
      ${hasTrash ? "LEFT JOIN owner_quote_trash t ON t.quote_reference = q.reference" : ""}
      ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""}
      ORDER BY ${order} DESC, q.reference DESC
      LIMIT 500
    `).all();
    return json({ quotes: result.results || [] });
  } catch {
    return json({ error: "Could not load quote history." }, 503);
  }
}

export async function onRequestPatch({ request, env }) {
  if (!env.DB) return json({ error: "Quote history is unavailable." }, 503);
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
  // Keep support for the archive controls in an already-open dashboard.
  const action = body?.action ?? (typeof body?.archived === "boolean" ? (body.archived ? "archive" : "restore") : null);
  if (typeof body?.reference !== "string" || !/^QT-[A-Z0-9]{8,32}$/.test(body.reference) ||
      !["archive", "delete", "restore"].includes(action)) {
    return json({ error: "Choose a valid quote and action." }, 400);
  }

  try {
    const quote = await env.DB.prepare("SELECT reference FROM ride_quotes WHERE reference = ?")
      .bind(body.reference).first();
    if (!quote) return json({ error: "Quote not found." }, 404);
    if (action === "archive") {
      if (await quoteTrashExists(env.DB) &&
          await env.DB.prepare("SELECT 1 FROM owner_quote_trash WHERE quote_reference = ?").bind(quote.reference).first()) {
        return json({ error: "Restore this quote from Trash before archiving it." }, 409);
      }
      await setQuoteArchived(env.DB, quote.reference, true);
    } else {
      await setQuoteTrashed(env.DB, quote.reference, action === "delete");
    }
    return json({ reference: quote.reference, archived: action === "archive", deleted: action === "delete" });
  } catch {
    return json({ error: "Could not update the quote archive. Please retry." }, 503);
  }
}
