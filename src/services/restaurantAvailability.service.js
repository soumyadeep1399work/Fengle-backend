const db = require("../config/db");
const { presentHours, presentClosure, isClosedByClosure } = require("../utils/serviceHours");

/**
 * A kitchen's own Online / Offline switch (restaurants.is_online). It combines with the admin-set daily hours in
 * utils/serviceHours.js: a kitchen takes orders only when it is online AND inside its hours.
 */

/**
 * Sets the switch. A real change writes a restaurant_availability_history row; setting the state it already has changes nothing.
 * Returns true if it changed.
 */
async function setOnline(restaurantId, online, { changedBy, adminId = null, staffId = null }) {
  return db.transaction(async (trx) => {
    const row = await trx("restaurants").where({ id: restaurantId }).forUpdate().select("is_online").first();
    if (!row || Boolean(row.is_online) === online) return false;
    await trx("restaurants").where({ id: restaurantId }).update({ is_online: online });
    await trx("restaurant_availability_history").insert({
      restaurant_id: restaurantId, is_online: online, changed_by: changedBy, admin_id: adminId, staff_id: staffId, source: changedBy === "admin" ? "admin" : "kitchen",
    });
    return true;
  });
}

class ClosureError extends Error {
  constructor(message, code) { super(message); this.status = 400; this.code = code; }
}

const MAX_CLOSURE_DAYS = 30;

/**
 * Validates a temporary closure { from?, until, reason? } (ISO date-times; no `from` = starting now). `until` must be in the future and after
 * `from`, and the closure can last at most 30 days. Returns { from (Date|null), until (Date), reason (string|null) }.
 */
function validateClosure(body, now = new Date()) {
  const b = body || {};
  const parse = (v, name) => {
    const d = new Date(v);
    if (typeof v !== "string" || Number.isNaN(d.getTime())) throw new ClosureError(`${name} must be an ISO date-time`, "invalid_date");
    return d;
  };
  if (b.until === undefined || b.until === null || b.until === "") throw new ClosureError("until is required: when the kitchen reopens", "invalid_date");
  const until = parse(b.until, "until");
  const from = b.from === undefined || b.from === null || b.from === "" ? null : parse(b.from, "from");
  if (until <= now) throw new ClosureError("until must be in the future", "invalid_date");
  if (from && until <= from) throw new ClosureError("until must be after from", "invalid_date");
  if (until.getTime() - (from || now).getTime() > MAX_CLOSURE_DAYS * 86400 * 1000) throw new ClosureError(`A closure can last at most ${MAX_CLOSURE_DAYS} days`, "closure_too_long");
  let reason = null;
  if (b.reason !== undefined && b.reason !== null) {
    if (typeof b.reason !== "string") throw new ClosureError("reason must be text", "invalid_reason");
    reason = b.reason.trim() === "" ? null : b.reason.trim();
    if (reason && reason.length > 200) throw new ClosureError("reason can be at most 200 characters", "invalid_reason");
  }
  return { from, until, reason };
}

/** Sets (or, with null, cancels) the kitchen's temporary closure and writes the history. Returns true if something changed. */
async function setClosure(restaurantId, closure, { staffId = null } = {}, now = new Date()) {
  return db.transaction(async (trx) => {
    const row = await trx("restaurants").where({ id: restaurantId }).forUpdate().first();
    if (!row) return false;
    const pending = row.closed_until && new Date(row.closed_until) > now;
    if (!closure) {
      if (!pending) return false;
      await trx("restaurants").where({ id: restaurantId }).update({ closed_from: null, closed_until: null, closure_reason: null });
      await trx("restaurant_availability_history").insert({ restaurant_id: restaurantId, is_online: true, changed_by: "restaurant", staff_id: staffId, source: "closure", note: "Temporary closure cancelled" });
      return true;
    }
    await trx("restaurants").where({ id: restaurantId }).update({ closed_from: closure.from, closed_until: closure.until, closure_reason: closure.reason });
    await trx("restaurant_availability_history").insert({
      restaurant_id: restaurantId, is_online: false, changed_by: "restaurant", staff_id: staffId, source: "closure",
      note: (`Temporary closure until ${closure.until.toISOString()}${closure.reason ? ` - ${closure.reason}` : ""}`).slice(0, 200),
    });
    return true;
  });
}

/** The availability fields on GET /restaurants/me: online (the switch), the hours as "HH:MM", is_open_now (hours rule), accepting_orders (both). */
function presentForKitchen(row) {
  const h = presentHours(row);
  return {
    online: h.is_online, opens_at: h.opens_at, closes_at: h.closes_at, is_open_now: h.is_open_now, accepting_orders: h.accepting_orders,
    temporarily_closed: isClosedByClosure(row), closure: presentClosure(row),
  };
}

/**
 * The kitchen's status history for the Business app: [{ id, at, online, source: kitchen|admin|closure, by, note }], newest first.
 * `by` is the person (the owner's name, a staff member's name, or "Fengle" for an admin). Hours are not events and aren't listed.
 */
async function historyForKitchen(restaurantId, { limit = 30, offset = 0 } = {}) {
  const [restaurant, rows] = await Promise.all([
    db("restaurants").where({ id: restaurantId }).select("name", "owner_name").first(),
    db("restaurant_availability_history as h").leftJoin("restaurant_staff as s", "s.id", "h.staff_id").where("h.restaurant_id", restaurantId)
      .orderBy("h.id", "desc").limit(limit).offset(offset)
      .select("h.id", "h.is_online", "h.changed_by", "h.source", "h.note", "h.created_at", "h.staff_id", "s.name as staff_name"),
  ]);
  return rows.map((r) => {
    const source = r.source || (r.changed_by === "admin" ? "admin" : "kitchen");
    return {
      id: r.id, at: new Date(r.created_at).toISOString(), online: Boolean(r.is_online), source,
      by: source === "admin" ? "Fengle" : r.staff_id ? r.staff_name || "Staff" : (restaurant && (restaurant.owner_name || restaurant.name)) || null,
      note: r.note || null,
    };
  });
}

/** When a kitchen went online/offline, newest first (admin view). */
async function historyFor(conn, restaurantId, limit = 30) {
  const rows = await conn("restaurant_availability_history").where({ restaurant_id: restaurantId }).orderBy("id", "desc").limit(limit);
  return rows.map((r) => ({ id: r.id, is_online: Boolean(r.is_online), changed_by: r.changed_by, admin_id: r.admin_id, created_at: r.created_at }));
}

module.exports = { setOnline, setClosure, validateClosure, ClosureError, presentForKitchen, historyFor, historyForKitchen };
