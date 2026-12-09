const db = require("../config/db");
const { menuCounts } = require("./adminKitchenMenu.controller");
const { normalizeCategoryName, findSimilar, validateCategoryName } = require("../utils/categoryName");
const categoryService = require("../services/category.service");
const { paginationParams } = require("../utils/pagination");
const { CURRENT_AGREEMENT_VERSION, agreementRequired } = require("../utils/agreement");
const storage = require("../services/storage.service");
const { portionLabel } = require("../utils/portion");
const { presentPricing } = require("../utils/pricing");
const { reviewPartner } = require("../services/partnerVerification.service");
const partnerDocuments = require("../services/partnerDocuments.service");
const restaurantBank = require("../services/restaurantBank.service");
const { validateHoursPatch, presentHours, presentClosure } = require("../utils/serviceHours");
const availability = require("../services/restaurantAvailability.service");
const staffService = require("../services/restaurantStaff.service");
const { permissionsFor, ROLE_LABELS } = require("../utils/staffRoles");
const { parseRange, dayKey } = require("../utils/reportRange");
const kitchenReports = require("../services/kitchenReports.service");

// Never password_hash — every admin-facing restaurant read goes through this
// column list rather than select("*")/first() on the raw table.
const RESTAURANT_PUBLIC_COLUMNS = [
  "id", "name", "owner_name", "phone", "email", "address", "lat", "lng",
  "radius_km", "commission_rate_percent", "status", "onboarded_by", "created_at", "updated_at", "opens_at", "closes_at", "is_online",
  "closed_from", "closed_until", "closure_reason",
];

/**
 * POST /admin/restaurants — the ONLY way a restaurant enters the system.
 * There is no restaurant self-registration endpoint anywhere (confirmed rule,
 * also enforced in auth.controller.js's OTP verify flow).
 */
async function onboardRestaurant(req, res) {
  const {
    name, owner_name, phone, email, address, lat, lng,
    radius_km, commission_rate_percent, category_ids,
  } = req.body;

  if (!name || !phone || !address || lat == null || lng == null) {
    return res.status(400).json({ error: "name, phone, address, lat and lng are required" });
  }
  if (!Array.isArray(category_ids) || category_ids.length === 0) {
    return res.status(400).json({ error: "At least one category_id is required" });
  }

  if (await staffService.phoneInUse(String(phone))) {
    return res.status(409).json({ error: "That phone number is already used by another kitchen or a staff member", code: "phone_taken" });
  }

  const result = await db.transaction(async (trx) => {
    const [restaurantId] = await trx("restaurants").insert({
      name,
      owner_name,
      phone,
      email,
      address,
      lat,
      lng,
      radius_km: radius_km || 5.0,
      commission_rate_percent: commission_rate_percent || 15.0,
      status: "active",
      verification_status: "pending", // the kitchen must submit + get its selfie approved before it can operate
    });

    await trx("restaurant_categories").insert(
      category_ids.map((categoryId) => ({ restaurant_id: restaurantId, category_id: categoryId }))
    );

    return trx("restaurants").where({ id: restaurantId }).select(RESTAURANT_PUBLIC_COLUMNS).first();
  });

  res.status(201).json({ restaurant: presentHours(result) });
}

/** GET /admin/restaurants/:id/staff — { staff: [...] }, read-only. */
async function listStaffForAdmin(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || !(await db("restaurants").where({ id }).first("id"))) return res.status(404).json({ error: "Restaurant not found" });
  res.json({ staff: await staffService.adminList(id) });
}

/** GET /admin/restaurants?page=&limit= — each row includes its order_count. */
async function listRestaurants(req, res) {
  const { page, limit, offset } = paginationParams(req);

  const { n: total } = await db("restaurants").count({ n: "*" }).first();
  const restaurants = await db("restaurants")
    .select(
      ...RESTAURANT_PUBLIC_COLUMNS, "agreement_accepted_at as agreementAcceptedAt", "agreement_version as agreementVersion",
      db.raw("(agreement_selfie_path is not null) as hasAgreementSelfie"),
      db.raw("EXISTS (SELECT 1 FROM restaurant_bank_accounts b WHERE b.restaurant_id = restaurants.id) as has_bank_account"),
      "verification_status as verificationStatus", "verification_denied_reason as verificationDeniedReason", "verification_reviewed_at as verificationReviewedAt"
    )
    .orderBy("name")
    .limit(limit)
    .offset(offset);

  const ids = restaurants.map((r) => r.id);
  const orderCountRows = ids.length ? await db("orders").whereIn("restaurant_id", ids).select("restaurant_id").count({ n: "*" }).groupBy("restaurant_id") : [];
  const orderCountById = Object.fromEntries(orderCountRows.map((r) => [r.restaurant_id, Number(r.n)]));
  const docSummaries = await partnerDocuments.summariesFor("restaurant", ids);
  const menuStats = await menuCounts(ids); // listed dishes and how many of them the kitchen has switched off

  res.json({
    restaurants: restaurants.map((r) => ({
      ...presentHours(r), hasAgreementSelfie: !!r.hasAgreementSelfie, has_bank_account: !!r.has_bank_account, order_count: orderCountById[r.id] || 0, documents: docSummaries.get(Number(r.id)),
      menu_listed_count: (menuStats.get(Number(r.id)) || { listed: 0 }).listed, menu_off_count: (menuStats.get(Number(r.id)) || { off: 0 }).off,
    })),
    page, limit, total: Number(total),
  });
}

/**
 * PATCH /admin/restaurants/:id — radius, commission rate, and status are all
 * admin-configurable at any time per the confirmed business rules.
 */
async function updateRestaurant(req, res) {
  const { id } = req.params;
  const { radius_km, commission_rate_percent, status, name, address, lat, lng } = req.body;

  if (status && !["active", "inactive", "suspended"].includes(status)) {
    return res.status(400).json({ error: "status must be 'active', 'inactive' or 'suspended'" });
  }

  const current = await db("restaurants").where({ id }).first();
  if (!current) return res.status(404).json({ error: "Restaurant not found" });
  const hours = validateHoursPatch(req.body, current); // opens_at / closes_at: "HH:MM" or null; both or neither
  if (hours.error) return res.status(400).json({ error: hours.error });

  const { is_online } = req.body;
  if (is_online !== undefined && typeof is_online !== "boolean") return res.status(400).json({ error: "is_online must be true or false" });

  const updates = {};
  if (hours.value) Object.assign(updates, hours.value);
  if (radius_km != null) updates.radius_km = radius_km;
  if (commission_rate_percent != null) updates.commission_rate_percent = commission_rate_percent;
  if (status) updates.status = status;
  if (name) updates.name = name;
  if (address) updates.address = address;
  if (lat != null) updates.lat = lat;
  if (lng != null) updates.lng = lng;

  if (Object.keys(updates).length === 0 && is_online === undefined) {
    return res.status(400).json({ error: "No valid fields to update" });
  }

  if (Object.keys(updates).length > 0) await db("restaurants").where({ id }).update(updates);
  if (is_online !== undefined) await availability.setOnline(Number(id), is_online, { changedBy: "admin", adminId: req.auth.id }); // an ops/super_admin override of the kitchen's own switch

  // Keep a history row for commission changes so past orders' commission_amount
  // can always be explained by the rate that applied at the time (schema note).
  if (commission_rate_percent != null) {
    await db("commission_config_history").insert({
      restaurant_id: id,
      rate_percent: commission_rate_percent,
      changed_by_admin_id: req.auth.id,
    });
  }

  const restaurant = await db("restaurants").where({ id }).select(RESTAURANT_PUBLIC_COLUMNS).first();
  res.json({ restaurant: presentHours(restaurant) });
}

async function addRestaurantCategory(req, res) {
  const { id } = req.params;
  const { category_id } = req.body;

  const existing = await db("restaurant_categories").where({ restaurant_id: id, category_id }).first();
  if (existing) return res.status(409).json({ error: "Restaurant already serves this category" });

  await db("restaurant_categories").insert({ restaurant_id: id, category_id });
  res.status(201).json({ message: "Category added" });
}

/** DELETE /admin/restaurants/:id/categories/:categoryId */
async function removeRestaurantCategory(req, res) {
  const { id, categoryId } = req.params;
  const deleted = await db("restaurant_categories").where({ restaurant_id: id, category_id: categoryId }).delete();
  if (!deleted) return res.status(404).json({ error: "This restaurant does not serve that category" });
  res.json({ message: "Category removed" });
}

/**
 * GET /admin/restaurants/:id — detail: categories, order count, average
 * rating (from delivered orders' restaurant_rating, same source item ratings
 * use), and commission-rate change history.
 */
async function getRestaurantDetail(req, res) {
  const { id } = req.params;
  const restaurant = await db("restaurants")
    .where({ id })
    .select(
      ...RESTAURANT_PUBLIC_COLUMNS, "agreement_accepted_at as agreementAcceptedAt", "agreement_version as agreementVersion",
      db.raw("(agreement_selfie_path is not null) as hasAgreementSelfie"),
      "verification_status as verificationStatus", "verification_denied_reason as verificationDeniedReason", "verification_reviewed_at as verificationReviewedAt"
    )
    .first();
  if (!restaurant) return res.status(404).json({ error: "Restaurant not found" });
  restaurant.hasAgreementSelfie = !!restaurant.hasAgreementSelfie;
  Object.assign(restaurant, presentHours(restaurant)); // opens_at / closes_at as "HH:MM" + is_open_now
  restaurant.closure = presentClosure(restaurant); // a temporary closure the kitchen set (ISO), or null

  const categories = await db("restaurant_categories")
    .join("categories", "categories.id", "restaurant_categories.category_id")
    .where("restaurant_categories.restaurant_id", id)
    .orderBy("categories.name")
    .select("categories.id", "categories.name");

  const [{ n: orderCount }] = await db("orders").where({ restaurant_id: id }).count({ n: "*" });
  const ratingRow = await db("orders")
    .where({ restaurant_id: id })
    .whereNotNull("restaurant_rating")
    .select(db.raw("AVG(restaurant_rating) as avg"), db.raw("COUNT(*) as n"))
    .first();

  const commissionHistory = await db("commission_config_history").where({ restaurant_id: id }).orderBy("created_at", "desc");

  // Payout account: super_admin / ops (who pay the settlement) get the full number, support only the masked form.
  const bankRow = await restaurantBank.getRow(db, id);
  const bank_account = req.auth && req.auth.role === "support" ? restaurantBank.presentMasked(bankRow) : restaurantBank.presentFull(bankRow);
  const bank_account_history = await restaurantBank.historyFor(db, id);
  const availability_history = await availability.historyFor(db, id);
  const staff = await staffService.adminList(id); // read-only: the people the owner added (name, role, active, last login)

  res.json({
    restaurant,
    categories,
    order_count: Number(orderCount),
    rating: { avg: ratingRow.avg != null ? Number(Number(ratingRow.avg).toFixed(1)) : null, count: Number(ratingRow.n) },
    commission_config_history: commissionHistory,
    bank_account,
    bank_account_history,
    availability_history,
    staff,
  });
}

/**
 * GET /restaurants/me — the logged-in restaurant's own profile for the
 * Restaurant app's Profile tab (/auth/session only carries id/phone/name).
 * Never returns password_hash; commission and radius are admin-managed and
 * deliberately not exposed here.
 */
async function getMyRestaurant(req, res) {
  const restaurant = await db("restaurants").where({ id: req.auth.id }).first();
  if (!restaurant) return res.status(404).json({ error: "Restaurant not found" });
  // Who is asking: the owner, or a staff member (their role's permissions decide what the app shows; the server enforces them on every route).
  const isStaff = Boolean(req.auth.staff_id);
  const permissions = req.auth.permissions || permissionsFor("owner");
  const can = (permission) => permissions.includes(permission);

  const categories = await db("restaurant_categories")
    .join("categories", "categories.id", "restaurant_categories.category_id")
    .where("restaurant_categories.restaurant_id", restaurant.id)
    .orderBy("categories.name")
    .select("categories.id", "categories.name");

  res.json({
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      owner_name: restaurant.owner_name,
      phone: restaurant.phone,
      email: restaurant.email,
      address: restaurant.address,
      status: restaurant.status,
      categories,
      agreementRequired: isStaff ? false : agreementRequired(restaurant), // staff never sign: the kitchen did, through its owner
      verificationStatus: restaurant.verification_status,
      verificationDeniedReason: restaurant.verification_denied_reason,
      documents: can("documents") ? (await partnerDocuments.summariesFor("restaurant", [restaurant.id])).get(restaurant.id) : null,
      documentsPortalUrl: can("documents") ? partnerDocuments.PORTAL_URL : null,
      bank_account: can("bank") ? restaurantBank.presentMasked(await restaurantBank.getRow(db, restaurant.id)) : null,
      ...availability.presentForKitchen(restaurant),
      role: req.auth.role || "owner", permissions,
    },
    me: {
      staff_id: isStaff ? Number(req.auth.staff_id) : null, is_owner: !isStaff, role: req.auth.role || "owner", role_label: ROLE_LABELS[req.auth.role || "owner"],
      name: isStaff ? req.auth.staff_name : restaurant.owner_name || restaurant.name, phone: isStaff ? req.auth.staff_phone : restaurant.phone, permissions,
    },
  });
}

/**
 * GET /restaurants/me/ratings?limit=&offset= — how customers rated THIS kitchen (the stars and comment on delivered orders; an order the
 * customer skipped or hasn't rated isn't counted). Only the order number, the stars, the comment and the delivery date are returned:
 * never the customer, the address, the items or any amount. Newest delivery first (default 25, max 100). last_30_days covers the 30 IST
 * days ending today.
 */
async function getMyRatings(req, res) {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const rated = () => db("orders").where({ restaurant_id: req.auth.id, status: "delivered" }).whereNotNull("restaurant_rating");

  const since = parseRange({ from: kitchenReports.addDays(dayKey(new Date()), -29) }).from; // the start of the IST day 29 days ago: 30 IST days incl. today
  const stats = (row) => ({ average: row && Number(row.n) > 0 ? Number(Number(row.avg).toFixed(1)) : null, count: row ? Number(row.n) : 0 });
  const [overall, dist, recentRow, rows] = await Promise.all([
    rated().select(db.raw("AVG(restaurant_rating) as avg"), db.raw("COUNT(*) as n")).first(),
    rated().select("restaurant_rating as stars").count({ n: "*" }).groupBy("restaurant_rating"),
    rated().where("delivered_at", ">=", since).select(db.raw("AVG(restaurant_rating) as avg"), db.raw("COUNT(*) as n")).first(),
    rated().orderBy("delivered_at", "desc").orderBy("id", "desc").limit(limit).offset(offset).select("id", "restaurant_rating", "restaurant_rating_comment", "delivered_at"),
  ]);
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const d of dist) if (distribution[d.stars] !== undefined) distribution[d.stars] = Number(d.n);

  res.json({
    summary: { ...stats(overall), distribution, last_30_days: stats(recentRow) },
    ratings: rows.map((r) => ({
      order_id: r.id, rating: Number(r.restaurant_rating),
      comment: r.restaurant_rating_comment && String(r.restaurant_rating_comment).trim() ? r.restaurant_rating_comment : null,
      date: new Date(r.delivered_at).toISOString(),
    })),
    limit, offset, total: overall ? Number(overall.n) : 0,
  });
}

/**
 * PATCH /restaurants/me/availability { online: boolean } — the kitchen's own Online / Offline switch. Responds with the
 * GET /restaurants/me shape. Idempotent (no history row when nothing changes). Behind the verification gate. Orders already placed
 * can still be accepted; nothing is cancelled. Logging out does not change it.
 */
async function setMyAvailability(req, res) {
  const { online, closure } = req.body || {};
  const staffId = req.auth.staff_id ? Number(req.auth.staff_id) : null;
  if (online === undefined && closure === undefined) return res.status(400).json({ error: "online (true/false) or closure ({ from?, until, reason? } or null) is required" });
  if (online !== undefined && typeof online !== "boolean") return res.status(400).json({ error: "online must be true or false" });
  let parsed;
  if (closure !== undefined && closure !== null) {
    if (typeof closure !== "object" || Array.isArray(closure)) return res.status(400).json({ error: "closure must be { from?, until, reason? } or null", code: "invalid_closure" });
    try { parsed = availability.validateClosure(closure); } catch (err) {
      if (err instanceof availability.ClosureError) return res.status(err.status).json({ error: err.message, code: err.code });
      throw err;
    }
  }
  if (online !== undefined) await availability.setOnline(req.auth.id, online, { changedBy: "restaurant", staffId });
  if (closure !== undefined) await availability.setClosure(req.auth.id, parsed || null, { staffId });
  return getMyRestaurant(req, res);
}

/** GET /restaurants/me/availability/history?limit=&offset= -> { history: [{ id, at, online, source: kitchen|admin|closure, by, note }] }, newest first. */
async function getMyAvailabilityHistory(req, res) {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  res.json({ history: await availability.historyForKitchen(req.auth.id, { limit, offset }), limit, offset });
}

/**
 * PUT /restaurants/me/bank-account — the kitchen's payout account (the whole form each time). Responds with the GET /restaurants/me
 * shape, whose bank_account carries only the last 4 digits. 503 bank_details_unavailable if the server has no encryption key
 * (nothing is stored in plaintext). Behind the verification gate.
 */
async function putMyBankAccount(req, res) {
  const v = restaurantBank.validateInput(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    await restaurantBank.saveForRestaurant(req.auth.id, v.value);
  } catch (err) {
    if (err instanceof restaurantBank.BankError) return res.status(err.status).json({ error: err.message, code: err.code });
    throw err;
  }
  return getMyRestaurant(req, res);
}

/**
 * POST /restaurants/me/accept-agreement — multipart/form-data, field `selfie`
 * (jpeg/png/webp, 2MB cap — see selfieUpload.middleware.js) + field
 * `agreement_version` (the version the app is showing; 409 if it doesn't
 * match CURRENT_AGREEMENT_VERSION, so a stale app build can't accept an
 * outdated version). agreement_accepted_at is always the server's own clock,
 * never anything the client sends.
 */
async function acceptRestaurantAgreement(req, res) {
  if (!req.file) {
    return res.status(400).json({ error: "A selfie file is required (multipart/form-data, field name 'selfie')" });
  }
  const version = Number(req.body.agreement_version);
  if (!Number.isInteger(version)) {
    return res.status(400).json({ error: "agreement_version is required and must be an integer" });
  }
  if (version !== CURRENT_AGREEMENT_VERSION) {
    return res.status(409).json({ error: `agreement_version mismatch — current version is ${CURRENT_AGREEMENT_VERSION}` });
  }

  const ext = storage.detectImageType(req.file.buffer);
  if (!ext) {
    return res.status(400).json({ error: "Only JPEG, PNG or WebP images are accepted" });
  }

  const selfiePath = await storage.saveAgreementSelfie(req.file.buffer, ext);
  const acceptedAt = new Date();
  const current = await db("restaurants").where({ id: req.auth.id }).select("verification_status").first();
  await db("restaurants").where({ id: req.auth.id }).update({
    agreement_accepted_at: acceptedAt,
    agreement_version: version,
    agreement_selfie_path: selfiePath,
    // A new or re-taken selfie goes to the admin's review queue; an already-approved
    // partner re-accepting a bumped agreement version stays approved.
    ...(current && current.verification_status === "approved" ? {} : { verification_status: "pending", verification_denied_reason: null }),
  });

  res.json({ agreementAcceptedAt: acceptedAt.toISOString(), verificationStatus: current && current.verification_status === "approved" ? "approved" : "pending" });
}

/**
 * POST /admin/restaurants/:id/verification  body: { decision: 'approve'|'deny', reason? }
 * Same contract as the rider counterpart: until approved the kitchen can only
 * onboard, and routing never picks it for an order.
 */
async function reviewRestaurantVerification(req, res) {
  const { decision, reason } = req.body || {};
  const result = await reviewPartner("restaurants", req.params.id, req.auth.id, decision, reason);
  res.status(result.status).json(result.body);
}

/**
 * GET /admin/restaurants/:id/agreement-selfie — admin-only, streams the raw
 * image bytes (never a public URL — see storage.service.js). 404 if this
 * restaurant never accepted in-app (exempt seed/dev rows, or not onboarded
 * since the feature shipped).
 */
async function getRestaurantAgreementSelfie(req, res) {
  const { id } = req.params;
  const restaurant = await db("restaurants").where({ id }).select("agreement_selfie_path").first();
  if (!restaurant || !restaurant.agreement_selfie_path) {
    return res.status(404).json({ error: "No agreement selfie on file" });
  }
  const { buffer, contentType } = await storage.readAgreementSelfie(restaurant.agreement_selfie_path);
  res.set("Content-Type", contentType);
  res.send(buffer);
}

/**
 * GET /restaurants/me/menu — every active item in the restaurant's approved
 * categories, INCLUDING ones currently switched off. The customer-facing
 * catalog hides unavailable items, so this is the only place a restaurant can
 * see an item to switch it back on. A missing restaurant_items row counts as
 * not available, matching routing.service.js ("no row = not in stock").
 */
async function getMyMenu(req, res) {
  const rows = await db("items")
    .join("restaurant_categories", "restaurant_categories.category_id", "items.category_id")
    .join("categories", "categories.id", "items.category_id")
    .leftJoin("restaurant_items", function () {
      this.on("restaurant_items.item_id", "=", "items.id").andOn("restaurant_items.restaurant_id", "=", db.raw("?", [req.auth.id]));
    })
    .where("restaurant_categories.restaurant_id", req.auth.id)
    // Live dishes, plus this kitchen's own dishes still waiting for an admin to set the price.
    .andWhere((qb) => qb.where("items.is_active", true).orWhere((q) => q.where("items.awaiting_price", true).andWhere("items.created_by_restaurant_id", req.auth.id)))
    // Two-layer menu: only the dishes an admin LISTED for this kitchen (plus its own dishes still awaiting a price, so it can see what it created).
    .andWhere((qb) => qb.where("restaurant_items.is_listed", true).orWhere((q) => q.where("items.awaiting_price", true).andWhere("items.created_by_restaurant_id", req.auth.id)))
    .orderBy([{ column: "categories.name" }, { column: "items.id" }])
    .select(
      "items.id", "items.name", "items.description", "items.price", "items.image_url", "items.is_veg",
      "items.category_id", "items.quantity_value", "items.quantity_unit", "items.awaiting_price", "items.offer_price", "items.offer_ends_at", "categories.name as category_name", "restaurant_items.is_available"
    );

  res.json({
    items: rows.map((r) => {
      const pricing = presentPricing(r);
      return {
      id: r.id,
      name: r.name,
      description: r.description,
      price: pricing.price,
      offer_price: pricing.offer_price,
      offer_ends_at: pricing.offer_ends_at,
      effective_price: pricing.effective_price,
      awaiting_price: Boolean(r.awaiting_price),
      image_url: r.image_url,
      is_veg: Boolean(r.is_veg),
      category_id: r.category_id,
      category_name: r.category_name,
      is_available: Boolean(r.is_available),
      quantity_value: r.quantity_value == null ? null : Number(r.quantity_value),
      quantity_unit: r.quantity_unit || null,
      portion_label: portionLabel(r.quantity_value, r.quantity_unit),
      };
    }),
  });
}

// ---------------------------------------------------------------------------
// Kitchens managing their own categories (no admin approval — product decision
// 2026-09-21). The safeguard is duplicate prevention, enforced HERE on the
// server; the app's own checks are only UX. See utils/categoryName.js.
// ---------------------------------------------------------------------------

const categoryShape = (c, joinedIds) => ({ id: c.id, name: c.name, joined: joinedIds.has(c.id) });

async function joinedCategoryIds(restaurantId) {
  const rows = await db("restaurant_categories").where({ restaurant_id: restaurantId }).select("category_id");
  return new Set(rows.map((r) => r.category_id));
}

/**
 * GET /restaurants/me/category-options?q=
 * The picker's data: every active category (or those containing q) with
 * whether this kitchen has joined it, plus — when q is given — the exact match
 * and up to 5 close matches ("Momo" vs typed "Momos"). Independent of the
 * customer catalog, so it keeps working if empty categories are hidden there.
 */
async function getCategoryOptions(req, res) {
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 60) : "";
  const active = (await categoryService.listAllWithKeys()).filter((c) => c.is_active);
  const joined = await joinedCategoryIds(req.auth.id);

  let categories = active;
  let exact = null;
  let similar = [];
  if (q) {
    const key = normalizeCategoryName(q);
    const needle = q.toLowerCase();
    categories = active.filter((c) => c.name.toLowerCase().includes(needle) || (key && c.norm.includes(key)));
    if (key) {
      const match = active.find((c) => c.norm === key);
      exact = match ? categoryShape(match, joined) : null;
      similar = findSimilar(key, active).map((c) => categoryShape(c, joined));
    }
  }

  res.json({ categories: categories.map((c) => categoryShape(c, joined)), exact, similar });
}

/**
 * POST /restaurants/me/categories
 *   { category_id }                         join an existing category
 *   { name, confirm_not_duplicate? }        create a new one and join it
 * Creating never bypasses the duplicate check: an exact match (same
 * normalized name) is always refused with a pointer to the existing category;
 * a merely close match is refused until the app resends with
 * confirm_not_duplicate: true (i.e. the kitchen looked at the suggestions).
 */
async function addMyCategory(req, res) {
  const restaurantId = req.auth.id;
  const { category_id, name, confirm_not_duplicate } = req.body || {};

  if (category_id !== undefined && name !== undefined) {
    return res.status(400).json({ error: "Send either category_id (join existing) or name (create new), not both" });
  }

  // ---- (a) join an existing category ----
  if (category_id !== undefined) {
    const id = Number(category_id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "category_id must be a positive integer" });

    const category = await db("categories").where({ id, is_active: true }).first();
    if (!category) return res.status(404).json({ error: "Category not found" });

    const already = await db("restaurant_categories").where({ restaurant_id: restaurantId, category_id: id }).first();
    if (already) {
      return res.status(409).json({ code: "already_joined", error: `You already have "${category.name}"`, category: { id: category.id, name: category.name } });
    }
    await db("restaurant_categories").insert({ restaurant_id: restaurantId, category_id: id });
    return res.status(201).json({ category: { id: category.id, name: category.name } });
  }

  // ---- (b) create a new category ----
  if (name === undefined) {
    return res.status(400).json({ error: "Send category_id (join an existing category) or name (create a new one)" });
  }
  const validated = validateCategoryName(name);
  if (validated.error) return res.status(400).json({ code: "invalid_name", error: validated.error });

  const all = await categoryService.listAllWithKeys();
  const joined = await joinedCategoryIds(restaurantId);
  const respondExact = (exact) =>
    exact.is_active
      ? res.status(409).json({
          code: "category_exists",
          error: `"${exact.name}" already exists — join it instead of creating a new one`,
          category: categoryShape(exact, joined),
        })
      : res.status(409).json({
          code: "category_unavailable",
          error: `"${exact.name}" exists but has been disabled — ask the platform team`,
          category: { id: exact.id, name: exact.name },
        });

  const exact = all.find((c) => c.norm === validated.normalized);
  if (exact) return respondExact(exact);

  const similar = findSimilar(validated.normalized, all.filter((c) => c.is_active));
  if (similar.length > 0 && confirm_not_duplicate !== true) {
    return res.status(409).json({
      code: "similar_categories",
      error: "Similar categories already exist — join one of them, or confirm this is genuinely different",
      similar: similar.map((c) => categoryShape(c, joined)),
    });
  }

  // Nothing here is reviewed by an admin, so cap how many one kitchen can make —
  // a buggy client loop must not be able to flood the shared customer catalog.
  const cap = Number(process.env.MAX_CATEGORIES_PER_RESTAURANT) || 10;
  const [{ made }] = await db("categories").where({ created_by_restaurant_id: restaurantId }).count({ made: "*" });
  if (Number(made) >= cap) {
    return res.status(403).json({ code: "category_limit", error: `You can create up to ${cap} new categories — join an existing one instead` });
  }

  let created;
  try {
    created = await db.transaction(async (trx) => {
      const [id] = await trx("categories").insert({
        name: validated.name,
        name_normalized: validated.normalized,
        description: null,
        image_url: null,
        prep_time_min_minutes: null,
        prep_time_max_minutes: null,
        min_order_override: null,
        is_active: true,
        created_by_restaurant_id: restaurantId,
      });
      await trx("restaurant_categories").insert({ restaurant_id: restaurantId, category_id: id });
      return { id, name: validated.name };
    });
  } catch (err) {
    // Two kitchens submitting the same new name at once: the unique indexes
    // (name / name_normalized) let exactly one win; the loser gets the same
    // friendly "already exists" answer as if it had arrived a moment later.
    if (err.code === "ER_DUP_ENTRY") {
      const fresh = (await categoryService.listAllWithKeys()).find((c) => c.norm === validated.normalized);
      if (fresh) return respondExact(fresh);
    }
    throw err;
  }
  return res.status(201).json({ category: created });
}

module.exports = {
  onboardRestaurant, listRestaurants, updateRestaurant, addRestaurantCategory, removeRestaurantCategory, getRestaurantDetail,
  getMyRestaurant, getMyRatings, setMyAvailability, getMyAvailabilityHistory, listStaffForAdmin, putMyBankAccount, getMyMenu, getCategoryOptions, addMyCategory,
  acceptRestaurantAgreement, getRestaurantAgreementSelfie, reviewRestaurantVerification,
};
