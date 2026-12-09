const db = require("../config/db");
const { ROLES, ROLE_LABELS, permissionsFor } = require("../utils/staffRoles");

/**
 * Staff accounts for a kitchen (Business app, 2026-12-09). The owner adds people with a name, a phone and a role; they sign in with their
 * own phone through the normal restaurant OTP login. A staff token is the KITCHEN's token (id = restaurant id) plus staff_id, so the
 * kitchen's data is the same data; the role decides which routes answer (utils/staffRoles.js, middleware/auth.middleware.js).
 * A phone belongs to exactly one person: it can't be a kitchen's owner phone and a staff phone, or two staff.
 * Staff never sign the in-app agreement or take the selfie: the kitchen did, once, through its owner.
 */

const MAX_STAFF = Number(process.env.MAX_STAFF_PER_RESTAURANT) || 10;

class StaffError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

const NAME_MAX = 80;
const PHONE = /^\d{10}$/;

function cleanName(raw) {
  if (typeof raw !== "string") return null;
  const name = raw.normalize("NFC").trim().replace(/\s+/g, " ");
  return name.length >= 2 && name.length <= NAME_MAX ? name : null;
}

/** A staff row as the owner sees it. */
function present(row) {
  return {
    id: row.id, name: row.name, phone: row.phone, role: row.role, role_label: ROLE_LABELS[row.role], is_owner: false,
    active: Boolean(row.is_active), permissions: permissionsFor(row.role),
    last_login_at: row.last_login_at ? new Date(row.last_login_at).toISOString() : null, created_at: new Date(row.created_at).toISOString(),
  };
}

function presentOwner(restaurant) {
  return {
    id: null, name: restaurant.owner_name || restaurant.name, phone: restaurant.phone, role: "owner", role_label: ROLE_LABELS.owner, is_owner: true,
    active: true, permissions: permissionsFor("owner"), last_login_at: null, created_at: new Date(restaurant.created_at).toISOString(),
  };
}

/** Is this phone already some kitchen's owner phone or a staff phone? (`exceptStaffId` lets an edit keep its own number.) */
async function phoneInUse(phone, conn = db, exceptStaffId = null) {
  if (await conn("restaurants").where({ phone }).first("id")) return true;
  const q = conn("restaurant_staff").where({ phone });
  if (exceptStaffId) q.whereNot({ id: exceptStaffId });
  return Boolean(await q.first("id"));
}

async function list(restaurantId) {
  const restaurant = await db("restaurants").where({ id: restaurantId }).first();
  const rows = await db("restaurant_staff").where({ restaurant_id: restaurantId }).orderBy("id");
  return { staff: [presentOwner(restaurant), ...rows.map(present)], limit: MAX_STAFF, count: rows.length };
}

async function create(restaurantId, body) {
  const b = body || {};
  const name = cleanName(b.name);
  if (!name) throw new StaffError(400, `name is required (2-${NAME_MAX} characters)`, "invalid_name");
  const phone = typeof b.phone === "string" ? b.phone.trim() : typeof b.phone === "number" ? String(b.phone) : "";
  if (!PHONE.test(phone)) throw new StaffError(400, "A valid 10-digit phone number is required", "invalid_phone");
  if (!ROLES.includes(b.role)) throw new StaffError(400, `role must be one of ${ROLES.join(", ")}`, "invalid_role");
  const active = b.active === undefined ? true : b.active;
  if (typeof active !== "boolean") throw new StaffError(400, "active must be true or false", "invalid_active");

  return db.transaction(async (trx) => {
    const { c } = await trx("restaurant_staff").where({ restaurant_id: restaurantId }).count({ c: "*" }).first();
    if (Number(c) >= MAX_STAFF) throw new StaffError(409, `A kitchen can have at most ${MAX_STAFF} staff`, "staff_limit");
    if (await phoneInUse(phone, trx)) throw new StaffError(409, "That phone number is already used by another account", "phone_taken");
    const [id] = await trx("restaurant_staff").insert({ restaurant_id: restaurantId, name, phone, role: b.role, is_active: active });
    return present(await trx("restaurant_staff").where({ id }).first());
  });
}

async function find(restaurantId, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) throw new StaffError(404, "Staff member not found", "not_found");
  const row = await db("restaurant_staff").where({ id: n, restaurant_id: restaurantId }).first();
  if (!row) throw new StaffError(404, "Staff member not found", "not_found");
  return row;
}

/** Their phones stop receiving this kitchen's pushes the moment they are switched off or removed. */
async function dropDevices(restaurantId, staffId) {
  await db("device_tokens").where({ owner_type: "restaurant", owner_id: restaurantId, staff_id: staffId }).delete();
}

async function update(restaurantId, id, body) {
  const row = await find(restaurantId, id);
  const b = body || {};
  const patch = {};
  if (b.name !== undefined) {
    const name = cleanName(b.name);
    if (!name) throw new StaffError(400, `name must be 2-${NAME_MAX} characters`, "invalid_name");
    patch.name = name;
  }
  if (b.role !== undefined) {
    if (!ROLES.includes(b.role)) throw new StaffError(400, `role must be one of ${ROLES.join(", ")}`, "invalid_role");
    patch.role = b.role;
  }
  if (b.active !== undefined) {
    if (typeof b.active !== "boolean") throw new StaffError(400, "active must be true or false", "invalid_active");
    patch.is_active = b.active;
  }
  if (b.phone !== undefined && String(b.phone) !== row.phone) throw new StaffError(400, "A phone number can't be changed: remove this person and add them again", "phone_locked");
  if (Object.keys(patch).length === 0) throw new StaffError(400, "Nothing to change", "nothing_to_change");
  await db("restaurant_staff").where({ id: row.id }).update(patch);
  if (patch.is_active === false) await dropDevices(restaurantId, row.id);
  return present(await db("restaurant_staff").where({ id: row.id }).first());
}

/** Removes the person for good (their phone is free again). What they did stays in order_kitchen_actions under the name snapshot. */
async function remove(restaurantId, id) {
  const row = await find(restaurantId, id);
  await dropDevices(restaurantId, row.id);
  await db("restaurant_staff").where({ id: row.id }).delete();
}

/**
 * For the OTP login: the active staff member behind a phone, with their kitchen. null when the phone isn't staff, the person is switched off
 * or the kitchen is suspended (the caller says why with the same wording as an owner).
 */
async function findForLogin(phone) {
  const staff = await db("restaurant_staff").where({ phone }).first();
  if (!staff) return null;
  const restaurant = await db("restaurants").where({ id: staff.restaurant_id }).first();
  return restaurant ? { staff, restaurant } : null;
}

/** Who is acting: { staff_id (null = the owner), staff_name }. `auth` is req.auth after requireAuth. */
function actorOf(auth) {
  return { staff_id: auth && auth.staff_id ? Number(auth.staff_id) : null, staff_name: auth && auth.staff_id ? auth.staff_name || null : null };
}

/** Records who at the kitchen did something to an order (admin audit). Never throws: an audit write must not undo the action. */
async function logAction(auth, orderId, action, conn = db) {
  try {
    if (!auth || auth.type !== "restaurant") return;
    const actor = actorOf(auth);
    await conn("order_kitchen_actions").insert({ order_id: Number(orderId), restaurant_id: Number(auth.id), staff_id: actor.staff_id, staff_name: actor.staff_name, action });
  } catch (err) {
    console.error("[staff] could not record the kitchen action:", err.message);
  }
}

/** The admin's view of who did what on an order, oldest first. A null person is the owner. */
async function actionsForOrder(orderId) {
  const rows = await db("order_kitchen_actions").where({ order_id: orderId }).orderBy("id");
  return rows.map((r) => ({ action: r.action, at: new Date(r.created_at).toISOString(), staff_id: r.staff_id, by: r.staff_id ? r.staff_name || "Staff" : "Owner" }));
}

/** The admin's read-only list for a kitchen (every admin role). */
async function adminList(restaurantId) {
  const rows = await db("restaurant_staff").where({ restaurant_id: restaurantId }).orderBy("id");
  return rows.map(present);
}

module.exports = { MAX_STAFF, StaffError, list, create, update, remove, findForLogin, phoneInUse, actorOf, logAction, actionsForOrder, adminList, present };
