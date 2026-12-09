const db = require("../config/db");
const { permissionsFor } = require("../utils/staffRoles");

/**
 * The Business app's notification history: a 30-day log of the pushes sent to a kitchen (push.sendToOwner writes one row per push; the
 * new-order REMINDERS are not logged again). A row carries the permission that may see it (utils/staffRoles.js): the owner sees all of
 * a kitchen's rows, a staff member those whose permission their role has. The read state is per person (restaurant_notification_reads:
 * staff_id 0 = the owner).
 */

const RETENTION_DAYS = 30;
let lastPurge = 0;

/** Logs one push for a kitchen. Never throws: a log write must not stop the push. */
async function record(restaurantId, { type, title, body, data, permission = "orders" }) {
  try {
    await db("restaurant_notifications").insert({
      restaurant_id: restaurantId, type: type ? String(type).slice(0, 40) : null, title: String(title).slice(0, 200), body: String(body).slice(0, 500),
      data: data ? JSON.stringify(data) : null, permission,
    });
    if (Date.now() - lastPurge > 3600 * 1000) {
      lastPurge = Date.now();
      await db("restaurant_notifications").where("created_at", "<", new Date(Date.now() - RETENTION_DAYS * 86400 * 1000)).delete();
    }
  } catch (err) {
    console.error("[notifications] could not log a kitchen push:", err.message);
  }
}

const personOf = (auth) => (auth.staff_id ? Number(auth.staff_id) : 0);
const visibleTo = (auth) => (qb) => qb.whereIn("n.permission", auth.staff_id ? permissionsFor(auth.role) : [...new Set([...permissionsFor("owner")])]);

function parseData(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "object") return v;
  try { return JSON.parse(v); } catch { return null; }
}

function windowStart() {
  return new Date(Date.now() - RETENTION_DAYS * 86400 * 1000);
}

/** GET list: newest first. `before` = a notification id (page back from it). */
async function list(auth, { limit = 30, before = null }) {
  const person = personOf(auth);
  const base = () => db("restaurant_notifications as n").where("n.restaurant_id", auth.id).where("n.created_at", ">=", windowStart()).modify(visibleTo(auth));
  const q = base()
    .leftJoin("restaurant_notification_reads as r", function () { this.on("r.notification_id", "n.id").andOn("r.staff_id", db.raw("?", [person])); })
    .orderBy("n.id", "desc").limit(limit + 1)
    .select("n.id", "n.type", "n.title", "n.body", "n.data", "n.created_at", "r.read_at");
  if (before) q.where("n.id", "<", before);
  const rows = await q;
  const page = rows.slice(0, limit);
  const { n: unread } = await base()
    .leftJoin("restaurant_notification_reads as r", function () { this.on("r.notification_id", "n.id").andOn("r.staff_id", db.raw("?", [person])); })
    .whereNull("r.read_at").count({ n: "*" }).first();
  return {
    notifications: page.map((r) => ({ id: r.id, type: r.type, title: r.title, body: r.body, data: parseData(r.data), created_at: new Date(r.created_at).toISOString(), read_at: r.read_at ? new Date(r.read_at).toISOString() : null })),
    unread_count: Number(unread),
    next_before: rows.length > limit ? page[page.length - 1].id : null,
  };
}

/** Marks these ids (or, with ids null, everything the person can see) as read for this person. Returns how many were newly marked. */
async function markRead(auth, ids) {
  const person = personOf(auth);
  const q = db("restaurant_notifications as n").where("n.restaurant_id", auth.id).where("n.created_at", ">=", windowStart()).modify(visibleTo(auth))
    .whereNotExists(db("restaurant_notification_reads as r").whereRaw("r.notification_id = n.id").where("r.staff_id", person)).select("n.id");
  if (ids) q.whereIn("n.id", ids);
  const rows = await q;
  if (rows.length) await db("restaurant_notification_reads").insert(rows.map((r) => ({ notification_id: r.id, staff_id: person })));
  return rows.length;
}

module.exports = { record, list, markRead, RETENTION_DAYS };
