const crypto = require("crypto");
const { portionLabel, presentLinePortion } = require("../utils/portion");
const { effectivePrice } = require("../utils/pricing");
const riderPay = require("../services/riderPay.service");
const shipping = require("../services/shippingRules.service");
const restaurantPayable = require("../services/restaurantPayable.service");
const adminWebPush = require("../services/adminWebPush.service");
const liveTracking = require("../services/liveTracking.service");
const refunds = require("../services/refunds.service");
const sourceRefunds = require("../services/sourceRefunds.service");
const { stripInternalOrderFields, stripInternalLineFields } = require("../utils/orderPrivacy");
const db = require("../config/db");
const routing = require("../services/routing.service");
const commission = require("../services/commission.service");
const payment = require("../services/payment.service");
const { isUnpaidOnline, UNPAID_REASON } = require("../services/unpaidOrders.service");
const { recordCapturedPayment } = require("./razorpayWebhook.controller");
const wallet = require("../services/wallet.service");
const { computeTax } = require("../services/tax.service");
const couponService = require("../services/coupon.service");
const invoice = require("../services/invoice.service");
const { haversineDistanceKm } = require("../utils/geo");
const { notifyLater } = require("../services/push.service");
const orderPush = require("../services/orderNotifications.service");
const riderDispatch = require("../services/riderDispatch.service");
const riderArrival = require("../services/riderArrival.service");
const routeDistance = require("../services/routeDistance.service");
const customerDetails = require("../services/customerDetails.service");
const kitchenStaff = require("../services/restaurantStaff.service");
const { closedMessage } = require("../utils/serviceHours");

const MIN_ORDER_VALUE = 50;
// How long after placing an order a customer can still cancel it for free —
// see CLAUDE.md's cancellation policy note (2026-09-18: this buffer rule
// replaces the earlier "blocked only after Start Preparing" rule; the 60s
// value was confirmed by the user on 2026-09-21).
const CANCEL_BUFFER_SECONDS = Number(process.env.ORDER_CANCEL_BUFFER_SECONDS) || 60;

/**
 * When the customer's cancel window closes (ISO), so the app can drive its
 * countdown from the server. null once the order can no longer be cancelled
 * (restaurant accepted, cancelled, delivered...) — matches cancelOrder's
 * rule of "still `placed` AND within the buffer". A timestamp in the past
 * for a still-`placed` order just means the window has lapsed.
 */
function cancellableUntil(order) {
  if (order.status !== "placed") return null;
  return new Date(new Date(order.created_at).getTime() + CANCEL_BUFFER_SECONDS * 1000).toISOString();
}

const withCancelInfo = (order) => stripInternalOrderFields({ ...order, cancellable_until: cancellableUntil(order) });

// 4-digit code shown to the customer and read aloud to the rider at drop-off —
// see the "delivery_otp" column/migration and markDelivered below.
function generateDeliveryOtp() {
  return String(crypto.randomInt(0, 10000)).padStart(4, "0");
}

/**
 * The delivery code is how the customer proves to the rider it's really
 * their order — it must never reach a restaurant, rider, or admin view of the
 * same order (they're the ones who have to ask the customer for it).
 */
/**
 * What a rider earns for a delivery is between Fengle and that rider: customers and
 * restaurants never see the payout, its breakdown or the config row behind it.
 * Riders (their own orders) and admins do.
 */
function scrubRiderPay(orderFields, requesterType) {
  if (requesterType === "rider" || requesterType === "admin") {
    const { rider_payout_breakdown, ...rest } = orderFields;
    return { ...rest, rider_payout: rest.rider_payout == null ? null : Number(rest.rider_payout), rider_payout_breakdown: riderPay.parseBreakdown(rider_payout_breakdown) };
  }
  const { rider_payout, rider_payout_breakdown, rider_pay_config_id, estimated_rider_payout, ...rest } = orderFields;
  return rest;
}

function scrubDeliveryOtp(orderFields, requesterType) {
  if (requesterType === "customer") return orderFields;
  const { delivery_otp, ...rest } = orderFields;
  return rest;
}

/**
 * Server-side enforcement of the "resolve your last kitchen rating before
 * ordering again" gate — the client-side prompt is just UX, this is the
 * real check. A delivered order with no restaurant_rating AND not skipped
 * blocks every new POST /orders (and reorder) until rate-restaurant or
 * skip-restaurant-rating is called for it.
 */
async function findPendingRatingGateOrderId(customerId) {
  const blocking = await db("orders")
    .where({ customer_id: customerId, status: "delivered" })
    .whereNull("restaurant_rating")
    .andWhere("restaurant_rating_skipped", false)
    .orderBy("delivered_at", "asc")
    .first();
  return blocking ? blocking.id : null;
}

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------

/**
 * POST /orders
 * body: { items: [{item_id, quantity}], delivery_lat, delivery_lng, delivery_address, payment_method }
 *
 * Handles single-category orders, clubbed orders (2 categories, same
 * restaurant), and the clubbed-cart fallback split (Section 4, point 5) when
 * no single restaurant can fulfil both categories together.
 */
async function placeOrder(req, res) {
  const customerId = req.auth.id;
  const { items, delivery_lat, delivery_lng, delivery_address, payment_method, coupon_code } = req.body;

  // Admin-blocked customers can still be holding a valid (not-yet-expired)
  // token, so the login gate alone isn't enough — check again at the point
  // that actually costs the platform money.
  const customer = await db("users").where({ id: customerId }).first();
  if (!customer || customer.status === "blocked") {
    return res.status(403).json({ error: "Your account has been suspended. Contact support." });
  }

  const pendingRatingOrderId = await findPendingRatingGateOrderId(customerId);
  if (pendingRatingOrderId) {
    return res.status(403).json({
      error: "Please rate or skip rating your last kitchen before placing a new order",
      blocking_order_id: pendingRatingOrderId,
    });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "items array is required" });
  }
  if (delivery_lat == null || delivery_lng == null || !delivery_address) {
    return res.status(400).json({ error: "delivery_lat, delivery_lng and delivery_address are required" });
  }
  const details = customerDetails.validateInput(req.body); // optional flat/building, landmark and delivery instructions (older apps send none)
  if (details.error) return res.status(400).json({ error: details.error });
  if (!["upi", "card", "netbanking", "cod", "wallet"].includes(payment_method)) {
    return res.status(400).json({ error: "Invalid payment_method" });
  }
  if (["upi", "card", "netbanking"].includes(payment_method) && !payment.onlinePaymentsEnabledFor(req)) {
    return res.status(409).json({ error: `Online payment isn’t available right now. ${payment.onlinePaymentsMessage()}. Or choose Cash on delivery or Fengle credits.` });
  }

  // Resolve items -> category + price (never trust client-supplied prices)
  const itemIds = items.map((i) => i.item_id);
  const itemRows = await db("items").whereIn("id", itemIds).andWhere({ is_active: true });
  if (itemRows.length !== itemIds.length) {
    return res.status(400).json({ error: "One or more items are invalid or inactive" });
  }
  const itemById = Object.fromEntries(itemRows.map((r) => [r.id, r]));

  const cartItems = items.map((i) => ({
    itemId: i.item_id,
    categoryId: itemById[i.item_id].category_id,
    name: itemById[i.item_id].name, // snapshotted onto order_items so later renames don't rewrite history
    portionValue: itemById[i.item_id].quantity_value, // same for the portion ("3 pc")
    portionUnit: itemById[i.item_id].quantity_unit,
    quantity: i.quantity,
    unitPrice: effectivePrice(itemById[i.item_id]), // the offer price while an offer is in force
    listPrice: Number(itemById[i.item_id].price), // snapshotted so a discounted line can still show its strike-through
  }));

  const categoryIds = [...new Set(cartItems.map((i) => i.categoryId))];
  if (categoryIds.length > 2) {
    return res.status(400).json({ error: "An order can include at most 2 categories (clubbed orders only)" });
  }

  const itemTotal = cartItems.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0);
  if (itemTotal < MIN_ORDER_VALUE) {
    return res.status(400).json({ error: `Minimum order value is ₹${MIN_ORDER_VALUE}` });
  }

  const routingInput = {
    items: cartItems.map((i) => ({ itemId: i.itemId, categoryId: i.categoryId })),
    customerLat: Number(delivery_lat),
    customerLng: Number(delivery_lng),
  };

  const { match, cascadeAttempts } = await routing.findRestaurantForCart(routingInput);

  // A single-category cart nobody open can take: say "closed, opens at X" if the only reason is service hours.
  if (!match && categoryIds.length < 2) return respondNoKitchen(res, routingInput);

  // Nobody online to deliver at all: refuse BEFORE anything is created or charged (COD, wallet and online alike). All riders merely
  // busy is fine — the order waits and goes to the first rider who frees up (riderDispatch.assignWaitingOrders).
  if (!(await riderDispatch.hasOnlineRider())) {
    return res.status(409).json({ code: "no_riders_online", error: riderDispatch.NO_RIDERS_MESSAGE });
  }

  if (match) {
    const { order, couponError } = await createOrderForRestaurant({
      customerId, restaurant: match.restaurant,
      cartItems, deliveryLat: delivery_lat, deliveryLng: delivery_lng,
      deliveryAddress: delivery_address, paymentMethod: payment_method, deliveryDetails: details.value,
      isClubbed: categoryIds.length === 2, cascadeAttempts, couponCode: coupon_code,
    });
    const result = await withPaymentOrder(order, payment_method);
    if (result.error) return res.status(result.status).json({ error: result.error });
    announceNewOrder(result.order);
    const responseOrder = { ...withCancelInfo(result.order), ...customerDetails.forCustomer(result.order), ...customerDetails.noteOf(result.order) }; // the customer gets their own delivery details back
    if (couponError) responseOrder.couponError = couponError; // order still placed — an invalid code just doesn't discount it
    return res.status(201).json({ ...result, order: responseOrder });
  }

  // No single restaurant could fulfil the full (possibly clubbed) cart. A
  // coupon (if any) is deliberately NOT applied to a clubbed fallback split —
  // there's no single obvious order to attach one discount to, and this path
  // is already a rare edge case (see CLAUDE.md).
  if (categoryIds.length === 2) {
    const orders = await attemptClubbedFallbackSplit({
      customerId, cartItems, categoryIds, routingInput,
      deliveryLat: delivery_lat, deliveryLng: delivery_lng, deliveryAddress: delivery_address, paymentMethod: payment_method, deliveryDetails: details.value,
    });
    if (orders) {
      const results = [];
      for (const o of orders) {
        const result = await withPaymentOrder(o, payment_method);
        if (result.error) {
          // Don't leave the customer charged for only one half of the pair.
          await Promise.all(results.map((r) => reverseWalletPaymentIfAny(r, payment_method)));
          return res.status(result.status).json({ error: result.error });
        }
        results.push(result);
      }
      results.forEach((r) => announceNewOrder(r.order));
      return res.status(201).json({
        message: coupon_code
          ? "These items are being sent as two separate orders since no single kitchen could prepare both. The coupon could not be applied to a split order."
          : "These items are being sent as two separate orders since no single kitchen could prepare both.",
        orders: results.map((r) => ({ ...r, order: { ...withCancelInfo(r.order), ...customerDetails.forCustomer(r.order), ...customerDetails.noteOf(r.order) } })),
      });
    }
  }

  return respondNoKitchen(res, routingInput);
}

/**
 * 409 for a cart no open kitchen can take. If a fully-stocked kitchen is in range but closed, it's `kitchen_closed` with the
 * earliest `opens_at` ("HH:MM", IST); otherwise the generic "no restaurant" message.
 */
async function respondNoKitchen(res, routingInput) {
  const closed = await routing.findClosedMatch(routingInput);
  if (closed) return res.status(409).json({ code: "kitchen_closed", opens_at: closed.opens_at, error: closedMessage(closed.opens_at) });
  return res.status(409).json({ error: "No restaurant is currently able to fulfil this order. Please try again shortly." });
}

/**
 * Section 4, point 5: if no single restaurant can serve a clubbed cart, fall
 * back to two separate single-category orders, each independently routed.
 * Returns null (not partial results) if either half can't be fulfilled —
 * caller treats that as a full failure rather than silently dropping items.
 */
async function attemptClubbedFallbackSplit({ customerId, cartItems, categoryIds, routingInput, deliveryLat, deliveryLng, deliveryAddress, paymentMethod, deliveryDetails }) {
  const [catA, catB] = categoryIds;
  const itemsA = cartItems.filter((i) => i.categoryId === catA);
  const itemsB = cartItems.filter((i) => i.categoryId === catB);

  const [resultA, resultB] = await Promise.all([
    routing.findRestaurantForCart({ items: itemsA.map((i) => ({ itemId: i.itemId, categoryId: i.categoryId })), customerLat: routingInput.customerLat, customerLng: routingInput.customerLng }),
    routing.findRestaurantForCart({ items: itemsB.map((i) => ({ itemId: i.itemId, categoryId: i.categoryId })), customerLat: routingInput.customerLat, customerLng: routingInput.customerLng }),
  ]);

  if (!resultA.match || !resultB.match) return null;

  const { order: orderA } = await createOrderForRestaurant({
    customerId, restaurant: resultA.match.restaurant,
    cartItems: itemsA, deliveryLat, deliveryLng, deliveryAddress, paymentMethod, deliveryDetails,
    isClubbed: false, cascadeAttempts: resultA.cascadeAttempts,
  });
  const { order: orderB } = await createOrderForRestaurant({
    customerId, restaurant: resultB.match.restaurant,
    cartItems: itemsB, deliveryLat, deliveryLng, deliveryAddress, paymentMethod, deliveryDetails,
    isClubbed: false, cascadeAttempts: resultB.cascadeAttempts,
  });

  return [orderA, orderB];
}

/**
 * Creates one order + its order_items rows for a matched restaurant, inside a
 * transaction. Returns { order, couponError } — couponError is set (and the
 * order still goes through, un-discounted) when couponCode was given but
 * turned out invalid/ineligible/expired/over its usage limit; never thrown.
 */
async function createOrderForRestaurant({ customerId, restaurant, cartItems, deliveryLat, deliveryLng, deliveryAddress, paymentMethod, deliveryDetails, isClubbed, cascadeAttempts, couponCode }) {
  // ONE road distance for this order (kitchen -> drop-off), measured before the transaction (it may call the Routes API) and stored on the order:
  // the customer fee below, the rider's pay and the rider alert all use it. The cache makes it the same number the cart quote showed.
  const route = await routeDistance.between({ lat: restaurant.lat, lng: restaurant.lng }, { lat: Number(deliveryLat), lng: Number(deliveryLng) });
  return db.transaction(async (trx) => {
    const itemTotal = cartItems.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0);
    const feeResult = await shipping.customerFee({
      distanceKm: route.distance_km, restaurant, orderValue: itemTotal, at: new Date(), dropoff: { lat: Number(deliveryLat), lng: Number(deliveryLng) }, conn: trx,
    });
    const deliveryFee = feeResult.fee;
    const commissionAmount = commission.computeCommission(itemTotal, restaurant); // unaffected by any coupon — platform-funded, not a restaurant cost
    const { cgstAmount, sgstAmount } = computeTax(itemTotal); // computed on the full, pre-discount item_total

    let appliedCoupon = null;
    let couponDiscount = 0;
    let couponError = null;
    if (couponCode) {
      const result = await couponService.validateCoupon({ code: couponCode, customerId, itemTotal, trx });
      if (result.error) couponError = result.error;
      else {
        appliedCoupon = result.coupon;
        couponDiscount = result.discount;
      }
    }

    const grandTotal = Number((itemTotal + deliveryFee + cgstAmount + sgstAmount - couponDiscount).toFixed(2));

    // What Fengle owes this kitchen: vendor cost x quantity per line, snapshotted now so a later cost
    // change never rewrites the order. Fengle bears coupons and dish offers, so neither reduces it.
    const vendorCosts = await restaurantPayable.getVendorCosts(trx, cartItems.map((i) => i.itemId), restaurant.id);
    const costedItems = cartItems.map((i) => ({ ...i, vendorCost: vendorCosts.get(i.itemId) ?? null, subtotal: Number((i.unitPrice * i.quantity).toFixed(2)) }));
    const { payable, estimated } = restaurantPayable.computePayable(
      costedItems.map((i) => ({ quantity: i.quantity, subtotal: i.subtotal, vendor_cost: i.vendorCost })), restaurant
    );

    const [orderId] = await trx("orders").insert({
      customer_id: customerId,
      restaurant_id: restaurant.id,
      status: "placed",
      is_clubbed: isClubbed,
      cascade_attempts: cascadeAttempts || 1,
      delivery_lat: deliveryLat,
      delivery_lng: deliveryLng,
      delivery_address: deliveryAddress,
      ...(deliveryDetails || {}), // delivery_building / delivery_landmark / delivery_instructions (null when not given)
      item_total: itemTotal,
      delivery_fee: deliveryFee,
      delivery_fee_breakdown: JSON.stringify(feeResult.breakdown),
      ...routeDistance.orderColumns(route),
      commission_amount: commissionAmount, // legacy: no longer drives anything, kept so older reports still read
      restaurant_payable: payable,
      payable_estimated: estimated,
      cgst_amount: cgstAmount,
      sgst_amount: sgstAmount,
      coupon_id: appliedCoupon ? appliedCoupon.id : null,
      coupon_code: appliedCoupon ? appliedCoupon.code : null,
      coupon_discount_amount: couponDiscount,
      grand_total: grandTotal,
      payment_method: paymentMethod,
      payment_status: "pending",
      delivery_otp: generateDeliveryOtp(),
    });

    if (appliedCoupon) {
      await trx("coupon_redemptions").insert({
        coupon_id: appliedCoupon.id,
        user_id: customerId,
        order_id: orderId,
        discount_amount: couponDiscount,
        redeemed_at: trx.fn.now(),
      });
    }

    await trx("order_items").insert(
      costedItems.map((i) => ({
        order_id: orderId,
        item_id: i.itemId,
        item_name: i.name,
        portion_value: i.portionValue ?? null,
        portion_unit: i.portionUnit ?? null,
        category_id: i.categoryId,
        quantity: i.quantity,
        unit_price: i.unitPrice,
        list_price: i.listPrice ?? null,
        vendor_cost: i.vendorCost,
        subtotal: i.subtotal,
      }))
    );

    const order = await trx("orders").where({ id: orderId }).first();
    return { order, couponError };
  });
}

/**
 * Returns either { order, payment } on success or { error, status } on
 * failure — callers check `.error` rather than relying on a throw, matching
 * every other controller's style (Express 4 here doesn't auto-catch async
 * rejections into the error middleware).
 */
async function withPaymentOrder(order, paymentMethod) {
  if (paymentMethod === "cod") {
    // No upfront payment gateway step for COD — restaurant sees it immediately.
    return { order, payment: null };
  }

  if (paymentMethod === "wallet") {
    // Fengle credits: paid in full from the customer's wallet balance at
    // placement, no gateway involved (mirrors COD's "no gateway" shape, but
    // debits immediately since credits are our own liability, not cash).
    const balance = await wallet.getBalance("customer", order.customer_id);
    if (balance < Number(order.grand_total)) {
      await db("orders").where({ id: order.id }).update({ status: "cancelled", cancelled_at: new Date() });
      return {
        error: `Insufficient Fengle credits (₹${balance.toFixed(2)} available, ₹${order.grand_total} required) for this order`,
        status: 402,
      };
    }

    await wallet.recordEntry({
      ownerType: "customer",
      ownerId: order.customer_id,
      entryType: "debit",
      amount: Number(order.grand_total),
      reason: "order_payment",
      relatedOrderId: order.id,
      notes: `Paid via Fengle credits for order #${order.id}`,
    });
    await db("orders").where({ id: order.id }).update({ payment_status: "paid" });
    const updated = await db("orders").where({ id: order.id }).first();
    return { order: updated, payment: null };
  }

  const paymentOrder = await payment.createPaymentOrder(order.grand_total, order.id);
  await db("orders").where({ id: order.id }).update({ razorpay_order_id: paymentOrder.id });
  return { order, payment: paymentOrder };
}

// A kitchen only sees paid or COD orders, so an online-payment order is
// announced to it later, from confirmPayment.
function notifyRestaurantIfVisible(order) {
  if (orderPush.isVisibleToRestaurant(order)) notifyLater(() => orderPush.newOrderForRestaurant(order.id));
}

// A brand-new order (placement only, never a re-route): the kitchen if it can already see it, and the admins' browser push. Online orders announce
// themselves later, from the single paid transition (confirmPayment / webhook / dev card stub).
function announceNewOrder(order) {
  notifyRestaurantIfVisible(order);
  if (orderPush.isVisibleToRestaurant(order)) adminWebPush.notifyNewOrder(order.id);
}

/**
 * Undoes a successful wallet debit for one order in a clubbed-fallback split
 * when its sibling order's payment fails — keeps the pair atomic from the
 * customer's point of view (never charged for only half a clubbed cart).
 */
async function reverseWalletPaymentIfAny(result, paymentMethod) {
  if (paymentMethod !== "wallet" || result.error) return;
  await wallet.recordEntry({
    ownerType: "customer",
    ownerId: result.order.customer_id,
    entryType: "credit",
    amount: Number(result.order.grand_total),
    reason: "manual_adjustment",
    relatedOrderId: result.order.id,
    notes: `Reversed: paired clubbed-split order failed payment (order #${result.order.id})`,
  });
  await db("orders").where({ id: result.order.id }).update({ status: "cancelled", cancelled_at: new Date(), payment_status: "refunded" });
}

/**
 * POST /orders/:id/confirm-payment
 * body: { razorpay_payment_id, razorpay_signature }
 */
async function confirmPayment(req, res) {
  const { id } = req.params;
  const { razorpay_payment_id, razorpay_signature } = req.body;

  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.customer_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your order" });

  const valid = payment.verifyPaymentSignature({
    razorpayOrderId: order.razorpay_order_id,
    razorpayPaymentId: razorpay_payment_id,
    razorpaySignature: razorpay_signature,
  });
  if (!valid) return res.status(400).json({ error: "Payment verification failed" });

  // The order was cancelled before the money arrived (the unpaid-order timeout, or the customer backing out): the payment can no
  // longer buy an order, so it goes back as Fengle credits — the same late-capture path the webhook uses.
  if (order.status === "cancelled") {
    await recordCapturedPayment(order.razorpay_order_id, razorpay_payment_id);
    return res.status(409).json({
      code: "order_expired",
      payment_status: "refunded",
      error: `This order had already been cancelled, so your payment of ₹${Number(order.grand_total).toFixed(2)} has been returned to your Fengle credits.`,
    });
  }

  // Conditional on still being unpaid — guards against racing the Razorpay
  // webhook (POST /payments/razorpay/webhook), which can resolve the same
  // payment from the other side. Without this, an unconditional update could
  // overwrite "refunded" (the webhook's outcome when the money arrives after
  // the order was already cancelled) back to "paid", corrupting the record
  // even though the customer was already credited via wallet refund.
  const changed = await db("orders")
    .where({ id })
    .whereIn("payment_status", ["pending", "failed"])
    .update({ payment_status: "paid", razorpay_payment_id });

  // Paid now, so the kitchen can see it. Skip if the webhook already handled
  // it (not `changed`) or the order isn't `placed` (e.g. cancelled+refunded).
  if (changed && order.status === "placed") {
    notifyLater(() => orderPush.newOrderForRestaurant(order.id));
    adminWebPush.notifyNewOrder(order.id); // now a real order: tell the admins (once: only the call that flipped it to paid gets here)
  }

  const finalStatus = await db("orders").where({ id }).select("payment_status").first();
  res.json({ message: "Payment confirmed", payment_status: finalStatus.payment_status });
}

// ---------------------------------------------------------------------------
// Restaurant actions
// ---------------------------------------------------------------------------

/**
 * POST /orders/:id/accept
 * body: { unavailable_item_ids?: number[] }
 *
 * Supports partial unavailability at accept-time (Section 4): restaurant can
 * accept while flagging specific items it can no longer fulfil. Those items
 * are dropped, the bill is adjusted, and the difference is refunded to the
 * customer's wallet — rather than cascading part of a clubbed order elsewhere.
 */
async function acceptOrder(req, res) {
  const { id } = req.params;
  const { unavailable_item_ids = [] } = req.body;
  const restaurantId = req.auth.id;

  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.restaurant_id) !== Number(restaurantId)) return res.status(403).json({ error: "Not your order" });
  if (order.status !== "placed") return res.status(409).json({ error: `Cannot accept an order in status '${order.status}'` });

  let refundAmount = 0;
  await db.transaction(async (trx) => {

    if (unavailable_item_ids.length > 0) {
      const orderItems = await trx("order_items").where({ order_id: id }).whereIn("item_id", unavailable_item_ids);
      const droppedSubtotal = orderItems.reduce((sum, oi) => sum + Number(oi.subtotal), 0);

      await trx("order_items").where({ order_id: id }).whereIn("item_id", unavailable_item_ids)
        .update({ status: "dropped_unavailable" });

      // Recompute tax from the new item_total rather than subtracting a
      // proportional slice — keeps CGST/SGST always consistent with the
      // taxable value actually left on the bill.
      const newItemTotal = Number(order.item_total) - droppedSubtotal;
      const { cgstAmount, sgstAmount } = computeTax(newItemTotal);
      const newGrandTotal = Number((newItemTotal + Number(order.delivery_fee) + cgstAmount + sgstAmount - Number(order.coupon_discount_amount || 0)).toFixed(2));
      refundAmount = Number((Number(order.grand_total) - newGrandTotal).toFixed(2));

      await trx("orders").where({ id }).update({
        item_total: newItemTotal,
        cgst_amount: cgstAmount,
        sgst_amount: sgstAmount,
        grand_total: newGrandTotal,
        status: "accepted",
        accepted_at: new Date(),
      });
      await restaurantPayable.recomputeForOrder(trx, id); // dropped lines no longer count toward what the kitchen is owed
    } else {
      await trx("orders").where({ id }).update({ status: "accepted", accepted_at: new Date() });
    }

    if (refundAmount > 0 && order.payment_status === "paid") {
      await refunds.recordRefund(order, refundAmount, "dropped_items", trx);
    }
  });

  await markKitchenAcknowledged(id, "accept"); // accepting is also a response: it silences the alarm and stamps the reaction time
  await kitchenStaff.logAction(req.auth, id, "accepted"); // who at the kitchen did it (admin audit)
  await autoAssignRider(id);
  notifyLater(() => orderPush.orderAccepted(id, order.payment_status === "paid" ? refundAmount : 0));

  const updated = await db("orders").where({ id }).first();
  res.json({ order: stripInternalOrderFields(updated) });
}

/** Stamps the kitchen's first reaction to an order (server clock). A no-op if it already reacted: the first reaction stands. */
async function markKitchenAcknowledged(orderId, by, conn = db) {
  await conn("orders").where({ id: orderId }).whereNull("kitchen_acknowledged_at").update({ kitchen_acknowledged_at: new Date(), kitchen_acknowledged_by: by });
}

/**
 * POST /orders/:id/acknowledge — "the kitchen has seen it and silenced the alarm" (the app's Stop alarm). Accept / reject still
 * decide the order. Only the order's CURRENT kitchen, and only once the order is visible to it (paid or COD), else 404.
 * Idempotent: a second call changes nothing, and an already-accepted order is not an error. 200 { order }.
 */
async function acknowledgeOrder(req, res) {
  const id = Number(req.params.id);
  const order = Number.isInteger(id) ? await db("orders").where({ id, restaurant_id: req.auth.id }).first() : null;
  if (!order || !orderPush.isVisibleToRestaurant(order)) return res.status(404).json({ error: "Order not found" });
  await markKitchenAcknowledged(id, "alert");
  await kitchenStaff.logAction(req.auth, id, "acknowledged");
  res.json({ order: stripInternalOrderFields(await db("orders").where({ id }).first()) });
}

/**
 * POST /orders/:id/start-preparing — explicit trigger that closes the
 * cancellation window (CLAUDE.md: "not a timer guess").
 */
async function startPreparing(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.restaurant_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your order" });
  if (order.status !== "accepted") return res.status(409).json({ error: "Order must be accepted before preparation can start" });

  await db("orders").where({ id }).update({ preparation_started_at: new Date() });
  await kitchenStaff.logAction(req.auth, id, "started_preparing");
  res.json({ message: "Preparation started" });
}

/**
 * POST /orders/:id/mark-ready — the restaurant's "Mark ready" button: food is
 * ready for the rider to collect. A signal only (sets ready_at) — it doesn't
 * change `status` and rider pickup isn't blocked on it. Idempotent: calling it
 * again keeps the original timestamp.
 */
async function markReady(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.restaurant_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your order" });
  if (order.status !== "accepted") return res.status(409).json({ error: "Order must be accepted (and not yet picked up) to be marked ready" });

  if (!order.ready_at) {
    await db("orders").where({ id }).update({ ready_at: new Date() });
    await kitchenStaff.logAction(req.auth, id, "ready");
  }
  // Re-read so the response is exactly what's stored (TIMESTAMP columns keep
  // whole seconds) — otherwise the first call and every later one would differ.
  const { ready_at } = await db("orders").where({ id }).select("ready_at").first();
  res.json({ message: "Marked ready", ready_at: new Date(ready_at).toISOString() });
}

/**
 * POST /orders/:id/reject — auto-cascades to the next candidate restaurant.
 * If none remain within range, the order is cancelled and (if paid) refunded.
 */
async function rejectOrder(req, res) {
  const { id } = req.params;
  const restaurantId = req.auth.id;

  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.restaurant_id) !== Number(restaurantId)) return res.status(403).json({ error: "Not your order" });
  if (order.status !== "placed") return res.status(409).json({ error: `Cannot reject an order in status '${order.status}'` });

  const orderItems = await db("order_items").where({ order_id: id });
  const routingInput = {
    items: orderItems.map((oi) => ({ itemId: oi.item_id, categoryId: oi.category_id })),
    customerLat: Number(order.delivery_lat),
    customerLng: Number(order.delivery_lng),
  };

  const { allCandidates } = await routing.findRestaurantForCart(routingInput);
  const nextCandidate = allCandidates.find((c) => c.missingItemIds.length === 0 && c.restaurant.id !== Number(restaurantId));

  if (nextCandidate) {
    const commissionAmount = commission.computeCommission(Number(order.item_total), nextCandidate.restaurant);
    // Re-priced for the new kitchen, but at the ORDER'S placement time so a reassignment can't flip a time-of-day surcharge.
    // The new kitchen is somewhere else: measure its road distance to the drop-off and store it with the new fee.
    const nextRoute = await routeDistance.between({ lat: nextCandidate.restaurant.lat, lng: nextCandidate.restaurant.lng }, { lat: Number(order.delivery_lat), lng: Number(order.delivery_lng) });
    const feeResult = await shipping.customerFee({
      distanceKm: nextRoute.distance_km, restaurant: nextCandidate.restaurant, orderValue: Number(order.item_total), at: new Date(order.created_at),
      dropoff: { lat: Number(order.delivery_lat), lng: Number(order.delivery_lng) },
    });
    const deliveryFee = feeResult.fee;
    await db("orders").where({ id }).update({
      restaurant_id: nextCandidate.restaurant.id,
      commission_amount: commissionAmount,
      delivery_fee: deliveryFee,
      delivery_fee_breakdown: JSON.stringify(feeResult.breakdown),
      ...routeDistance.orderColumns(nextRoute),
      grand_total: Number((Number(order.item_total) + deliveryFee + Number(order.cgst_amount) + Number(order.sgst_amount) - Number(order.coupon_discount_amount || 0)).toFixed(2)),
      cascade_attempts: (order.cascade_attempts || 1) + 1,
      status: "placed", // re-enters the queue for the new restaurant
      // A different kitchen now: its alarm clock starts from zero (newOrderForRestaurant stamps kitchen_notified_at below).
      kitchen_notified_at: null, kitchen_acknowledged_at: null, kitchen_acknowledged_by: null, kitchen_reminders_sent: 0, kitchen_last_reminder_at: null,
    });
    // Another kitchen now: its own prices apply, so the vendor-cost snapshot on the lines is re-taken from the new kitchen
    // (its per-kitchen price, else the dish default) and the payable recomputed. Only ever while the order is still 'placed'.
    await restaurantPayable.repriceForKitchen(db, id, nextCandidate.restaurant.id);
    notifyRestaurantIfVisible(order);
    await kitchenStaff.logAction(req.auth, id, "rejected");
    return res.json({ message: "Order reassigned to next available restaurant", reassigned: true });
  }

  // Nobody else can take it — cancel and refund if paid.
  await db.transaction(async (trx) => {
    await trx("orders").where({ id }).update({ status: "cancelled", cancelled_at: new Date() });
    await markKitchenAcknowledged(id, "reject", trx);
    if (order.payment_status === "paid") {
      await refunds.recordRefund(order, Number(order.grand_total), "no_kitchen", trx);
      await trx("orders").where({ id }).update({ payment_status: "refunded" });
    }
    await trx("coupon_redemptions").where({ order_id: id }).delete();
  });
  await kitchenStaff.logAction(req.auth, id, "rejected");
  notifyLater(() => orderPush.orderCancelledBySystem(id));
  res.json({ message: "No further restaurants available — order cancelled and refunded if paid", reassigned: false });
}

// ---------------------------------------------------------------------------
// Customer actions
// ---------------------------------------------------------------------------

/**
 * POST /orders/:id/cancel
 * Cancellable only within a short buffer window after placing, AND only
 * before the restaurant has accepted — the client-side countdown shown to
 * the customer is just UX, this is the actual source of truth. (Policy
 * updated 2026-09-18 — see CANCEL_BUFFER_SECONDS above and CLAUDE.md.)
 */
async function cancelOrder(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.customer_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your order" });

  const secondsSincePlaced = (Date.now() - new Date(order.created_at).getTime()) / 1000;
  if (order.status !== "placed") {
    return res.status(409).json({ error: "This order can no longer be cancelled — the restaurant has already accepted it" });
  }
  // An online-payment order that was never paid (the customer failed or backed out of the payment screen) can always be
  // cancelled: the 60 s window only protects orders the kitchen could already be looking at.
  const unpaidOnline = isUnpaidOnline(order);
  if (!unpaidOnline && secondsSincePlaced > CANCEL_BUFFER_SECONDS) {
    return res.status(409).json({ error: `The ${CANCEL_BUFFER_SECONDS}-second cancellation window has passed` });
  }

  const cancelled = await db.transaction(async (trx) => {
    const fields = { status: "cancelled", cancelled_at: new Date(), ...(unpaidOnline ? { cancelled_by: "customer", cancel_reason: UNPAID_REASON } : {}) };
    const q = trx("orders").where({ id });
    if (unpaidOnline) q.where({ status: "placed" }).whereIn("payment_status", ["pending", "failed"]); // a payment landing right now wins
    if (!(await q.update(fields))) return false;
    if (order.payment_status === "paid") {
      await refunds.recordRefund(order, Number(order.grand_total), "customer_cancel", trx);
      await trx("orders").where({ id }).update({ payment_status: "refunded" });
    }
    // A cancelled order never actually delivered its discount — voiding the
    // redemption (no-op if none exists) frees the coupon up for reuse rather
    // than silently burning one of the customer's uses on nothing.
    await trx("coupon_redemptions").where({ order_id: id }).delete();
    return true;
  });

  if (!cancelled) return res.status(409).json({ error: "Your payment was just received, so this order can no longer be cancelled." });
  res.json({ message: "Order cancelled" });
}

// ---------------------------------------------------------------------------
// Rider actions
// ---------------------------------------------------------------------------

/**
 * Called automatically right after a restaurant accepts (nearest available
 * rider), per the "Rider Auto-Assignment" rule. Exported so it's testable
 * and callable from acceptOrder or an admin override. If no rider is free the
 * order waits (rider_id null) and riderDispatch.assignWaitingOrders() hands it
 * to the next rider who comes online or frees up.
 */
async function autoAssignRider(orderId) {
  return riderDispatch.assignOne(orderId);
}

/** Stamps the assigned rider's first reaction to a delivery (server clock). A no-op if they already reacted. */
async function markRiderAcknowledged(orderId, conn = db) {
  await conn("orders").where({ id: orderId }).whereNull("rider_acknowledged_at").update({ rider_acknowledged_at: new Date() });
}

/**
 * POST /orders/:id/rider-acknowledge — the rider has seen the delivery alert ("View assignment") and the alarm can stop; picking the
 * order up is what actually takes it. Only the order's CURRENT rider, else 404. Idempotent. 200 { message }.
 */
async function acknowledgeAsRider(req, res) {
  const id = Number(req.params.id);
  const order = Number.isInteger(id) ? await db("orders").where({ id, rider_id: req.auth.id }).first("id") : null;
  if (!order) return res.status(404).json({ error: "Order not found" });
  await markRiderAcknowledged(id);
  res.json({ message: "Acknowledged" });
}

/**
 * POST /orders/:id/reached-restaurant and /reached-customer { lat?, lng?, accuracy_m?, manual? } - the rider's arrival button. See
 * riderArrival.service.js: server clock, GPS kept with its distance, recorded once (a repeat returns the stored values). Restaurant: never
 * blocked on distance. Customer: recorded automatically by location pings; this call works only from within the arrival radius (409
 * not_at_customer / location_required / location_not_accurate otherwise). Only the order's assigned rider (404 otherwise). Reaching the
 * restaurant also tells the kitchen.
 */
function reachedHandler(kind) {
  return async (req, res) => {
    const id = Number(req.params.id);
    const order = Number.isInteger(id) ? await db("orders").where({ id, rider_id: req.auth.id }).first() : null;
    if (!order) return res.status(404).json({ error: "Order not found" });
    const v = riderArrival.validate(req.body);
    if (v.error) return res.status(400).json({ error: v.error });
    const result = await riderArrival.record(order, kind, v.value);
    if (result.error) return res.status(result.status).json({ error: result.error, ...(result.code ? { code: result.code } : {}), ...(result.distance_m !== undefined ? { distance_m: result.distance_m } : {}) });
    if (!result.already_recorded && kind === "restaurant") {
      await markRiderAcknowledged(id); // arriving is also a response: it ends the alarm
      notifyLater(() => orderPush.riderArrived(id));
    }
    res.json({ arrival: result.arrival, already_recorded: result.already_recorded });
  };
}
const reachedRestaurant = reachedHandler("restaurant");
const reachedCustomer = reachedHandler("customer");

async function markPickedUp(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.rider_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your assigned delivery" });
  if (order.status !== "accepted") return res.status(409).json({ error: "Order must be accepted before pickup" });

  // One-time ETA estimate at pickup — does NOT continuously update (Section 5 / CLAUDE.md).
  const restaurant = await db("restaurants").where({ id: order.restaurant_id }).first();
  // From the road route's own duration when there is one (routeDistance); otherwise the old straight-line distance at an urban average.
  const route = await routeDistance.ensureForOrder(order, restaurant);
  const AVG_SPEED_KMPH = 20; // rough urban delivery average (used only when there is no road duration)
  const etaMinutes = route.duration_min != null
    ? Math.max(5, Math.round(route.duration_min))
    : Math.max(5, Math.round((haversineDistanceKm(Number(restaurant.lat), Number(restaurant.lng), Number(order.delivery_lat), Number(order.delivery_lng)) / AVG_SPEED_KMPH) * 60));

  await db("orders").where({ id }).update({ status: "picked_up", picked_up_at: new Date(), eta_minutes: etaMinutes });
  await markRiderAcknowledged(id); // picking it up is also a response
  notifyLater(() => orderPush.orderPickedUp(id));
  res.json({ message: "Marked picked up", eta_minutes: etaMinutes });
}

async function markOnTheWay(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.rider_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your assigned delivery" });
  if (order.status !== "picked_up") return res.status(409).json({ error: "Order must be picked up first" });

  await db("orders").where({ id }).update({ status: "on_the_way" });
  notifyLater(() => orderPush.orderOnTheWay(id));
  res.json({ message: "Marked on the way" });
}

/**
 * POST /orders/:id/delivered
 * body: { delivery_otp, cod_amount_collected? }
 * delivery_otp is REQUIRED and must match the code the customer was shown —
 * the rider only ever gets it by asking the customer in person (never from
 * any API response). cod_amount_collected is REQUIRED for COD orders
 * (CLAUDE.md: this confirmation is the trigger that creates the wallet_ledger
 * entry). Orders placed before the delivery_otp column existed have none
 * stored, so the code check is skipped for those rather than blocking them.
 */
async function markDelivered(req, res) {
  const { id } = req.params;
  const { cod_amount_collected, delivery_otp } = req.body;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.rider_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your assigned delivery" });
  if (order.status !== "on_the_way") return res.status(409).json({ error: "Order must be on the way first" });

  // The rider's own location has to have matched the customer's (recorded automatically by the location pings) before delivery can be confirmed.
  if (riderArrival.customerEnforced() && !order.reached_customer_at) {
    return res.status(409).json({ code: "not_at_customer", error: "You can confirm delivery only after you reach the customer's location. It is recorded automatically when you arrive; until then the order stays 'on the way'." });
  }

  if (order.delivery_otp && String(delivery_otp ?? "").trim() !== String(order.delivery_otp)) {
    return res.status(400).json({ error: "Incorrect delivery code. Please confirm the code with the customer before marking this delivered." });
  }

  const codError = codAmountError(order, cod_amount_collected);
  if (codError) return res.status(400).json({ error: codError });

  await completeDelivery(order, { cod_amount_collected });
  res.json({ message: "Marked delivered" });
}

/** For a COD order the collected amount is required and must equal the total; null when fine (online orders ignore it). */
function codAmountError(order, cod_amount_collected) {
  if (order.payment_method !== "cod") return null;
  if (cod_amount_collected == null) return "cod_amount_collected is required to mark a COD order delivered";
  if (Number(cod_amount_collected) !== Number(order.grand_total)) {
    return `Collected amount (₹${cod_amount_collected}) does not match order total (₹${order.grand_total}). Please verify with the customer before confirming.`;
  }
  return null;
}

/**
 * The ONE place an order becomes delivered: status, delivered_at, COD paid + the rider's COD ledger debit, the frozen rider payout, then
 * the delivered push and the waiting-order dispatch. The rider's OTP-checked markDelivered and the admin "mark delivered (OTP issue)"
 * override both call it, so they cannot drift. Callers validate first (status, rider, OTP, codAmountError). `override` (admin only) stamps
 * who did it and why on the order in the SAME transaction.
 */
async function completeDelivery(order, { cod_amount_collected, override = null } = {}) {
  const now = new Date();
  await db.transaction(async (trx) => {
    await trx("orders").where({ id: order.id }).update({
      status: "delivered",
      delivered_at: now,
      payment_status: order.payment_method === "cod" ? "paid" : order.payment_status,
      ...(override ? { delivered_override_by_admin_id: override.adminId, delivered_override_reason: override.reason, delivered_override_at: now } : {}),
    });

    if (order.payment_method === "cod") {
      await wallet.recordCodCollection(order.rider_id, order.id, Number(cod_amount_collected), trx);
    }

    // Freeze what the rider earns for this delivery under the rider pay config in force right now.
    await riderPay.recordPayoutOnDelivery(trx, order);
  });

  notifyLater(() => orderPush.orderDelivered(order.id));
  notifyLater(() => riderDispatch.assignWaitingOrdersSafe()); // this rider is free again: hand them the longest-waiting pickup
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * Pickup-kitchen name/address/coords for the requester's order view — the
 * business rule ("rider can see restaurant name/location, customer never
 * can") is enforced right here, not left to callers to remember. Restaurants
 * and admins get it too (never restricted for them); customers get {}.
 */
function restaurantContactFields(requesterType, restaurant) {
  if (requesterType === "customer" || !restaurant) return {};
  return {
    restaurant_name: restaurant.name,
    restaurant_address: restaurant.address,
    restaurant_lat: restaurant.lat,
    restaurant_lng: restaurant.lng,
  };
}

/**
 * Customer's phone for the requester's order view — mirrors
 * restaurantContactFields' asymmetric-visibility idea, just the other
 * direction: a rider already gets delivery_address text, this adds a callable
 * number so rider->customer calling works the same way customer->rider
 * calling already does (via the `rider` object below). Restaurants
 * deliberately do NOT get this (they never see customer name/phone, only
 * delivery_address — an existing, intentional gap, not something this
 * changes). Real number, no masking/proxy vendor — same caveat that already
 * applies to the rider's own phone shown to the customer.
 */
function customerContactFields(requesterType, customer) {
  // Admin only here. A rider's view of the customer (phone, name, address detail) is gated by the order's status in customerDetails.forRider.
  if (requesterType !== "admin" || !customer) return {};
  return { customer_phone: customer.phone };
}

async function getOrder(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });

  const { id: actorId, type } = req.auth;
  const isParty =
    (type === "customer" && Number(order.customer_id) === Number(actorId)) ||
    (type === "restaurant" && Number(order.restaurant_id) === Number(actorId)) ||
    (type === "rider" && Number(order.rider_id) === Number(actorId)) ||
    type === "admin";
  if (!isParty) return res.status(403).json({ error: "Not authorized to view this order" });

  const items = await db("order_items")
    .join("items", "items.id", "order_items.item_id")
    .join("categories", "categories.id", "order_items.category_id")
    .where("order_items.order_id", id)
    .orderBy("order_items.id")
    .select("order_items.*", db.raw("COALESCE(order_items.item_name, items.name) as name"), "items.image_url", "categories.name as category_name") // image_url: the dish photo the menu shows
    .then((rows) => rows.map((r) => (type === "admin" ? presentLinePortion(r) : stripInternalLineFields(presentLinePortion(r)))));
  const categories = distinctCategories(items);
  const rider = order.rider_id ? await db("riders").where({ id: order.rider_id }).select("name", "phone").first() : null;
  const restaurant = await db("restaurants").where({ id: order.restaurant_id }).select("name", "address", "lat", "lng").first();
  const customer = type === "rider" || type === "admin" ? await db("users").where({ id: order.customer_id }).select("name", "phone").first() : null;
  // What the rider would earn for a delivery still to be done (live config; the payout itself is frozen at delivery).
  const estimatedRiderPayout = type === "rider" || type === "admin"
    ? await riderPay.estimatePayout({ order, restaurant })
    : undefined;

  res.json({
    order: scrubRiderPay(scrubDeliveryOtp(
      {
        ...withCancelInfo(order),
        ...(estimatedRiderPayout !== undefined ? { estimated_rider_payout: estimatedRiderPayout } : {}),
        categories,
        category_name: categories.map((c) => c.name).join(" + "),
        ...(type === "customer" ? { offer_savings: offerSavingsOf(items), refunds: await refunds.forOrder(order.id), source_refunds: (await sourceRefunds.forOrdersCustomer([order.id])).get(order.id) || [] } : {}),
        cancelled: order.status === "cancelled",
        riderRating: order.rider_rating,
        riderRatingComment: order.rider_rating_comment,
        restaurantRating: order.restaurant_rating,
        restaurantRatingComment: order.restaurant_rating_comment,
        restaurantRatingSkipped: Boolean(order.restaurant_rating_skipped),
        rider: rider ? { name: rider.name, phone: rider.phone } : null,
        ...restaurantContactFields(type, restaurant),
        ...customerContactFields(type, customer),
        ...riderArrival.visibleTo(order, type),
        ...(type === "rider" ? customerDetails.forRider(order, customer) : {}),
        ...(type === "customer" || type === "admin" ? customerDetails.forCustomer(order) : {}),
        ...(type === "customer" || type === "admin" || type === "restaurant" ? customerDetails.noteOf(order) : {}), // the note to the kitchen: never the rider
      },
      type
    ), type),
    items,
  });
}

/**
 * GET /orders/:id/status
 * Lightweight poll target — replaces the frontend's demo "advance to next
 * step" stub. Small payload on purpose since apps will hit this frequently
 * while an order is active; use GET /orders/:id for the full detail.
 */
async function getOrderStatus(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });

  const { id: actorId, type } = req.auth;
  const isParty =
    (type === "customer" && Number(order.customer_id) === Number(actorId)) ||
    (type === "restaurant" && Number(order.restaurant_id) === Number(actorId)) ||
    (type === "rider" && Number(order.rider_id) === Number(actorId)) ||
    type === "admin";
  if (!isParty) return res.status(403).json({ error: "Not authorized to view this order" });

  res.json({
    status: order.status,
    cancelled: order.status === "cancelled",
    cancellable_until: cancellableUntil(order),
    eta_minutes: order.eta_minutes,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    rider_assigned: order.rider_id != null,
  });
}

/**
 * GET /orders/:id/tracking (customer, own order): the live map. See liveTracking.service.js: the rider's exact position from acceptance to
 * delivery, never the kitchen's name or coordinates, no route or distance to the kitchen. Polled every few seconds (poll_after_ms).
 */
async function getOrderTracking(req, res) {
  const id = Number(req.params.id);
  const order = Number.isInteger(id) ? await db("orders").where({ id }).first() : null;
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.customer_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your order" });
  res.set("Cache-Control", "no-store");
  res.json(await liveTracking.snapshot(order));
}

/**
 * GET /orders/:id/rider
 * No telephony-masking vendor (Exotel/Knowlarity etc.) is integrated yet —
 * this returns the rider's real phone number for now. Flagged gap: swap
 * this for a proxy/masked number before real riders are handling real
 * customer phone numbers.
 */
async function getOrderRider(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.customer_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your order" });
  if (!order.rider_id) return res.status(404).json({ error: "No rider assigned to this order yet" });

  const rider = await db("riders").where({ id: order.rider_id }).select("name", "phone").first();
  res.json({ rider });
}

// ---------------------------------------------------------------------------
// Ratings
// ---------------------------------------------------------------------------

/**
 * POST /orders/:id/rate-rider
 * body: { rating: 1-5, comment? }
 * A low comment isn't enforced server-side — the "prompt for a comment when
 * rating <= 2" behavior is UX only, per the spec.
 */
async function rateRider(req, res) {
  const { id } = req.params;
  const { rating, comment } = req.body;

  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "rating must be an integer from 1 to 5" });
  }

  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.customer_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your order" });
  if (order.status !== "delivered") return res.status(409).json({ error: "Can only rate the rider after delivery" });

  await db("orders").where({ id }).update({ rider_rating: rating, rider_rating_comment: comment || null });
  res.json({ message: "Rider rated", riderRating: rating, riderRatingComment: comment || null });
}

/**
 * POST /orders/:id/rate-restaurant
 * body: { rating: 1-5, comment? }
 * This is what satisfies the server-side rating gate on POST /orders (see
 * findPendingRatingGateOrderId above) — rating here or skipping via
 * POST /orders/:id/skip-restaurant-rating are the only two ways to clear it.
 */
async function rateRestaurant(req, res) {
  const { id } = req.params;
  const { rating, comment } = req.body;

  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "rating must be an integer from 1 to 5" });
  }

  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.customer_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your order" });
  if (order.status !== "delivered") return res.status(409).json({ error: "Can only rate the kitchen after delivery" });

  await db("orders").where({ id }).update({ restaurant_rating: rating, restaurant_rating_comment: comment || null });
  res.json({ message: "Kitchen rated", restaurantRating: rating, restaurantRatingComment: comment || null });
}

/**
 * POST /orders/:id/skip-restaurant-rating
 * Resolves the gate without a rating — still rateable later (calling
 * rate-restaurant afterward still works; this just isn't itself undoable
 * back to "unresolved").
 */
async function skipRestaurantRating(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (Number(order.customer_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your order" });
  if (order.status !== "delivered") return res.status(409).json({ error: "Can only skip rating after delivery" });

  if (order.restaurant_rating == null) {
    await db("orders").where({ id }).update({ restaurant_rating_skipped: true });
  }
  res.json({ message: "Rating skipped", restaurantRatingSkipped: true });
}

// ---------------------------------------------------------------------------
// Invoice
// ---------------------------------------------------------------------------

async function loadOwnOrderWithCustomer(req, res) {
  const { id } = req.params;
  const order = await db("orders").where({ id }).first();
  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return null;
  }
  if (Number(order.customer_id) !== Number(req.auth.id)) {
    res.status(403).json({ error: "Not your order" });
    return null;
  }
  const customer = await db("users").where({ id: order.customer_id }).first();
  return { order, customer };
}

async function getOrderInvoice(req, res) {
  const loaded = await loadOwnOrderWithCustomer(req, res);
  if (!loaded) return;
  res.json({ invoice: invoice.buildInvoiceData(loaded.order, loaded.customer) });
}

async function getOrderInvoicePdf(req, res) {
  const loaded = await loadOwnOrderWithCustomer(req, res);
  if (!loaded) return;
  invoice.renderInvoicePdf(res, invoice.buildInvoiceData(loaded.order, loaded.customer));
}

/**
 * POST /orders/:id/reorder
 * body: { delivery_lat?, delivery_lng?, delivery_address?, payment_method? }
 * Re-runs the exact same placeOrder pipeline (routing, tax, min-order, the
 * rating gate) with the original order's items and current prices/stock —
 * never reuses stale pricing, since items may have changed since. Falls
 * back to the customer's default saved address / the original order's
 * payment method for anything not passed.
 */
async function reorder(req, res) {
  const { id } = req.params;
  const original = await db("orders").where({ id }).first();
  if (!original) return res.status(404).json({ error: "Order not found" });
  if (Number(original.customer_id) !== Number(req.auth.id)) return res.status(403).json({ error: "Not your order" });

  const originalItems = await db("order_items").where({ order_id: id, status: "confirmed" });
  if (originalItems.length === 0) return res.status(409).json({ error: "This order has no items left to reorder" });

  let { delivery_lat, delivery_lng, delivery_address, payment_method } = req.body || {};
  const given = req.body || {};
  if (delivery_lat == null || delivery_lng == null || !delivery_address) {
    const defaultAddress = await db("addresses").where({ customer_id: req.auth.id, is_default: true }).first();
    if (!defaultAddress) {
      return res.status(400).json({ error: "No delivery address given and no default saved address on file" });
    }
    delivery_lat = defaultAddress.lat;
    delivery_lng = defaultAddress.lng;
    delivery_address = defaultAddress.address_line;
  }
  if (!payment_method) payment_method = original.payment_method;

  // The delivery details come from the request; if it sends none and the drop-off is the same place as the original order, reuse that order's.
  const samePlace = Math.abs(Number(delivery_lat) - Number(original.delivery_lat)) < 0.00002 && Math.abs(Number(delivery_lng) - Number(original.delivery_lng)) < 0.00002;
  const detailFields = Object.fromEntries(customerDetails.FIELDS.map((f) => [f, given[f] !== undefined ? given[f] : (samePlace ? original[f] : null)]));

  req.body = {
    items: originalItems.map((oi) => ({ item_id: oi.item_id, quantity: oi.quantity })),
    delivery_lat, delivery_lng, delivery_address, payment_method, ...detailFields,
    special_instructions: req.body.special_instructions !== undefined ? req.body.special_instructions : original.special_instructions, // the same dishes: the same note to the kitchen
  };
  return placeOrder(req, res);
}

/** GET /orders/active — the same rows and shape as GET /orders, only orders not yet delivered or cancelled. */
function listMyActiveOrders(req, res) {
  req.activeOnly = true;
  return listMyOrders(req, res);
}

async function listMyOrders(req, res) {
  const { id: actorId, type } = req.auth;
  const columnByType = { customer: "customer_id", restaurant: "restaurant_id", rider: "rider_id" };
  const column = columnByType[type];
  if (!column) return res.status(403).json({ error: "Not applicable for this account type" });

  let query = db("orders").where({ [column]: actorId }).orderBy([{ column: "created_at", order: "desc" }, { column: "id", order: "desc" }]);

  // Orders cancelled because the payment was never completed are not real orders: keep them out of a customer's history.
  if (type === "customer") query = query.andWhere((qb) => qb.whereNull("cancel_reason").orWhere("cancel_reason", "!=", UNPAID_REASON));
  // GET /orders/active (customer): only orders still in progress, for the Customer app's Home bar (cheap to poll). An unpaid online
  // order is not "in progress": the customer hasn't finished paying.
  if (req.activeOnly) query = query.whereNotIn("status", ["delivered", "cancelled"]).andWhere((qb) => qb.where("payment_status", "paid").orWhere("payment_method", "cod"));

  // Restaurants should only see paid orders (or COD, which needs no upfront payment).
  if (type === "restaurant") {
    query = query.andWhere((qb) => qb.where("payment_status", "paid").orWhere("payment_method", "cod"));
  }

  const orders = await query;

  // Order history needs "2 x Kosha Mangsho, 1 x Basanti Pulao" per row —
  // fetch every order's confirmed items in one query rather than N+1'ing
  // GET /orders/:id for each list entry.
  const orderIds = orders.map((o) => o.id);
  const orderItemRows = orderIds.length
    ? await db("order_items")
        .join("items", "items.id", "order_items.item_id")
        .whereIn("order_items.order_id", orderIds)
        .join("categories", "categories.id", "order_items.category_id")
        .andWhere("order_items.status", "confirmed")
        .orderBy("order_items.id")
        .select(
          "order_items.order_id", "order_items.item_id", "order_items.quantity", "order_items.category_id", "items.image_url",
          "order_items.portion_value", "order_items.portion_unit",
          db.raw("COALESCE(order_items.item_name, items.name) as name"), "categories.name as category_name"
        )
    : [];
  // Offer savings per order (customers only): one grouped query, same formula as offerSavingsOf().
  const savingsByOrderId = type === "customer" && orderIds.length
    ? Object.fromEntries((await db("order_items").whereIn("order_id", orderIds).andWhere("status", "confirmed").whereNotNull("list_price")
        .select("order_id", db.raw("SUM(GREATEST(list_price - unit_price, 0) * quantity) as s")).groupBy("order_id")).map((r) => [r.order_id, Number(Number(r.s).toFixed(2))]))
    : {};
  const itemsByOrderId = {};
  for (const row of orderItemRows) {
    (itemsByOrderId[row.order_id] ||= []).push({
      item_id: row.item_id, name: row.name, quantity: row.quantity, image_url: row.image_url || null,
      portion_label: portionLabel(row.portion_value, row.portion_unit),
      category_id: row.category_id, category_name: row.category_name,
    });
  }

  const restaurantIds = [...new Set(orders.map((o) => o.restaurant_id).filter(Boolean))];
  const restaurantById = type === "customer" || restaurantIds.length === 0
    ? {}
    : Object.fromEntries(
        (await db("restaurants").whereIn("id", restaurantIds).select("id", "name", "address", "lat", "lng")).map((r) => [r.id, r])
      );

  // Only riders reach this endpoint needing it (customers already know their
  // own phone; restaurants never get it, see customerContactFields above).
  const customerIds = [...new Set(orders.map((o) => o.customer_id).filter(Boolean))];
  const customerById = type !== "rider" || customerIds.length === 0
    ? {}
    : Object.fromEntries(
        (await db("users").whereIn("id", customerIds).select("id", "name", "phone")).map((c) => [c.id, c])
      );

  const liveRiderPay = type === "rider" || type === "admin" ? await shipping.loadRuleSet(db, "rider_pay") : null;
  const sourceRefundsByOrder = type === "customer" ? await sourceRefunds.forOrdersCustomer(orderIds) : null;
  res.json({
    orders: await Promise.all(orders.map(async (o) => {
      const items = itemsByOrderId[o.id] || [];
      const categories = distinctCategories(items);
      return scrubRiderPay(scrubDeliveryOtp(
        {
          ...withCancelInfo(o), items, categories, category_name: categories.map((c) => c.name).join(" + "),
          ...(type === "customer" ? { offer_savings: savingsByOrderId[o.id] || 0, source_refunds: sourceRefundsByOrder.get(o.id) || [] } : {}),
          ...(liveRiderPay ? { estimated_rider_payout: await riderPay.estimatePayout({ order: o, restaurant: restaurantById[o.restaurant_id], ruleSet: liveRiderPay }) } : {}),
          ...restaurantContactFields(type, restaurantById[o.restaurant_id]),
          ...customerContactFields(type, customerById[o.customer_id]),
          ...riderArrival.visibleTo(o, type),
          ...(type === "rider" ? customerDetails.forRider(o, customerById[o.customer_id]) : {}),
          ...(type === "customer" ? customerDetails.forCustomer(o) : {}),
          ...(type === "customer" || type === "restaurant" ? customerDetails.noteOf(o) : {}),
        },
        type
      ), type);
    })),
  });
}

/** Distinct categories in an order's items, in first-seen order — a clubbed order has two. */
/**
 * What a customer saved through dish offers on one order: Σ (list price − price charged) × quantity over the confirmed lines that
 * recorded a list price (older orders recorded none: 0). Coupon savings are separate (coupon_discount_amount).
 */
function offerSavingsOf(lines) {
  const total = lines.reduce((sum, l) => (l.status === "confirmed" && l.list_price != null ? sum + Math.max(Number(l.list_price) - Number(l.unit_price), 0) * Number(l.quantity) : sum), 0);
  return Number(total.toFixed(2));
}

function distinctCategories(items) {
  const seen = new Map();
  for (const i of items) {
    if (!seen.has(i.category_id)) seen.set(i.category_id, { id: i.category_id, name: i.category_name });
  }
  return [...seen.values()];
}

module.exports = {
  placeOrder,
  confirmPayment,
  acceptOrder,
  startPreparing,
  markReady,
  rejectOrder,
  cancelOrder,
  autoAssignRider,
  acknowledgeOrder,
  acknowledgeAsRider,
  reachedRestaurant,
  reachedCustomer,
  markPickedUp,
  markOnTheWay,
  markDelivered,
  completeDelivery,
  codAmountError,
  getOrder,
  getOrderStatus,
  getOrderRider,
  getOrderTracking,
  rateRider,
  rateRestaurant,
  skipRestaurantRating,
  getOrderInvoice,
  getOrderInvoicePdf,
  reorder,
  listMyOrders,
  listMyActiveOrders,
  scrubDeliveryOtp,
};
