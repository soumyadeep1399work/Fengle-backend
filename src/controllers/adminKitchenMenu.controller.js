const db = require("../config/db");
const { presentPricing } = require("../utils/pricing");
const { portionLabel } = require("../utils/portion");

/**
 * A kitchen's menu on the admin kitchen page (client request 2026-11-16): switch dishes on/off for THAT kitchen and set the price Fengle
 * pays THAT kitchen for a dish (restaurant_items.vendor_cost; null = the dish default items.vendor_cost). The same dish can cost Fengle
 * Rs 60 at one kitchen and Rs 70 at another. Admin only; the kitchen's own app never sees any vendor cost.
 */

const COLUMNS = [
  "items.id as item_id", "items.name", "items.category_id", "categories.name as category_name", "items.is_veg", "items.image_url",
  "items.quantity_value", "items.quantity_unit", "items.price", "items.offer_price", "items.offer_ends_at", "items.awaiting_price", "items.is_active",
  "items.vendor_cost as default_vendor_cost", "restaurant_items.is_listed", "restaurant_items.is_available", "restaurant_items.vendor_cost as vendor_cost_override",
];

const num = (v) => (v == null ? null : Number(v));

/** The same item set GET /restaurants/me/menu serves: live dishes of the kitchen's categories (switched-off ones included), plus its own dishes still awaiting a price. */
function menuQuery(restaurantId) {
  return db("items")
    .join("restaurant_categories", "restaurant_categories.category_id", "items.category_id")
    .join("categories", "categories.id", "items.category_id")
    .leftJoin("restaurant_items", function () {
      this.on("restaurant_items.item_id", "=", "items.id").andOn("restaurant_items.restaurant_id", "=", db.raw("?", [restaurantId]));
    })
    .where("restaurant_categories.restaurant_id", restaurantId)
    .andWhere((qb) => qb.where("items.is_active", true).orWhere((q) => q.where("items.awaiting_price", true).andWhere("items.created_by_restaurant_id", restaurantId)))
    .select(COLUMNS);
}

function present(r) {
  const pricing = presentPricing(r);
  const override = num(r.vendor_cost_override);
  const dflt = num(r.default_vendor_cost);
  return {
    item_id: r.item_id,
    name: r.name,
    category_id: r.category_id,
    category_name: r.category_name,
    is_veg: Boolean(r.is_veg),
    image_url: r.image_url,
    quantity_value: num(r.quantity_value),
    quantity_unit: r.quantity_unit || null,
    portion_label: portionLabel(r.quantity_value, r.quantity_unit),
    price: pricing.price,
    offer_price: pricing.offer_price,
    effective_price: pricing.effective_price,
    awaiting_price: Boolean(r.awaiting_price),
    is_active: Boolean(r.is_active),
    is_listed: Boolean(r.is_listed), // the admin's layer: may this kitchen sell the dish at all? (no restaurant_items row = not listed)
    is_available: Boolean(r.is_available), // the kitchen's layer: its on/off switch (no row = off; only meaningful on a listed dish)
    default_vendor_cost: dflt,
    vendor_cost_override: override,
    vendor_cost: override != null ? override : dflt, // what Fengle pays this kitchen for the dish
  };
}

async function kitchenOr404(req, res) {
  const kitchen = await db("restaurants").where({ id: req.params.id }).first("id");
  if (!kitchen) res.status(404).json({ error: "Restaurant not found" });
  return kitchen;
}

/** GET /admin/restaurants/:id/menu  (every admin role) -> { items: [...] } ordered by category name, then dish id. */
async function getMenu(req, res) {
  if (!(await kitchenOr404(req, res))) return;
  const rows = await menuQuery(req.params.id).orderBy([{ column: "categories.name" }, { column: "items.id" }]);
  res.json({ items: rows.map(present) });
}

/**
 * PATCH /admin/restaurants/:id/menu/:itemId  { is_listed?: boolean, is_available?: boolean, vendor_cost?: number | null }   super_admin + ops
 * Two layers: the admin LISTS the dishes a kitchen may sell (is_listed), the kitchen switches its listed dishes on/off (is_available; the
 * admin's is_available is only a backup and only works on a LISTED dish: 400 item_not_listed). Listing a dish the kitchen has no row for creates
 * it listed and switched OFF; unlisting keeps the row (its on/off choice and price), so relisting restores them. vendor_cost null (or "") clears
 * the kitchen's own price. 400 when the dish is not in the kitchen's categories (or nothing is sent / a value is invalid). Returns { item }.
 */
async function updateMenuItem(req, res) {
  const restaurantId = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  const body = req.body || {};
  if (!(await kitchenOr404(req, res))) return;
  if (!Number.isInteger(itemId)) return res.status(404).json({ error: "Item not found" });
  const item = await db("items").where({ id: itemId }).first("id", "category_id");
  if (!item) return res.status(404).json({ error: "Item not found" });

  if (body.is_listed === undefined && body.is_available === undefined && body.vendor_cost === undefined) {
    return res.status(400).json({ error: "Send is_listed, is_available and/or vendor_cost" });
  }
  const changes = {};
  if (body.is_listed !== undefined) {
    if (typeof body.is_listed !== "boolean") return res.status(400).json({ error: "is_listed must be true or false" });
    changes.is_listed = body.is_listed;
  }
  if (body.is_available !== undefined) {
    if (typeof body.is_available !== "boolean") return res.status(400).json({ error: "is_available must be true or false" });
    changes.is_available = body.is_available;
  }
  if (body.vendor_cost !== undefined) {
    const raw = body.vendor_cost;
    if (raw === null || raw === "") changes.vendor_cost = null;
    else {
      const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 100000) return res.status(400).json({ error: "vendor_cost must be a number from 0 to 100000 (or null to clear it)" });
      changes.vendor_cost = Number(n.toFixed(2));
    }
  }

  const carries = await db("restaurant_categories").where({ restaurant_id: restaurantId, category_id: item.category_id }).first("id");
  if (!carries) return res.status(400).json({ error: "This dish is not in one of the kitchen's categories", code: "item_not_in_kitchen_categories" });

  const existing = await db("restaurant_items").where({ restaurant_id: restaurantId, item_id: itemId }).first("id", "is_listed");
  // The admin's on/off is a backup that only works on a dish that is (or is being) listed.
  const willBeListed = changes.is_listed !== undefined ? changes.is_listed : Boolean(existing && existing.is_listed);
  if (changes.is_available !== undefined && !willBeListed) {
    return res.status(400).json({ error: "List the dish for this kitchen first: an unlisted dish has no on/off switch", code: "item_not_listed" });
  }
  const stamp = { updated_by_admin_id: req.auth.id };
  if (existing) await db("restaurant_items").where({ id: existing.id }).update({ ...changes, ...stamp });
  // A new row starts unlisted and OFF unless this request says otherwise: a price-only change must not list or switch on a dish (no row = off), and listing a dish leaves the on/off to the kitchen.
  else await db("restaurant_items").insert({ restaurant_id: restaurantId, item_id: itemId, is_listed: false, is_available: false, ...changes, ...stamp });

  const row = await menuQuery(restaurantId).andWhere("items.id", itemId).first();
  // The dish exists in the kitchen's categories but is inactive and not the kitchen's own awaiting-price dish: still answer with it.
  if (!row) {
    const full = await db("items").join("categories", "categories.id", "items.category_id")
      .leftJoin("restaurant_items", function () { this.on("restaurant_items.item_id", "=", "items.id").andOn("restaurant_items.restaurant_id", "=", db.raw("?", [restaurantId])); })
      .where("items.id", itemId).first(COLUMNS);
    return res.json({ item: present(full) });
  }
  res.json({ item: present(row) });
}

/**
 * Per kitchen, for GET /admin/restaurants rows: how many live dishes the admin has LISTED for it (menu_listed_count) and how many of those the
 * kitchen has switched off (menu_off_count). Unlisted dishes are neither. Map<restaurantId, { listed, off }>.
 */
async function menuCounts(restaurantIds) {
  if (!restaurantIds.length) return new Map();
  const rows = await db("restaurant_categories as rc")
    .join("items as i", "i.category_id", "rc.category_id")
    .join("restaurant_items as ri", function () { this.on("ri.item_id", "=", "i.id").andOn("ri.restaurant_id", "=", "rc.restaurant_id"); })
    .whereIn("rc.restaurant_id", restaurantIds)
    .andWhere("i.is_active", true)
    .andWhere("ri.is_listed", true)
    .groupBy("rc.restaurant_id")
    .select("rc.restaurant_id")
    .count({ listed: "*" })
    .sum({ off: db.raw("CASE WHEN ri.is_available = 0 THEN 1 ELSE 0 END") });
  return new Map(rows.map((r) => [Number(r.restaurant_id), { listed: Number(r.listed), off: Number(r.off || 0) }]));
}

module.exports = { getMenu, updateMenuItem, menuCounts };
