export async function bookingStorageExists(db) {
  return Boolean(await db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'owner_booking_storage'"
  ).first());
}

export async function excludeStoredBookings(db) {
  return await bookingStorageExists(db)
    ? "AND NOT EXISTS (SELECT 1 FROM owner_booking_storage s WHERE s.booking_reference = b.reference)"
    : "";
}

export async function storeBooking(db, reference, action) {
  if (action === "restore") {
    if (await bookingStorageExists(db)) {
      await db.prepare("DELETE FROM owner_booking_storage WHERE booking_reference = ?").bind(reference).run();
    }
    return;
  }

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS owner_booking_storage (
      booking_reference TEXT PRIMARY KEY NOT NULL REFERENCES bookings(reference) ON DELETE CASCADE,
      folder TEXT NOT NULL CHECK (folder IN ('archived', 'trash')),
      stored_at TEXT NOT NULL
    )
  `).run();
  await db.prepare(`
    INSERT INTO owner_booking_storage (booking_reference, folder, stored_at)
    SELECT reference, ?, ? FROM bookings WHERE reference = ?
    ON CONFLICT(booking_reference) DO UPDATE SET
      folder = excluded.folder, stored_at = excluded.stored_at
    WHERE owner_booking_storage.folder <> excluded.folder
  `).bind(action === "delete" ? "trash" : "archived", new Date().toISOString(), reference).run();
}
