const db = require("../config/db");
const { presentLinePortion } = require("../utils/portion");
const riderPay = require("../services/riderPay.service");
const { stripInternalLineFields } = require("../utils/orderPrivacy");
const refunds = require("../services/refunds.service");
const sourceRefunds = require("../services/sourceRefunds.service");
const { paginationParams } = require("../utils/pagination");
const { scrubDeliveryOtp, completeDelivery, codAmountError } = require("./order.controller");
const { partnerMeetsDocuments } = require("../services/partnerDocuments.service");
const { notifyLater } = require("../services/push.service");
const orderPush = require("../services/orderNotifications.service");
const kitchenStaff = require("../services/restaurantStaff.service");

const ORDER_STATUSES = ["placed", "accepted", "picked_up", "on_the_way", "delivered", "cancelled"];
const PAYMENT_METHODS = ["upi", "card", "netbanking", "cod", "wallet"];

/**
 * GET /admin/orders?page=&limit=&status=&q=&restaurant_id=&rider_id=&from=&to=&payment_method=
 * `q` matches the order id (if numeric) or a customer phone substring.
 * `from`/`to` filter on created_at (inclusive), ISO dates.
 */
async function listOrders(req, res) {
  const { status, q, restaurant_id, rider_id, from, to, payment_method, include_unpaid } = req.query;
  if (status && !ORDER_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${ORDER_STATUSES.join(", ")}` });
  }
  if (payment_method && !PAYMENT_METHODS.includes(payment_method)) {
    return res.status(400).json({ error: `payment_method must be one of: ${PAYMENT_METHODS.join(", ")}` });
  }
  const { page, limit, offset } = paginationParams(req);

  let base = db("orders")
    .join("users", "users.id", "orders.customer_id")
    .leftJoin("restaurants", "restaurants.id", "orders.restaurant_id")
    .leftJoin("riders", "riders.id", "orders.rider_id");

  if (status) base = base.where("orders.status", status);
  if (payment_method) base = base.where("orders.payment_method", payment_method);
  // Orders cancelled because the online payment was never completed are hidden unless asked for (?include_unpaid=1).
  if (!include_unpaid) base = base.andWhere((qb) => qb.whereNull("orders.cancel_reason").orWhere("orders.cancel_reason", "!=", "payment_not_completed"));
  if (restaurant_id) base = base.where("orders.restaurant_id", restaurant_id);
  if (rider_id) base = base.where("orders.rider_id", rider_id);
  if (from) base = base.where("orders.created_at", ">=", new Date(from));
  if (to) base = base.where("orders.created_at", "<=", new Date(to));
  if (q && q.trim()) {
    const term = q.trim();
    base = base.andWhere((qb) => {
      qb.where("users.phone", "like", `%${term}%`);
      if (/^\d+$/.test(term)) qb.orWhere("orders.id", Number(term));
    });
  }

  const { n: total } = await base.clone().count({ n: "orders.id" }).first();

  const rows = await base
    .clone()
    .orderBy("orders.created_at", "desc")
    .limit(limit)
    .offset(offset)
    .select(
      "orders.id", "orders.status", "orders.payment_method", "orders.payment_status", "orders.grand_total", "orders.created_at",
      "orders.rider_payout",
      "orders.kitchen_notified_at", "orders.kitchen_acknowledged_at", "orders.kitchen_acknowledged_by", "orders.kitchen_reminders_sent",
      "orders.rider_notified_at", "orders.rider_acknowledged_at", "orders.rider_reminders_sent",
      "orders.reached_restaurant_at", "orders.reached_customer_at",
      "users.id as customer_id", "users.name as customer_name", "users.phone as customer_phone",
      "restaurants.id as restaurant_id", "restaurants.name as restaurant_name",
      "riders.id as rider_id", "riders.name as rider_name"
    );

  // Category name(s) + item count per order — a second batched query rather
  // than joining order_items into the paginated one, which would fan out rows
  // and break both the pagination and the COUNT(*) above.
  const orderIds = rows.map((r) => r.id);
  const itemRows = orderIds.length
    ? await db("order_items")
        .join("categories", "categories.id", "order_items.category_id")
        .whereIn("order_items.order_id", orderIds)
        .select("order_items.order_id", "categories.name as category_name")
    : [];
  const categoryNamesByOrder = {};
  const itemCountByOrder = {};
  for (const row of itemRows) {
    itemCountByOrder[row.order_id] = (itemCountByOrder[row.order_id] || 0) + 1;
    (categoryNamesByOrder[row.order_id] ||= new Set()).add(row.category_name);
  }

  res.json({
    orders: rows.map((r) => ({
      ...r,
      rider_payout: r.rider_payout == null ? null : Number(r.rider_payout),
      category_names: [...(categoryNamesByOrder[r.id] || [])],
      item_count: itemCountByOrder[r.id] || 0,
      // Minutes from the rider being alerted (assignment) to reaching the kitchen: how long pickup took to start. null until both exist.
      minutes_to_arrival: r.reached_restaurant_at && r.rider_notified_at ? Number(((new Date(r.reached_restaurant_at) - new Date(r.rider_notified_at)) / 60000).toFixed(1)) : null,
    })),
    page,
    limit,
    total: Number(total),
  });
}

/**
 * GET /admin/orders/:id — full admin detail: parties, items, the money
 * breakdown, every status timestamp, ratings, and this order's wallet_ledger
 * rows — as sibling keys next to `order` (confirmed shape, matches what the
 * Admin Panel already tested against). Deliberately a separate response
 * shape from the shared GET /orders/:id (used by customer/restaurant/rider)
 * rather than overloading it — this one always shows restaurant+customer
 * together, which that endpoint must never do. `delivery_otp` is never
 * returned (same rule as every non-customer reader). There is no
 * `accepted_at`/`on_the_way_at` on orders yet (known gap — only
 * picked_up_at/delivered_at/cancelled_at exist).
 */
async function getOrder(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });

  const customer = await db("users").where({ id: order.customer_id }).select("id", "name", "phone", "email", "status").first();
  const restaurant = order.restaurant_id
    ? await db("restaurants").where({ id: order.restaurant_id }).select("id", "name", "phone", "address", "status").first()
    : null;
  const rider = order.rider_id
    ? await db("riders").where({ id: order.rider_id }).select("id", "name", "phone", "status").first()
    : null;
  const items = await db("order_items")
    .leftJoin("items", "items.id", "order_items.item_id")
    .join("categories", "categories.id", "order_items.category_id")
    .where("order_items.order_id", id)
    .orderBy("order_items.id")
    .select("order_items.*", db.raw("COALESCE(order_items.item_name, items.name) as name"), "categories.name as category_name")
    .then((rows) => rows.map(presentLinePortion));
  const walletLedger = await db("wallet_ledger").where({ related_order_id: id }).orderBy("created_at", "asc");

  const { delivery_otp, rider_payout_breakdown, delivery_fee_breakdown, ...safeOrder } = order;
  safeOrder.delivery_fee_breakdown = riderPay.parseBreakdown(delivery_fee_breakdown); // how the customer's delivery fee was worked out (admin-only)
  safeOrder.rider_payout = safeOrder.rider_payout == null ? null : Number(safeOrder.rider_payout);
  safeOrder.rider_payout_breakdown = riderPay.parseBreakdown(rider_payout_breakdown);
  // What Fengle owes the kitchen: nothing for a cancelled order; hidden from support (vendor costs are for super_admin + ops).
  if (safeOrder.restaurant_payable != null) safeOrder.restaurant_payable = safeOrder.status === "cancelled" ? 0 : Number(safeOrder.restaurant_payable);
  const isSupport = Boolean(req.auth && req.auth.role === "support");
  const visibleItems = isSupport ? items.map(stripInternalLineFields) : items.map((l) => ({ ...l, vendor_cost: l.vendor_cost == null ? null : Number(l.vendor_cost) }));
  if (isSupport) { delete safeOrder.restaurant_payable; delete safeOrder.payable_estimated; }

  res.json({
    order: safeOrder, customer, restaurant, rider, items: visibleItems, wallet_ledger: walletLedger, delivered_override: await deliveredOverride(id), refunds: await refunds.forOrder(id),
    kitchen_actions: await kitchenStaff.actionsForOrder(id), // who at the kitchen acknowledged / accepted / rejected / started / marked ready (null person = the owner)
    // Refund to the original payment method (super_admin starts it): the list with its admin details, and whether one can be started now.
    source_refunds: (await sourceRefunds.rowsForOrder(id)).map(sourceRefunds.presentForAdmin),
    ...(await sourceRefunds.eligibility(order)),
  });
}

/**
 * POST /admin/orders/:id/refund-to-source  body { amount, reason, ticket_ref }   super_admin only
 * Sends money back to the UPI / card the order was paid with (Razorpay) and takes the same amount out of the customer's Fengle credits.
 * 201 { refund } | 202 { refund, warning } (Razorpay didn't answer) | 400 / 404 / 409 { error, code } | 502 { error, code, refund? }.
 * services/sourceRefunds.service.js has the rules.
 */
async function refundToSource(req, res) {
  const result = await sourceRefunds.initiate(req.params.id, { id: req.auth.id }, req.body);
  res.status(result.status).json(result.body);
}

/**
 * Order rows for a given owner (rider_id or customer_id), in the exact same
 * shape as GET /admin/orders' list rows (with restaurant_name/rider_name/
 * category_names/item_count) and — critically — never selecting
 * delivery_otp. Shared by admin.controller.js's rider detail and
 * adminCustomers.controller.js's customer detail so neither has to
 * `select("*")` on orders (which would leak the OTP) or duplicate this join.
 */
async function listOrdersForOwner(column, ownerId, limit = 200) {
  const rows = await db("orders")
    .leftJoin("restaurants", "restaurants.id", "orders.restaurant_id")
    .leftJoin("riders", "riders.id", "orders.rider_id")
    .where(`orders.${column}`, ownerId)
    .orderBy("orders.created_at", "desc")
    .limit(limit)
    .select(
      "orders.id", "orders.customer_id", "orders.restaurant_id", "orders.rider_id",
      "orders.status", "orders.payment_method", "orders.payment_status", "orders.grand_total", "orders.created_at",
      "orders.rider_payout",
      "restaurants.name as restaurant_name", "riders.name as rider_name"
    );

  const orderIds = rows.map((r) => r.id);
  const itemRows = orderIds.length
    ? await db("order_items").join("categories", "categories.id", "order_items.category_id").whereIn("order_items.order_id", orderIds).select("order_items.order_id", "categories.name as category_name")
    : [];
  const categoryNamesByOrder = {};
  const itemCountByOrder = {};
  for (const row of itemRows) {
    itemCountByOrder[row.order_id] = (itemCountByOrder[row.order_id] || 0) + 1;
    (categoryNamesByOrder[row.order_id] ||= new Set()).add(row.category_name);
  }
  return rows.map((r) => ({ ...r, rider_payout: r.rider_payout == null ? null : Number(r.rider_payout), category_names: [...(categoryNamesByOrder[r.id] || [])], item_count: itemCountByOrder[r.id] || 0 }));
}

/**
 * POST /admin/orders/:id/cancel  body: { reason? }
 * Admin override — cancellable at any status before delivered/cancelled,
 * bypassing the customer's own buffer-window rule (that's a customer-UX
 * limit, not a platform one). Refunds to the customer's wallet if already
 * paid, same as every other cancellation path.
 */
async function cancelOrder(req, res) {
  const { id } = req.params;
  const { reason } = req.body || {};
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (["delivered", "cancelled"].includes(order.status)) {
    return res.status(409).json({ error: `Order is already ${order.status}` });
  }

  await db.transaction(async (trx) => {
    await trx("orders").where({ id }).update({
      status: "cancelled",
      cancelled_at: new Date(),
      cancel_reason: reason || null,
      cancelled_by: "admin",
    });
    if (order.payment_status === "paid") {
      await refunds.recordRefund(order, Number(order.grand_total), "admin_cancel", trx, reason ? `Admin cancellation: ${reason}` : "Admin cancellation");
      await trx("orders").where({ id }).update({ payment_status: "refunded" });
    }
    await trx("coupon_redemptions").where({ order_id: id }).delete();
  });

  res.json({ order: scrubDeliveryOtp(await db("orders").where({ id }).first(), "admin") });
}

/**
 * POST /admin/orders/:id/reassign-rider  body: { rider_id }
 * Manual override for when the auto-assigned rider can't continue. Only
 * while the order is actively out for delivery; the new rider must be active.
 */
async function reassignRider(req, res) {
  const { id } = req.params;
  const { rider_id } = req.body || {};
  if (!rider_id) return res.status(400).json({ error: "rider_id is required" });

  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (!["accepted", "picked_up", "on_the_way"].includes(order.status)) {
    return res.status(409).json({ error: `Cannot reassign a rider for an order in status '${order.status}'` });
  }

  const rider = await db("riders").where({ id: rider_id }).first();
  if (!rider) return res.status(404).json({ error: "Rider not found" });
  if (rider.status !== "active") return res.status(400).json({ error: "Rider must be active to be assigned" });
  if (!partnerMeetsDocuments(rider)) {
    return res.status(400).json({ error: "This rider's documents aren't approved yet (or have expired)", code: "documents_required" });
  }

  // A different rider: their alarm clock starts from zero, and they are told (the old rider's alert stops, since it follows rider_id).
  await db("orders").where({ id }).update({ rider_id, rider_notified_at: null, rider_acknowledged_at: null, rider_reminders_sent: 0, rider_last_reminder_at: null });
  notifyLater(() => orderPush.riderAssigned(Number(id)));
  res.json({ order: scrubDeliveryOtp(await db("orders").where({ id }).first(), "admin") });
}

/**
 * POST /admin/orders/:id/mark-delivered  body: { reason (5-300 chars), cod_amount_collected? }   super_admin + ops
 * "Mark delivered (OTP issue)": for when the customer cannot give the rider the delivery code. Runs exactly the rider's markDelivered
 * transaction (shared completeDelivery: delivered_at, COD paid + rider COD ledger debit, frozen rider payout, delivered push, waiting-order
 * dispatch) minus the OTP check, and records who/why/when. Only from picked_up / on_the_way with a rider assigned. COD needs
 * cod_amount_collected equal to grand_total (same 400s as the rider endpoint); online orders ignore it. Never hand-edit order status in the DB.
 */
async function markDelivered(req, res) {
  const { id } = req.params;
  const { reason, cod_amount_collected } = req.body || {};
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  if (cleanReason.length < 5 || cleanReason.length > 300) {
    return res.status(400).json({ error: "reason is required (5 to 300 characters)", code: "reason_required" });
  }

  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (!["picked_up", "on_the_way"].includes(order.status)) {
    return res.status(409).json({ error: `Only an order that is picked up or on the way can be marked delivered (this one is '${order.status}')` });
  }
  if (!order.rider_id) return res.status(409).json({ error: "This order has no rider assigned" });

  const codError = codAmountError(order, cod_amount_collected);
  if (codError) return res.status(400).json({ error: codError });

  await completeDelivery(order, { cod_amount_collected, override: { adminId: req.auth.id, reason: cleanReason } });
  res.json({ message: "Marked delivered", order: scrubDeliveryOtp(await db("orders").where({ id }).first(), "admin"), delivered_override: await deliveredOverride(id) });
}

/** { by_admin_id, by_admin_name, reason, at } when an admin forced the delivery, else null. */
async function deliveredOverride(orderId) {
  const row = await db("orders")
    .leftJoin("admins", "admins.id", "orders.delivered_override_by_admin_id")
    .where("orders.id", orderId)
    .first("orders.delivered_override_at", "orders.delivered_override_reason", "orders.delivered_override_by_admin_id", "admins.name as admin_name");
  if (!row || !row.delivered_override_at) return null;
  return { by_admin_id: row.delivered_override_by_admin_id, by_admin_name: row.admin_name || null, reason: row.delivered_override_reason, at: row.delivered_override_at };
}

module.exports = { listOrders, getOrder, cancelOrder, reassignRider, markDelivered, refundToSource, listOrdersForOwner };
