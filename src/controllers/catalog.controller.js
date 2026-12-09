const db = require("../config/db");
const { haversineDistanceKm } = require("../utils/geo");
const { normalizeCategoryName } = require("../utils/categoryName");
const categoryService = require("../services/category.service");
const { parsePortionInput, presentPortion } = require("../utils/portion");
const { presentPricing, presentAdminPricing, offerIsActive } = require("../utils/pricing");
const { openStatus, isOnline, isWithinHours } = require("../utils/serviceHours");

// What customers see for an item: portion label + price/offer/effective_price.
const presentCatalogItem = (row) => presentPricing(presentPortion(row));
const { applyDocumentsGate } = require("../services/partnerDocuments.service");

const CATALOG_RANGE_KM = 7; // matches the cascade ceiling in routing.service.js — never show an item that couldn't actually route
const GLOBAL_MIN_ORDER_VALUE = 50; // keep in sync with order.controller.js's MIN_ORDER_VALUE

const ITEM_COLUMNS = ["items.id", "items.name", "items.description", "items.price", "items.image_url", "items.is_veg", "items.category_id", "items.quantity_value", "items.quantity_unit", "items.offer_price", "items.offer_ends_at"];

/**
 * Restaurants within catalog-visibility range of a location, optionally
 * narrowed to ones serving a specific category. Shared by every
 * location-filtered catalog read (category items, category detail, search,
 * popular, deals, the category list) so they all agree on what "nearby" means.
 *
 * A kitchen the owner has switched OFFLINE (restaurants.is_online) is not "nearby" at all: its menu is hidden from customers everywhere, and a
 * category that only offline kitchens carry disappears. A kitchen that is only outside its service HOURS stays visible (its category shows
 * `closed` with `opens_at`): the client chose that for scheduled closing, but an owner who takes the kitchen offline wants it gone.
 */
async function getInRangeRestaurants(lat, lng, categoryId, { includeOffline = false } = {}) {
  let query = db("restaurants")
    .where("restaurants.status", "active")
    .andWhere("restaurants.verification_status", "approved")
    .modify((qb) => { if (!includeOffline) qb.andWhere("restaurants.is_online", true); })
    .modify((qb) => applyDocumentsGate(qb, "restaurants.documents_valid_until"));
  if (categoryId) {
    query = query
      .join("restaurant_categories", "restaurants.id", "restaurant_categories.restaurant_id")
      .andWhere("restaurant_categories.category_id", categoryId);
  }
  const restaurants = await query.select("restaurants.id", "restaurants.lat", "restaurants.lng", "restaurants.opens_at", "restaurants.closes_at", "restaurants.is_online", "restaurants.closed_from", "restaurants.closed_until");
  return restaurants.filter((r) => haversineDistanceKm(Number(lat), Number(lng), Number(r.lat), Number(r.lng)) <= CATALOG_RANGE_KM);
}

/**
 * EVERY dish an active, approved kitchen carries for ONE category (offline kitchens, disabled dishes and kitchens beyond the 7 km routing
 * ceiling included), each with `available` and `unavailable_reason` (null | 'kitchen_offline' | 'kitchen_closed' | 'item_disabled' |
 * 'out_of_area') so the customer app can fade the row instead of the dish vanishing. Live reads, nothing cached.
 * The same dish (category + lower(trim(name))) is listed ONCE, with the best status across its kitchens: orderable > unavailable in range >
 * out_of_area, and the returned id is the item row routing would use (nearest kitchen that can take it, then lowest id).
 *
 * A kitchen can take a dish only if it is online AND inside its service hours AND has the dish switched on (the rule the order path uses).
 * A dish is available when at least one in-range kitchen can. Otherwise, per carrying kitchen the reason is offline > closed > item_disabled, and
 * for the dish: all kitchens offline -> 'kitchen_offline'; else none of them has it disabled (offline/closed mix) -> 'kitchen_closed'; else 'item_disabled'.
 * Returns plain item rows (ITEM_COLUMNS) plus those two fields. The customer never learns which kitchen: the reason names no one.
 */
async function getCategoryItemsWithAvailability(lat, lng, categoryId, now = new Date()) {
  // EVERY active, approved kitchen anywhere that carries this category (offline included), each with its distance from the customer.
  const query = db("restaurants")
    .join("restaurant_categories", "restaurants.id", "restaurant_categories.restaurant_id")
    .where("restaurant_categories.category_id", categoryId)
    .andWhere("restaurants.status", "active")
    .andWhere("restaurants.verification_status", "approved")
    .modify((qb) => applyDocumentsGate(qb, "restaurants.documents_valid_until"));
  const all = await query.select("restaurants.id", "restaurants.lat", "restaurants.lng", "restaurants.opens_at", "restaurants.closes_at", "restaurants.is_online", "restaurants.closed_from", "restaurants.closed_until");
  if (all.length === 0) return [];
  const byId = new Map(all.map((k) => [k.id, { ...k, distanceKm: haversineDistanceKm(Number(lat), Number(lng), Number(k.lat), Number(k.lng)) }]));
  const rows = await db("items")
    .join("restaurant_items", "items.id", "restaurant_items.item_id")
    .whereIn("restaurant_items.restaurant_id", [...byId.keys()])
    .andWhere("restaurant_items.is_listed", true) // a dish the admin has not listed for a kitchen does not exist for it
    .andWhere("items.category_id", categoryId)
    .andWhere("items.is_active", true)
    .select([...ITEM_COLUMNS, "restaurant_items.restaurant_id as kitchen_id", "restaurant_items.is_available as kitchen_item_on"]);

  // Group "the same dish" (category + lower(trim(name))) so it is listed once, however many item rows / kitchens carry it. One entry per
  // (item row, kitchen) pair; each pair has a status: null = orderable, else its reason ('out_of_area' beyond the 7 km routing ceiling).
  const groups = new Map();
  for (const { kitchen_id, kitchen_item_on, ...row } of rows) {
    const kitchen = byId.get(kitchen_id);
    const inRange = kitchen.distanceKm <= CATALOG_RANGE_KM;
    const reason = !inRange ? "out_of_area" : !isOnline(kitchen) ? "kitchen_offline" : !isWithinHours(kitchen, now) ? "kitchen_closed" : !kitchen_item_on ? "item_disabled" : null;
    const key = String(row.name).trim().toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ row, reason, inRange, distanceKm: kitchen.distanceKm });
  }

  // The item id the app puts in the cart must be the one routing would use: the nearest kitchen that can take it, then the lowest id.
  const nearest = (pairs) => pairs.reduce((best, p) => (!best || p.distanceKm < best.distanceKm || (p.distanceKm === best.distanceKm && p.row.id < best.row.id) ? p : best), null);
  return [...groups.values()].map((pairs) => {
    const orderable = pairs.filter((p) => p.reason === null);
    if (orderable.length > 0) return { ...nearest(orderable).row, available: true, unavailable_reason: null };
    const near = pairs.filter((p) => p.inRange);
    if (near.length > 0) {
      const reasons = near.map((p) => p.reason);
      const unavailable_reason = reasons.every((r) => r === "kitchen_offline") ? "kitchen_offline" : reasons.every((r) => r !== "item_disabled") ? "kitchen_closed" : "item_disabled";
      return { ...nearest(near).row, available: false, unavailable_reason };
    }
    return { ...nearest(pairs).row, available: false, unavailable_reason: "out_of_area" };
  });
}

// Orderable first, then unavailable near the customer, then not served in their area.
const availabilityRank = (i) => (i.available ? 0 : i.unavailable_reason === "out_of_area" ? 2 : 1);

async function getInRangeRestaurantIds(lat, lng, categoryId) {
  return (await getInRangeRestaurants(lat, lng, categoryId)).map((r) => r.id);
}

/**
 * Closed-hours state per category near a location. A category is NEVER hidden for being closed (client's choice: "show it as
 * closed"): `closed` is true only when it has in-range kitchens and none of them is open right now, and `opens_at` ("HH:MM", IST)
 * is the earliest next opening among them.
 */
async function getCategoryOpenStatus(lat, lng) {
  const inRange = await getInRangeRestaurants(lat, lng);
  if (inRange.length === 0) return new Map();
  const byId = new Map(inRange.map((r) => [r.id, r]));
  const rows = await db("restaurant_categories").whereIn("restaurant_id", [...byId.keys()]).select("category_id", "restaurant_id");
  const kitchensByCategory = new Map();
  for (const { category_id, restaurant_id } of rows) {
    if (!kitchensByCategory.has(category_id)) kitchensByCategory.set(category_id, []);
    kitchensByCategory.get(category_id).push(byId.get(restaurant_id));
  }
  return new Map([...kitchensByCategory].map(([categoryId, kitchens]) => [categoryId, openStatus(kitchens)]));
}

/**
 * Batch-computes { avgRating, ratingCount } per item from delivered orders'
 * restaurant_rating — there's no per-item rating submission anywhere in the
 * API, so an item's rating reflects how customers rated the kitchen(s) that
 * actually cooked it (consistent with "customer never sees restaurant
 * identity, only category/item" — the rating still has to live somewhere).
 * Returns a Map<item_id, {avgRating, ratingCount}>; items with no rated
 * deliveries yet are simply absent from the map (caller defaults them).
 */
async function getRatingsByItemId(itemIds) {
  if (!itemIds.length) return new Map();
  const rows = await db("order_items")
    .join("orders", "orders.id", "order_items.order_id")
    .whereIn("order_items.item_id", itemIds)
    .andWhere("orders.status", "delivered")
    .whereNotNull("orders.restaurant_rating")
    .groupBy("order_items.item_id")
    .select("order_items.item_id")
    .avg({ avgRating: "orders.restaurant_rating" })
    .count({ ratingCount: "orders.restaurant_rating" });

  const map = new Map();
  for (const row of rows) {
    map.set(row.item_id, { avgRating: Number(Number(row.avgRating).toFixed(1)), ratingCount: Number(row.ratingCount) });
  }
  return map;
}

async function attachRatings(items) {
  const ratings = await getRatingsByItemId(items.map((i) => i.id));
  return items.map((item) => ({
    ...item,
    avgRating: ratings.has(item.id) ? ratings.get(item.id).avgRating : null,
    ratingCount: ratings.has(item.id) ? ratings.get(item.id).ratingCount : 0,
  }));
}

// ---- Categories (Admin only to create — categories are platform-level, not per-restaurant) ----

/**
 * Public shape of a category. Always returns usable values, because
 * kitchen-created categories have no description/photo/prep time of their own:
 * prep time falls back to a global default, minOrder to the global minimum,
 * and the photo to the first dish photo in the category (else null — the
 * client shows a placeholder). blurb stays null when there is none.
 */
function serializeCategory(c, { imageFallback, clubPartnerIds, openState } = {}) {
  const hasOwnPrep = c.prep_time_min_minutes != null && c.prep_time_max_minutes != null;
  return {
    id: c.id,
    name: c.name,
    blurb: c.description,
    image_url: c.image_url || (imageFallback && imageFallback.get(c.id)) || null,
    prepTimeMinMinutes: hasOwnPrep ? c.prep_time_min_minutes : categoryService.DEFAULT_PREP_MIN_MINUTES,
    prepTimeMaxMinutes: hasOwnPrep ? c.prep_time_max_minutes : categoryService.DEFAULT_PREP_MAX_MINUTES,
    minOrder: c.min_order_override != null ? Number(c.min_order_override) : GLOBAL_MIN_ORDER_VALUE,
    ...(clubPartnerIds ? { clubPartnerIds } : {}),
    closed: openState ? openState.closed : false, // every in-range kitchen for it is outside its service hours right now
    opens_at: openState ? openState.opens_at : null, // "HH:MM" (IST): earliest next opening; null unless closed
  };
}

/**
 * Ids of categories with at least one available, active item at an active
 * kitchen within range of a location — the same visibility rule
 * getCategoryDetail uses, computed for all categories in one query.
 */
async function getCategoryIdsWithStock(lat, lng) {
  const inRangeRestaurantIds = await getInRangeRestaurantIds(lat, lng);
  if (inRangeRestaurantIds.length === 0) return new Set();
  const rows = await db("restaurant_categories as rc")
    .join("items as i", "i.category_id", "rc.category_id")
    .join("restaurant_items as ri", function () {
      this.on("ri.item_id", "=", "i.id").andOn("ri.restaurant_id", "=", "rc.restaurant_id");
    })
    .whereIn("rc.restaurant_id", inRangeRestaurantIds)
    .andWhere("ri.is_available", true)
    .andWhere("ri.is_listed", true)
    .andWhere("i.is_active", true)
    .distinct("rc.category_id");
  return new Set(rows.map((r) => r.category_id));
}

/**
 * GET /categories[?lat=&lng=]
 * Without coordinates: every active category (unchanged behaviour).
 * With both: only categories that actually have something to order nearby —
 * a brand-new kitchen-created category with nothing in stock would otherwise
 * show as an empty tile. Passing only one of lat/lng is a 400.
 *
 * clubPartnerIds = other categories sharing at least one active restaurant
 * platform-wide — a discovery hint only; the real location-aware club
 * decision is POST /cart/quote. When filtering by location the hint is
 * filtered to the categories actually returned.
 */
async function listCategories(req, res) {
  const { lat, lng } = req.query;
  const located = lat !== undefined || lng !== undefined;
  const isCoord = (v) => typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v));
  if (located && !(isCoord(lat) && isCoord(lng))) {
    return res.status(400).json({ error: "lat and lng must both be valid numbers" });
  }

  let categories = await db("categories").where({ is_active: true }).orderBy("name");
  let openStates = new Map();
  if (located) {
    const visible = await getCategoryIdsWithStock(lat, lng);
    categories = categories.filter((c) => visible.has(c.id));
    openStates = await getCategoryOpenStatus(lat, lng);
  }
  const shownIds = new Set(categories.map((c) => c.id));

  const pairs = await db("restaurant_categories as rc1")
    .join("restaurant_categories as rc2", "rc1.restaurant_id", "rc2.restaurant_id")
    .whereRaw("rc1.category_id != rc2.category_id")
    .distinct("rc1.category_id as category_id", "rc2.category_id as partner_id");

  const partnersByCategory = new Map();
  for (const { category_id, partner_id } of pairs) {
    if (located && !shownIds.has(partner_id)) continue;
    if (!partnersByCategory.has(category_id)) partnersByCategory.set(category_id, []);
    partnersByCategory.get(category_id).push(partner_id);
  }

  const imageFallback = await categoryService.firstItemImageByCategory(categories.filter((c) => !c.image_url).map((c) => c.id));
  res.json({
    categories: categories.map((c) => serializeCategory(c, { imageFallback, clubPartnerIds: partnersByCategory.get(c.id) || [], openState: openStates.get(c.id) })),
  });
}

async function createCategory(req, res) {
  const { name, description, image_url, prep_time_min_minutes, prep_time_max_minutes, min_order_override } = req.body;
  if (!name || typeof name !== "string") return res.status(400).json({ error: "name is required" });

  // Same "it will only show one, not two" rule kitchens are held to: an exact
  // duplicate ("Momos" when "Momo" exists) is refused for admins too. Admins
  // aren't given the fuzzy warning or the kitchens' strict character rules
  // (seeded names like "Thali / Combos" need them).
  const key = normalizeCategoryName(name);
  if (!key) return res.status(400).json({ error: "name is too generic — say which cuisine or kind of dish it is" });
  const existing = (await categoryService.listAllWithKeys()).find((cat) => cat.norm === key);
  if (existing) {
    return res.status(409).json({
      code: "category_exists",
      error: `"${existing.name}" already exists`,
      category: { id: existing.id, name: existing.name },
    });
  }

  const [id] = await db("categories").insert({
    name: name.trim(), name_normalized: key, description, image_url,
    prep_time_min_minutes: prep_time_min_minutes || null,
    prep_time_max_minutes: prep_time_max_minutes || null,
    min_order_override: min_order_override != null ? min_order_override : null,
  });
  const category = await db("categories").where({ id }).first();
  res.status(201).json({ category });
}

/**
 * GET /categories/:id?lat=&lng=
 * Full category detail for the Category screen: category header info plus
 * items split into "Popular" (top-rated/most-ordered) and "More" sections,
 * matching the flatboard's POPULAR/MORE grouping.
 */
async function getCategoryDetail(req, res) {
  const { id } = req.params;
  const { lat, lng } = req.query;
  if (!lat || !lng) return res.status(400).json({ error: "lat and lng query params are required" });

  const category = await db("categories").where({ id, is_active: true }).first();
  if (!category) return res.status(404).json({ error: "Category not found" });

  // Every dish an in-range kitchen carries, with `available` / `unavailable_reason` (a dish nobody can take right now is listed, flagged, not hidden).
  const items = await getCategoryItemsWithAvailability(lat, lng, id);

  const itemsWithRatings = (await attachRatings(items)).map((i) => ({ ...presentCatalogItem(i), available: i.available, unavailable_reason: i.unavailable_reason }));
  const byPopularity = (a, b) => (b.ratingCount - a.ratingCount) || (b.avgRating || 0) - (a.avgRating || 0);
  const availableItems = itemsWithRatings.filter((i) => i.available).sort(byPopularity);
  const unavailableItems = itemsWithRatings.filter((i) => !i.available).sort((a, b) => availabilityRank(a) - availabilityRank(b) || byPopularity(a, b));
  const popular = availableItems.slice(0, 3); // only dishes that can be ordered are "Popular"
  const popularIds = new Set(popular.map((i) => i.id));
  const more = [...availableItems.filter((i) => !popularIds.has(i.id)), ...unavailableItems]; // orderable, then unavailable nearby, then out_of_area

  res.json({
    category: serializeCategory(category, {
      imageFallback: await categoryService.firstItemImageByCategory(category.image_url ? [] : [category.id]),
      openState: (await getCategoryOpenStatus(lat, lng)).get(category.id),
    }),
    sections: [
      { title: "Popular", items: popular },
      { title: "More", items: more },
    ],
  });
}

/**
 * GET /categories/:categoryId/items?lat=&lng=
 * Older flat-list shape, kept alongside GET /categories/:id for anything
 * that just wants items without the sectioned/detail wrapper.
 */
async function listItemsForCategory(req, res) {
  const { categoryId } = req.params;
  const { lat, lng } = req.query;

  if (!lat || !lng) {
    return res.status(400).json({ error: "lat and lng query params are required" });
  }

  // closed / opens_at describe the ONLINE kitchens only, exactly as before; the items also include the offline kitchens' dishes, flagged.
  const { closed, opens_at } = openStatus(await getInRangeRestaurants(lat, lng, categoryId));
  const items = await getCategoryItemsWithAvailability(lat, lng, categoryId);
  const presented = (await attachRatings(items)).map((i) => ({ ...presentCatalogItem(i), available: i.available, unavailable_reason: i.unavailable_reason }));
  res.json({ items: [...presented].sort((a, b) => availabilityRank(a) - availabilityRank(b)), closed, opens_at }); // orderable, then unavailable nearby, then out_of_area (stable)
}

/**
 * GET /items/search?q=&veg=&lat=&lng=
 * Same location-visibility rule as category browsing, just across every
 * category at once and filtered by a name/description match.
 */
async function searchItems(req, res) {
  const { q, veg, lat, lng } = req.query;
  if (!lat || !lng) return res.status(400).json({ error: "lat and lng query params are required" });
  if (!q || !q.trim()) return res.status(400).json({ error: "q is required" });

  const inRangeRestaurantIds = await getInRangeRestaurantIds(lat, lng);
  if (inRangeRestaurantIds.length === 0) return res.json({ items: [] });

  let query = db("items")
    .join("restaurant_items", "items.id", "restaurant_items.item_id")
    .whereIn("restaurant_items.restaurant_id", inRangeRestaurantIds)
    .andWhere("restaurant_items.is_available", true)
    .andWhere("restaurant_items.is_listed", true)
    .andWhere("items.is_active", true)
    .andWhere((qb) => qb.where("items.name", "like", `%${q}%`).orWhere("items.description", "like", `%${q}%`));

  if (veg === "true" || veg === "1") {
    query = query.andWhere("items.is_veg", true);
  }

  const items = await query.groupBy(...ITEM_COLUMNS).select(ITEM_COLUMNS);
  res.json({ items: (await attachRatings(items)).map(presentCatalogItem) });
}

/**
 * GET /items/popular?lat=&lng=&limit=6
 * Cross-category "Popular picks" for Home: same location filter as every
 * other catalog read, ranked by rating count then average. Items with no
 * ratings yet tie on that, so ties are broken by each item's position within
 * its own category (every category's first item before any category's
 * second) — that keeps a brand-new catalog showing a spread of categories
 * instead of six items from whichever category has the lowest ids.
 */
async function getPopularItems(req, res) {
  const { lat, lng } = req.query;
  if (!lat || !lng) return res.status(400).json({ error: "lat and lng query params are required" });
  const limit = Math.min(Math.max(Number(req.query.limit) || 6, 1), 50);

  const inRangeRestaurantIds = await getInRangeRestaurantIds(lat, lng);
  if (inRangeRestaurantIds.length === 0) return res.json({ items: [] });

  const items = await db("items")
    .join("restaurant_items", "items.id", "restaurant_items.item_id")
    .whereIn("restaurant_items.restaurant_id", inRangeRestaurantIds)
    .andWhere("restaurant_items.is_available", true)
    .andWhere("restaurant_items.is_listed", true)
    .andWhere("items.is_active", true)
    .groupBy(...ITEM_COLUMNS)
    .orderBy("items.id")
    .select(ITEM_COLUMNS);

  const rated = (await attachRatings(items)).map(presentCatalogItem);

  const positionInCategory = new Map();
  const seenPerCategory = {};
  for (const item of rated) {
    seenPerCategory[item.category_id] = (seenPerCategory[item.category_id] || 0);
    positionInCategory.set(item.id, seenPerCategory[item.category_id]++);
  }

  rated.sort(
    (a, b) =>
      (b.ratingCount - a.ratingCount) ||
      ((b.avgRating || 0) - (a.avgRating || 0)) ||
      (positionInCategory.get(a.id) - positionInCategory.get(b.id)) ||
      (a.id - b.id)
  );

  res.json({ items: rated.slice(0, limit) });
}

/**
 * GET /items/deals?lat=&lng=&limit= — dishes with an offer running right now (offer price set and inside its window), available
 * at an in-range kitchen, biggest saving (price minus offer price, in rupees) first. Public like /items/popular, same location
 * filter and the same item shape. Default limit 20, max 50.
 */
async function getDeals(req, res) {
  const { lat, lng } = req.query;
  if (!lat || !lng) return res.status(400).json({ error: "lat and lng query params are required" });
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);

  const inRangeRestaurantIds = await getInRangeRestaurantIds(lat, lng);
  if (inRangeRestaurantIds.length === 0) return res.json({ items: [] });

  const rows = await db("items")
    .join("restaurant_items", "items.id", "restaurant_items.item_id")
    .whereIn("restaurant_items.restaurant_id", inRangeRestaurantIds)
    .andWhere("restaurant_items.is_available", true)
    .andWhere("restaurant_items.is_listed", true)
    .andWhere("items.is_active", true)
    .whereNotNull("items.offer_price")
    .groupBy(...ITEM_COLUMNS)
    .select(ITEM_COLUMNS);

  const now = new Date();
  const live = rows.filter((r) => offerIsActive(r, now)).sort((a, b) => ((Number(b.price) - Number(b.offer_price)) - (Number(a.price) - Number(a.offer_price))) || (a.id - b.id));
  res.json({ items: (await attachRatings(live.slice(0, limit))).map(presentCatalogItem) });
}

/**
 * Admin-only per-dish offer: offer_price (> 0 and below the price it will apply to) and an
 * optional offer_ends_at (a future date; null = no end). Returns {} when neither key is in
 * the body, { error }, or { fields: { offer_price, offer_ends_at } } (null/"" offer_price
 * clears the offer and its end date). `finalPrice` is the price the offer will sit under
 * (the new price if the same request changes it); `item` carries the stored offer.
 */
function parseOfferInput(body, { finalPrice, item }) {
  const hasPrice = body.offer_price !== undefined;
  const hasEnds = body.offer_ends_at !== undefined;
  if (!hasPrice && !hasEnds) return {};
  const blank = (v) => v === null || v === "";
  if (hasPrice && blank(body.offer_price)) return { fields: { offer_price: null, offer_ends_at: null } };

  let offerPrice = item.offer_price == null ? null : Number(item.offer_price);
  if (hasPrice) {
    const { offer_price } = body;
    const value = typeof offer_price === "string" && offer_price.trim() !== "" ? Number(offer_price) : offer_price;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      return { error: "offer_price must be a positive number" };
    }
    offerPrice = Number(value.toFixed(2));
  } else if (offerPrice == null) {
    return { error: "offer_ends_at needs an offer_price" };
  }
  if (!(offerPrice < finalPrice)) {
    return { error: `offer_price must be lower than the price (${finalPrice})` };
  }

  const now = new Date();
  let endsAt;
  if (hasEnds) {
    if (blank(body.offer_ends_at)) endsAt = null;
    else {
      const d = new Date(body.offer_ends_at);
      if (typeof body.offer_ends_at === "boolean" || Number.isNaN(d.getTime())) return { error: "offer_ends_at must be a valid date-time" };
      if (!(d > now)) return { error: "offer_ends_at must be in the future" };
      endsAt = d;
    }
  } else {
    // Only the price changed: keep a still-running end date, but don't inherit a stale one.
    endsAt = item.offer_ends_at && new Date(item.offer_ends_at) > now ? item.offer_ends_at : null;
  }
  return { fields: { offer_price: offerPrice, offer_ends_at: endsAt } };
}

/** A vendor cost above what the customer pays loses money on every sale: allowed (a deliberate loss-leader), but flagged. */
function vendorCostWarning(row) {
  if (row.vendor_cost == null || row.awaiting_price) return null;
  const charged = require("../utils/pricing").effectivePrice(row);
  return Number(row.vendor_cost) > charged ? `vendor_cost (${Number(row.vendor_cost)}) is above the price customers pay (${charged}) — every sale loses money` : null;
}

/** An item as the caller should see it: admins get the raw offer, everyone else the customer-style view. */
function presentItemFor(type, row) {
  const withPortion = presentPortion(row);
  return type === "admin" ? presentAdminPricing(withPortion) : presentPricing(withPortion);
}

/**
 * Shared by POST /items and PATCH /items/:id so the two can never drift apart
 * (this is a system boundary: restaurants type these values in). partial=false
 * is create — name and price are required; partial=true is edit — only the
 * fields actually present are validated. Returns { error } or { fields } with
 * cleaned values for just the columns that were provided.
 */
function validateItemFields(body, { partial, skipPrice = false }) {
  const fields = {};
  const has = (key) => body[key] !== undefined;

  if (!partial || has("name")) {
    const { name } = body;
    if (typeof name !== "string" || !name.trim() || name.trim().length > 150) {
      return { error: "name must be a non-empty string of at most 150 characters" };
    }
    fields.name = name.trim();
  }
  if (!skipPrice && (!partial || has("price"))) {
    // Numbers, or numeric strings like "250.50" — but never booleans, arrays, null, "" or "abc".
    const { price } = body;
    const value = typeof price === "string" && price.trim() !== "" ? Number(price) : price;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100000) {
      return { error: "price must be a positive number (up to 100000)" };
    }
    fields.price = Number(value.toFixed(2));
  }
  if (has("is_veg")) {
    // Strict boolean: Boolean("false") would silently turn a non-veg dish veg.
    if (typeof body.is_veg !== "boolean") return { error: "is_veg must be true or false" };
    fields.is_veg = body.is_veg;
  }
  if (has("description")) {
    const { description } = body;
    if (description !== null && (typeof description !== "string" || description.length > 255)) {
      return { error: "description must be a string of at most 255 characters" };
    }
    fields.description = description || null;
  }
  if (has("image_url")) {
    const { image_url } = body;
    if (image_url !== null && image_url !== "" &&
        (typeof image_url !== "string" || image_url.length > 500 || !/^https?:\/\//i.test(image_url))) {
      return { error: "image_url must be an http(s) URL of at most 500 characters" };
    }
    fields.image_url = image_url || null; // null / "" removes the photo
  }
  // Portion size ("3 pc", "500 gm"): both quantity_value and quantity_unit, or both null.
  const portion = parsePortionInput(body);
  if (portion.error) return { error: portion.error };
  if (portion.fields) Object.assign(fields, portion.fields);
  if (has("vendor_cost")) {
    // What Fengle pays the kitchen per unit. Admin-only (the callers block everyone else before this runs).
    // Zero is allowed, and so is a cost above the price (a deliberate loss-leader; the response warns).
    const raw = body.vendor_cost;
    if (raw === null || raw === "") fields.vendor_cost = null;
    else {
      const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 100000) return { error: "vendor_cost must be a number from 0 to 100000 (or null to clear it)" };
      fields.vendor_cost = Number(n.toFixed(2));
    }
  }
  return { fields };
}

/**
 * PATCH /items/:id — edit name, price, is_veg, image_url (or description).
 * Decision (2026-09-21): a restaurant may edit ANY item its categories carry,
 * including admin-seeded ones, knowing the item is shared — the change shows
 * for every kitchen and every customer. Deliberately no ownership check
 * beyond "your restaurant carries this item's category" (the same rule
 * GET /restaurants/me/menu uses). category_id can never change: it would
 * break routing and reclassify order history.
 *
 * Existing orders keep their money: order_items snapshots unit_price/subtotal
 * and orders stores item_total/tax/grand_total at placement. What DOES follow
 * an edit is display data joined live from items — the item's name/photo as
 * shown on past orders. Prices for NEW orders use the edited price.
 */
async function updateItem(req, res) {
  const { id } = req.params;
  const { id: actorId, type } = req.auth;
  const body = req.body || {};

  // Restaurants only ever act on live items; admin also needs to find an
  // already-hidden item in order to un-hide it.
  const item = await db("items").where({ id }).modify((qb) => { if (type !== "admin") qb.andWhere("is_active", true); }).first();
  if (!item) return res.status(404).json({ error: "Item not found" });

  if (type === "restaurant") {
    const carries = await db("restaurant_categories").where({ restaurant_id: actorId, category_id: item.category_id }).first();
    if (!carries) return res.status(403).json({ error: "This restaurant does not carry that item's category" });
  }

  // Echoing back the current category is harmless (an app may send the whole
  // object); actually changing it is not allowed.
  if (body.category_id !== undefined && Number(body.category_id) !== Number(item.category_id)) {
    return res.status(400).json({ error: "category_id cannot be changed" });
  }

  // Prices and offers belong to Fengle admins alone (client decision 2026-10-28): a kitchen can
  // edit everything else on a dish, but never what it costs.
  const ADMIN_ONLY_KEYS = ["price", "offer_price", "offer_ends_at", "vendor_cost"];
  if (type !== "admin" && ADMIN_ONLY_KEYS.some((key) => body[key] !== undefined)) {
    return res.status(403).json({ error: "Only Fengle admins can set prices, offers or vendor costs", code: "price_admin_only" });
  }

  const EDITABLE = ["name", "is_veg", "image_url", "description", "quantity_value", "quantity_unit"];
  if (type === "admin" && body.is_active !== undefined) {
    if (typeof body.is_active !== "boolean") return res.status(400).json({ error: "is_active must be true or false" });
  } else if (body.is_active !== undefined) {
    return res.status(403).json({ error: "Only admin can change is_active" });
  }
  const editableKeys = type === "admin" ? [...EDITABLE, ...ADMIN_ONLY_KEYS, "is_active"] : EDITABLE;
  if (!editableKeys.some((key) => body[key] !== undefined)) {
    return res.status(400).json({ error: `Send at least one of: ${editableKeys.join(", ")}` });
  }

  const validated = validateItemFields(body, { partial: true });
  if (validated.error) return res.status(400).json({ error: validated.error });
  const fields = validated.fields;
  if (type === "admin" && body.is_active !== undefined) fields.is_active = body.is_active;

  if (type === "admin") {
    const finalPrice = fields.price !== undefined ? fields.price : Number(item.price);
    const offer = parseOfferInput(body, { finalPrice, item });
    if (offer.error) return res.status(400).json({ error: offer.error });
    if (offer.fields) Object.assign(fields, offer.fields);
    else if (fields.price !== undefined && item.offer_price != null && Number(item.offer_price) >= fields.price) {
      return res.status(400).json({ error: `price must stay above the current offer price (${Number(item.offer_price)}) — lower or clear the offer in the same request` });
    }

    if (item.awaiting_price) {
      if (fields.price !== undefined) {
        // The admin has now set the price this dish was waiting for: it goes live
        // (unless the same request explicitly says is_active: false).
        fields.awaiting_price = false;
        if (body.is_active === undefined) fields.is_active = true;
      } else if (body.is_active === true) {
        return res.status(400).json({ error: "Set a price first — this dish is still awaiting its price" });
      }
    }
  }

  await db("items").where({ id }).update({ ...fields, updated_at: db.fn.now() });
  if (type === "admin" && item.awaiting_price && fields.awaiting_price === false && item.created_by_restaurant_id) {
    // The admin priced a dish a kitchen created: it is listed for that kitchen from now on (an existing on/off choice is kept; a new row starts switched off).
    const own = await db("restaurant_items").where({ restaurant_id: item.created_by_restaurant_id, item_id: id }).first("id");
    if (own) await db("restaurant_items").where({ id: own.id }).update({ is_listed: true });
    else await db("restaurant_items").insert({ restaurant_id: item.created_by_restaurant_id, item_id: id, is_listed: true, is_available: false });
  }
  const updatedRow = await db("items").where({ id }).first();
  res.json({ item: presentItemFor(type, updatedRow), ...(type === "admin" && vendorCostWarning(updatedRow) ? { warning: vendorCostWarning(updatedRow) } : {}) });
}

/**
 * POST /items — creates a catalog item. Restaurants may only create items in
 * categories they're approved for; Admin can create in any category.
 */
async function createItem(req, res) {
  const { category_id, name, price } = req.body;
  const { id: actorId, type } = req.auth;

  if (type !== "admin" && type !== "restaurant") {
    return res.status(403).json({ error: "Only admin or restaurant accounts can create items" });
  }
  // Prices belong to Fengle admins alone (client decision 2026-10-28). A kitchen proposes a dish
  // without a price; it stays hidden (awaiting_price) until an admin sets one.
  if (type === "restaurant" && ["price", "offer_price", "offer_ends_at", "vendor_cost"].some((key) => req.body[key] !== undefined)) {
    return res.status(403).json({ error: "Only Fengle admins can set prices, offers or vendor costs — leave the price out; it is added when your dish is approved", code: "price_admin_only" });
  }
  if (!category_id || !name || (type === "admin" && price == null)) {
    return res.status(400).json({ error: type === "admin" ? "category_id, name and price are required" : "category_id and name are required" });
  }

  const validated = validateItemFields(req.body, { partial: false, skipPrice: type === "restaurant" });
  if (validated.error) return res.status(400).json({ error: validated.error });
  const fields = validated.fields;

  let offerFields = {};
  if (type === "admin") {
    const offer = parseOfferInput(req.body, { finalPrice: fields.price, item: { offer_price: null, offer_ends_at: null } });
    if (offer.error) return res.status(400).json({ error: offer.error });
    offerFields = offer.fields || {};
  }

  const category = await db("categories").where({ id: category_id, is_active: true }).first();
  if (!category) {
    return res.status(404).json({ error: "Category not found" });
  }

  if (type === "restaurant") {
    const approved = await db("restaurant_categories")
      .where({ restaurant_id: actorId, category_id })
      .first();
    if (!approved) {
      return res.status(403).json({ error: "This restaurant is not approved for that category" });
    }
  }

  const [id] = await db("items").insert({
    category_id,
    name: fields.name,
    description: fields.description || null,
    vendor_cost: type === "admin" ? (fields.vendor_cost ?? null) : null,
    price: type === "restaurant" ? 0 : fields.price, // a kitchen's dish has no price until an admin sets one
    awaiting_price: type === "restaurant",
    is_active: type !== "restaurant",
    offer_price: offerFields.offer_price ?? null,
    offer_ends_at: offerFields.offer_ends_at ?? null,
    image_url: fields.image_url || null,
    is_veg: fields.is_veg === true,
    quantity_value: fields.quantity_value ?? null,
    quantity_unit: fields.quantity_unit ?? null,
    created_by_type: type,
    created_by_restaurant_id: type === "restaurant" ? actorId : null,
  });

  // A restaurant creating an item implicitly has it in stock at their own kitchen.
  if (type === "restaurant") {
    await db("restaurant_items").insert({ restaurant_id: actorId, item_id: id, is_available: true, is_listed: false }); // listed automatically when an admin sets its price
  }

  const createdRow = await db("items").where({ id }).first();
  res.status(201).json({ item: presentItemFor(type, createdRow), ...(type === "admin" && vendorCostWarning(createdRow) ? { warning: vendorCostWarning(createdRow) } : {}) });
}

/**
 * PATCH /restaurants/:restaurantId/items/:itemId/availability
 * The one-tap stock toggle from the Restaurant Portal design.
 */
async function setItemAvailability(req, res) {
  const { restaurantId, itemId } = req.params;
  const { is_available } = req.body;
  const { id: actorId, type } = req.auth;

  if (type !== "restaurant" || Number(actorId) !== Number(restaurantId)) {
    return res.status(403).json({ error: "Not authorized to update this restaurant's stock" });
  }

  // Two-layer menu: a kitchen switches only the dishes an admin has LISTED for it. An unlisted dish does not exist for the kitchen.
  const existing = await db("restaurant_items").where({ restaurant_id: restaurantId, item_id: itemId }).first();
  if (!existing || !existing.is_listed) {
    return res.status(400).json({ error: "This dish is not on your menu. Ask Fengle to list it for you.", code: "item_not_listed" });
  }
  await db("restaurant_items").where({ id: existing.id }).update({ is_available: Boolean(is_available) });

  res.json({ message: "Availability updated" });
}

module.exports = {
  listCategories,
  createCategory,
  getCategoryDetail,
  listItemsForCategory,
  searchItems,
  getPopularItems,
  getDeals,
  createItem,
  updateItem,
  setItemAvailability,
  getInRangeRestaurantIds, // reused by cart.controller.js for the quote/clubbing check
};
