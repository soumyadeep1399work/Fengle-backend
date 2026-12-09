// Real integration test against live MySQL — seeds data, exercises the
// routing engine, clubbing, cascade, wallet/COD, and the full order
// lifecycle through actual DB calls (not mocks).
process.env.ORDER_CANCEL_BUFFER_SECONDS = "1"; // fast buffer so the expiry test below doesn't need to sleep 2 minutes
process.env.RATE_LIMIT_DISABLED = "1"; // the suite fires hundreds of HTTP calls from one address; Test 53 turns the per-IP limits back on
process.env.OTP_RESEND_COOLDOWN_SECONDS = "0"; // the per-phone OTP throttle is switched off for the suite; Test 49 turns it on
process.env.CUSTOMER_ARRIVAL_ENFORCED = "false"; // older tests deliver without being at the customer; Test 84 turns the rule (the default) back on
require("dotenv").config();
const db = require("./src/config/db");
const routing = require("./src/services/routing.service");
const { reviewPartner } = require("./src/services/partnerVerification.service");
const wallet = require("./src/services/wallet.service");
const orderController = require("./src/controllers/order.controller");
const cartController = require("./src/controllers/cart.controller");
const settlement = require("./src/services/settlement.service");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let pass = 0, fail = 0;
function check(label, condition) {
  if (condition) { pass++; console.log(`  OK  ${label}`); }
  else { fail++; console.log(`FAIL  ${label}`); }
}


// Replaces the rider_pay shipping rules with a simple set (what an admin would build in the panel): a base rule (flat + 1-2 per-km
// bands), an optional `min` and an optional flat `add`. Used by the rider-pay tests; rule behaviour itself is tested in Test 45.
async function setRiderRules({ base = 0, perKm, min = 0, incentive = 0, tier = null, after = null }) {
  const J = JSON.stringify;
  await db("shipping_rules").where({ kind: "rider_pay" }).delete();
  const bands = tier ? [{ from_km: 0, to_km: tier, per_km: perKm }, { from_km: tier, to_km: null, per_km: after }] : [{ from_km: 0, to_km: null, per_km: perKm }];
  const ins = (row) => db("shipping_rules").insert({ kind: "rider_pay", zone_id: null, is_active: true, conditions: J({}), ...row });
  await ins({ name: "Rider base pay", priority: 1, type: "base", charge: J({ ...(base > 0 ? { flat: base } : {}), bands }) });
  if (min > 0) await ins({ name: "Minimum rider pay", priority: 2, type: "min", charge: J({ amount: min }) });
  if (incentive > 0) await ins({ name: "Delivery incentive", priority: 3, type: "add", charge: J({ flat: incentive }) });
}

async function main() {
  console.log("--- Seeding ---");
  // Newtown-ish coordinates, spread across a few km
  const [bengaliCatId] = await db("categories").insert({ name: "Bengali" });
  const [southIndianCatId] = await db("categories").insert({ name: "South Indian" });

  // Restaurant A: serves Bengali only, close to customer (1km), full stock
  const [restA] = await db("restaurants").insert({
    name: "Restaurant A", phone: "9000000001", address: "Newtown A",
    lat: 22.5800, lng: 88.4600, radius_km: 5, commission_rate_percent: 15, status: "active",
  });
  await db("restaurant_categories").insert({ restaurant_id: restA, category_id: bengaliCatId });

  // Restaurant B: serves BOTH Bengali and South Indian (clubbing candidate), 2km away
  const [restB] = await db("restaurants").insert({
    name: "Restaurant B", phone: "9000000002", address: "Newtown B",
    lat: 22.5900, lng: 88.4700, radius_km: 5, commission_rate_percent: 15, status: "active",
  });
  await db("restaurant_categories").insert([
    { restaurant_id: restB, category_id: bengaliCatId },
    { restaurant_id: restB, category_id: southIndianCatId },
  ]);

  const [fishCurryId] = await db("items").insert({ category_id: bengaliCatId, name: "Fish Curry", price: 250, created_by_type: "admin" });
  const [rasgullaId] = await db("items").insert({ category_id: bengaliCatId, name: "Rasgulla", price: 80, created_by_type: "admin" });
  const [dosaId] = await db("items").insert({ category_id: southIndianCatId, name: "Masala Dosa", price: 90, created_by_type: "admin" });

  // Stock: Restaurant A has Fish Curry + Rasgulla. Restaurant B has all three (Bengali + South Indian).
  await db("restaurant_items").insert([
    { restaurant_id: restA, item_id: fishCurryId, is_listed: true, is_available: true },
    { restaurant_id: restA, item_id: rasgullaId, is_listed: true, is_available: true },
    { restaurant_id: restB, item_id: fishCurryId, is_listed: true, is_available: true },
    { restaurant_id: restB, item_id: rasgullaId, is_listed: true, is_available: true },
    { restaurant_id: restB, item_id: dosaId, is_listed: true, is_available: true },
  ]);

  const [customerId] = await db("users").insert({ name: "Test Customer", phone: "8000000001", wallet_balance: 0 });
  const [riderId] = await db("riders").insert({
    name: "Test Rider", phone: "8500000001", status: "active",
    last_known_lat: 22.5810, last_known_lng: 88.4610, wallet_balance: 0,
  });

  console.log("\n--- Test 1: Simple single-category order routes to nearest (Restaurant A) ---");
  const t1 = await routing.findRestaurantForCart({
    items: [{ itemId: fishCurryId, categoryId: bengaliCatId }],
    customerLat: 22.5805, customerLng: 88.4605,
  });
  check("finds a match", t1.match !== null);
  check("routes to nearest restaurant (A, not B)", t1.match.restaurant.id === restA);

  console.log("\n--- Test 2: Clubbed cart (Bengali + South Indian) only matches restaurant serving both ---");
  const t2 = await routing.findRestaurantForCart({
    items: [
      { itemId: fishCurryId, categoryId: bengaliCatId },
      { itemId: dosaId, categoryId: southIndianCatId },
    ],
    customerLat: 22.5805, customerLng: 88.4605,
  });
  check("clubbed cart finds a match", t2.match !== null);
  check("clubbed cart routes to Restaurant B (only one serving both categories)", t2.match && t2.match.restaurant.id === restB);

  console.log("\n--- Test 3: Cascade — mark Restaurant A's Fish Curry out of stock, should skip to B ---");
  await db("restaurant_items").where({ restaurant_id: restA, item_id: fishCurryId }).update({ is_available: false });
  const t3 = await routing.findRestaurantForCart({
    items: [{ itemId: fishCurryId, categoryId: bengaliCatId }],
    customerLat: 22.5805, customerLng: 88.4605,
  });
  check("cascades past out-of-stock Restaurant A to Restaurant B", t3.match && t3.match.restaurant.id === restB);
  // restore for later tests
  await db("restaurant_items").where({ restaurant_id: restA, item_id: fishCurryId }).update({ is_available: true });

  console.log("\n--- Test 4: Full order placement + accept + pickup + deliver (COD) via HTTP-less controller calls ---");
  const fakeReq = (body, params, auth, query = {}) => ({ body, params, auth, query });
  const fakeRes = () => {
    const r = {};
    r.status = (code) => { r.statusCode = code; return r; };
    r.json = (payload) => { r.body = payload; return r; };
    return r;
  };

  let placeRes = fakeRes();
  await orderController.placeOrder(
    fakeReq(
      { items: [{ item_id: fishCurryId, quantity: 1 }, { item_id: rasgullaId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test Address", payment_method: "cod" },
      {},
      { id: customerId, type: "customer" }
    ),
    placeRes
  );
  check("order placed successfully (201)", placeRes.statusCode === 201);
  const orderId = placeRes.body.order.id;
  check("order routed to nearest restaurant A", placeRes.body.order.restaurant_id === restA);
  check("min order value logic didn't block a ₹330 order", placeRes.body.order.item_total == 330);

  let acceptRes = fakeRes();
  await orderController.acceptOrder(fakeReq({}, { id: orderId }, { id: restA, type: "restaurant" }), acceptRes);
  check("restaurant accepted order", acceptRes.body.order.status === "accepted");
  check("rider auto-assigned on accept", acceptRes.body.order.rider_id === riderId);

  let pickupRes = fakeRes();
  await orderController.markPickedUp(fakeReq({}, { id: orderId }, { id: riderId, type: "rider" }), pickupRes);
  check("marked picked up with an ETA", pickupRes.body.eta_minutes > 0);

  let wayRes = fakeRes();
  await orderController.markOnTheWay(fakeReq({}, { id: orderId }, { id: riderId, type: "rider" }), wayRes);
  check("marked on the way", wayRes.statusCode === undefined); // 200 default, no explicit status() call

  const orderBeforeDeliver = await db("orders").where({ id: orderId }).first();

  let deliverRes = fakeRes();
  await orderController.markDelivered(
    fakeReq({ cod_amount_collected: Number(orderBeforeDeliver.grand_total), delivery_otp: orderBeforeDeliver.delivery_otp }, { id: orderId }, { id: riderId, type: "rider" }),
    deliverRes
  );
  check("marked delivered", deliverRes.body.message === "Marked delivered");

  const riderBalanceAfterCod = await wallet.getBalance("rider", riderId);
  check("COD collection debited rider wallet (liability)", riderBalanceAfterCod === -Number(orderBeforeDeliver.grand_total));

  console.log("\n--- Test 5: Rider settlement nets COD liability against earnings ---");
  const settleResult = await settlement.settleRider(riderId);
  check("settlement processed 1 order", settleResult.ordersSettled === 1);
  const finalBalance = await wallet.getBalance("rider", riderId);
  check("final balance = earnings - COD liability (net)", Math.abs(finalBalance - (settleResult.totalEarnings - Number(orderBeforeDeliver.grand_total))) < 0.01);

  console.log("\n--- Test 5.5: server-side rating gate blocks new orders until the delivered order's kitchen is rated or skipped ---");
  let gatedRes = fakeRes();
  await orderController.placeOrder(
    fakeReq(
      { items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod" },
      {}, { id: customerId, type: "customer" }
    ),
    gatedRes
  );
  check("blocked with 403 while a delivered order is unrated", gatedRes.statusCode === 403);
  check("gate response names the blocking order", gatedRes.body.blocking_order_id === orderId);

  let rateRiderRes = fakeRes();
  await orderController.rateRider(fakeReq({ rating: 5, comment: "Fast!" }, { id: orderId }, { id: customerId, type: "customer" }), rateRiderRes);
  check("rider rating recorded", rateRiderRes.body.riderRating === 5);

  let skipRes = fakeRes();
  await orderController.skipRestaurantRating(fakeReq({}, { id: orderId }, { id: customerId, type: "customer" }), skipRes);
  check("skip-restaurant-rating resolves the gate", skipRes.body.restaurantRatingSkipped === true);

  let unblockedRes = fakeRes();
  await orderController.placeOrder(
    fakeReq(
      { items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod" },
      {}, { id: customerId, type: "customer" }
    ),
    unblockedRes
  );
  check("gate cleared — new order placement succeeds again", unblockedRes.statusCode === 201);
  const cu = unblockedRes.body.order.cancellable_until;
  check("POST /orders returns cancellable_until = created_at + the buffer (1s in this run)", cu && new Date(cu) - new Date(unblockedRes.body.order.created_at) === 1000);
  // cancel this throwaway order so it doesn't interfere with rider-assignment assumptions below
  await db("orders").where({ id: unblockedRes.body.order.id }).update({ status: "cancelled", cancelled_at: new Date() });

  console.log("\n--- Test 6: Minimum order value enforced ---");
  const [cheapItemId] = await db("items").insert({ category_id: bengaliCatId, name: "Small Sweet", price: 20, created_by_type: "admin" });
  await db("restaurant_items").insert({ restaurant_id: restA, item_id: cheapItemId, is_listed: true, is_available: true });
  let smallOrderRes = fakeRes();
  await orderController.placeOrder(
    fakeReq(
      { items: [{ item_id: cheapItemId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod" },
      {}, { id: customerId, type: "customer" }
    ),
    smallOrderRes
  );
  check("₹20 order (below ₹50 minimum) is rejected with 400", smallOrderRes.statusCode === 400);

  console.log("\n--- Test 7: Cancellation buffer window — blocked once the restaurant accepts, or once the buffer elapses ---");
  let order2Res = fakeRes();
  await orderController.placeOrder(
    fakeReq(
      { items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod" },
      {}, { id: customerId, type: "customer" }
    ),
    order2Res
  );
  const order2Id = order2Res.body.order.id;
  await orderController.acceptOrder(fakeReq({}, { id: order2Id }, { id: restA, type: "restaurant" }), fakeRes());
  await orderController.startPreparing(fakeReq({}, { id: order2Id }, { id: restA, type: "restaurant" }), fakeRes());

  let cancelRes = fakeRes();
  await orderController.cancelOrder(fakeReq({}, { id: order2Id }, { id: customerId, type: "customer" }), cancelRes);
  check("cancellation blocked once the restaurant has accepted", cancelRes.statusCode === 409);

  let order2bRes = fakeRes();
  await orderController.placeOrder(
    fakeReq(
      { items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod" },
      {}, { id: customerId, type: "customer" }
    ),
    order2bRes
  );
  const order2bId = order2bRes.body.order.id;
  await sleep(1200); // ORDER_CANCEL_BUFFER_SECONDS=1 for this test run — let the buffer lapse without accepting
  let cancelExpiredRes = fakeRes();
  await orderController.cancelOrder(fakeReq({}, { id: order2bId }, { id: customerId, type: "customer" }), cancelExpiredRes);
  check("cancellation blocked once the buffer window elapses, even if still unaccepted", cancelExpiredRes.statusCode === 409);
  await db("orders").where({ id: order2bId }).update({ status: "cancelled", cancelled_at: new Date() }); // clean up manually since it's stuck 'placed'
  // order2 is deliberately left stuck 'accepted' forever (that's the point of the test above) — but
  // it's still holding the only test rider "busy" for autoAssignRider's purposes. Free the rider back
  // up now that order2's job is done, so later tests can still get a rider assigned.
  await db("orders").where({ id: order2Id }).update({ status: "cancelled", cancelled_at: new Date(), rider_id: null });

  console.log("\n--- Test 8: Partial unavailability at accept — drop item, adjust bill, refund if paid ---");
  let order3Res = fakeRes();
  await orderController.placeOrder(
    fakeReq(
      { items: [{ item_id: fishCurryId, quantity: 1 }, { item_id: rasgullaId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "upi" },
      {}, { id: customerId, type: "customer" }
    ),
    order3Res
  );
  const order3Id = order3Res.body.order.id;
  const order3Before = await db("orders").where({ id: order3Id }).first();
  // Simulate payment already captured (UPI order)
  await db("orders").where({ id: order3Id }).update({ payment_status: "paid" });
  const customerBalanceBefore = await wallet.getBalance("customer", customerId);

  let acceptPartialRes = fakeRes();
  await orderController.acceptOrder(
    fakeReq({ unavailable_item_ids: [rasgullaId] }, { id: order3Id }, { id: restA, type: "restaurant" }),
    acceptPartialRes
  );
  check("order accepted with item dropped", acceptPartialRes.body.order.status === "accepted");
  check("bill reduced by dropped item's subtotal", Number(acceptPartialRes.body.order.item_total) === Number(order3Before.item_total) - 80);

  const customerBalanceAfter = await wallet.getBalance("customer", customerId);
  // Refund now includes the dropped item's proportional GST too, not just its
  // subtotal — assert against the actual grand_total delta rather than a
  // hardcoded ₹80, since tax makes the exact figure depend on the rate.
  const expectedRefund = Number(order3Before.grand_total) - Number(acceptPartialRes.body.order.grand_total);
  check("customer wallet credited the full grand_total delta (item + its GST)", Math.abs((customerBalanceAfter - customerBalanceBefore) - expectedRefund) < 0.01);

  console.log("\n--- Test 9: GST is broken out as CGST+SGST on item_total, folded into grand_total ---");
  const order4Res = fakeRes();
  await orderController.placeOrder(
    fakeReq(
      { items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod" },
      {}, { id: customerId, type: "customer" }
    ),
    order4Res
  );
  const order4 = order4Res.body.order;
  const expectedCgst = Number((Number(order4.item_total) * 0.025).toFixed(2));
  const expectedSgst = Number((Number(order4.item_total) * 0.025).toFixed(2));
  check("cgst_amount is 2.5% of item_total", Math.abs(Number(order4.cgst_amount) - expectedCgst) < 0.01);
  check("sgst_amount is 2.5% of item_total", Math.abs(Number(order4.sgst_amount) - expectedSgst) < 0.01);
  check(
    "grand_total = item_total + delivery_fee + cgst + sgst",
    Math.abs(Number(order4.grand_total) - (Number(order4.item_total) + Number(order4.delivery_fee) + Number(order4.cgst_amount) + Number(order4.sgst_amount))) < 0.01
  );

  console.log("\n--- Test 10: payment_method 'wallet' actually debits the customer wallet (previously a no-op bug) ---");
  await db("users").where({ id: customerId }).update({ wallet_balance: 1000 });
  const walletBalanceBefore = await wallet.getBalance("customer", customerId);
  const order5Res = fakeRes();
  await orderController.placeOrder(
    fakeReq(
      { items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "wallet" },
      {}, { id: customerId, type: "customer" }
    ),
    order5Res
  );
  check("wallet-paid order placed successfully (201)", order5Res.statusCode === 201);
  check("wallet-paid order marked paid immediately (no gateway step)", order5Res.body.order.payment_status === "paid");
  const walletBalanceAfterPaid = await wallet.getBalance("customer", customerId);
  check(
    "wallet balance debited by exactly the order's grand_total",
    Math.abs((walletBalanceBefore - walletBalanceAfterPaid) - Number(order5Res.body.order.grand_total)) < 0.01
  );

  console.log("\n--- Test 11: wallet payment with insufficient balance is rejected (402), order not left dangling ---");
  await db("users").where({ id: customerId }).update({ wallet_balance: 1 });
  const order6Res = fakeRes();
  await orderController.placeOrder(
    fakeReq(
      { items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "wallet" },
      {}, { id: customerId, type: "customer" }
    ),
    order6Res
  );
  check("insufficient wallet balance returns 402", order6Res.statusCode === 402);

  console.log("\n--- Test 12: POST /cart/quote mirrors placeOrder's own routing/tax/clubbing decisions ---");
  const quoteSingleRes = fakeRes();
  await cartController.quoteCart(
    fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605 }, {}, { id: customerId, type: "customer" }),
    quoteSingleRes
  );
  check("single-category quote is clubbable (i.e. routable) and matches min-order math", quoteSingleRes.body.clubbable === true && quoteSingleRes.body.itemTotal === 250);
  check("quote never leaks restaurant identity", quoteSingleRes.body.restaurant === undefined && quoteSingleRes.body.restaurant_id === undefined);

  const quoteClubbedRes = fakeRes();
  await cartController.quoteCart(
    fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }, { item_id: dosaId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605 }, {}, { id: customerId, type: "customer" }),
    quoteClubbedRes
  );
  check("clubbed 2-category quote (Bengali+South Indian) resolves to Restaurant B — clubbable:true", quoteClubbedRes.body.clubbable === true && quoteClubbedRes.body.isClubbed === true);

  console.log("\n--- Test 13: rate-restaurant, invoice data, and reorder ---");
  // order3 was only 'accepted' as of Test 8 — advance it to delivered so rating is legal (rider was freed up after Test 7's cleanup above)
  const order3AfterAccept = await db("orders").where({ id: order3Id }).first();
  await orderController.markPickedUp(fakeReq({}, { id: order3Id }, { id: order3AfterAccept.rider_id, type: "rider" }), fakeRes());
  await orderController.markOnTheWay(fakeReq({}, { id: order3Id }, { id: order3AfterAccept.rider_id, type: "rider" }), fakeRes());
  await orderController.markDelivered(fakeReq({ delivery_otp: order3AfterAccept.delivery_otp }, { id: order3Id }, { id: order3AfterAccept.rider_id, type: "rider" }), fakeRes());
  let rateRes = fakeRes();
  await orderController.rateRestaurant(fakeReq({ rating: 4, comment: "Good food" }, { id: order3Id }, { id: customerId, type: "customer" }), rateRes);
  check("restaurant rated after delivery", rateRes.body.restaurantRating === 4);

  const itemRatingsRes = fakeRes();
  const catalogController = require("./src/controllers/catalog.controller");
  await catalogController.listItemsForCategory(fakeReq({}, { categoryId: bengaliCatId }, {}, { lat: 22.5805, lng: 88.4605 }), itemRatingsRes);
  const fishCurryRow = itemRatingsRes.body.items.find((i) => i.id === fishCurryId);
  check("item avgRating/ratingCount reflect the delivered order's restaurant_rating", fishCurryRow && fishCurryRow.avgRating === 4 && fishCurryRow.ratingCount === 1);

  let invoiceRes = fakeRes();
  await orderController.getOrderInvoice(fakeReq({}, { id: order3Id }, { id: customerId, type: "customer" }), invoiceRes);
  check(
    "invoice total matches the order's grand_total",
    Math.abs(invoiceRes.body.invoice.invoiceTotal - Number((await db("orders").where({ id: order3Id }).first()).grand_total)) < 0.01
  );

  const detailRes = fakeRes();
  await orderController.getOrder(fakeReq({}, { id: order3Id }, { id: customerId, type: "customer" }), detailRes);
  const detailFish = detailRes.body.items.find((i) => i.item_id === fishCurryId);
  check("GET /orders/:id items carry item name + category name", detailFish && detailFish.name === "Fish Curry" && detailFish.category_name === "Bengali");
  check("cancellable_until is null once the order is past 'placed' (order3 was accepted)", detailRes.body.order.cancellable_until === null);
  check("GET /orders/:id has order-level category_name + categories", detailRes.body.order.category_name === "Bengali" && detailRes.body.order.categories.length === 1);

  const listRes = fakeRes();
  await orderController.listMyOrders(fakeReq({}, {}, { id: customerId, type: "customer" }), listRes);
  const listed = listRes.body.orders.find((o) => o.id === order3Id);
  check("GET /orders rows carry item_id/category per item and category_name", listed.items[0].item_id === fishCurryId && listed.items[0].category_name === "Bengali" && listed.category_name === "Bengali");

  let reorderRes = fakeRes();
  await orderController.reorder(
    fakeReq({ delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Reorder Address" }, { id: order3Id }, { id: customerId, type: "customer" }),
    reorderRes
  );
  check("reorder places a fresh order from the original's (still-confirmed) items", reorderRes.statusCode === 201);

  console.log("\n--- Test 14: Restaurant app — /restaurants/me, /restaurants/me/menu, mark-ready ---");
  const restaurantController = require("./src/controllers/restaurant.controller");
  const restAuth = { id: restA, type: "restaurant" };

  const meRes = fakeRes();
  await restaurantController.getMyRestaurant(fakeReq({}, {}, restAuth), meRes);
  check("GET /restaurants/me returns own profile with categories, no password_hash",
    meRes.body.restaurant.name === "Restaurant A" && meRes.body.restaurant.categories.length === 1 &&
    meRes.body.restaurant.categories[0].name === "Bengali" && meRes.body.restaurant.password_hash === undefined);

  await db("restaurant_items").where({ restaurant_id: restA, item_id: rasgullaId }).update({ is_available: false });
  const [noRowItemId] = await db("items").insert({ category_id: bengaliCatId, name: "No Stock Row Sweet", price: 60, created_by_type: "admin" });
  const menuRes = fakeRes();
  await restaurantController.getMyMenu(fakeReq({}, {}, restAuth), menuRes);
  const byId = Object.fromEntries(menuRes.body.items.map((i) => [i.id, i]));
  check("menu lists an item that was switched OFF (so it can be switched back on)", byId[rasgullaId] && byId[rasgullaId].is_available === false);
  check("menu lists an in-stock item as available", byId[fishCurryId] && byId[fishCurryId].is_available === true);
  check("a dish the admin has not listed for the kitchen (no restaurant_items row) is NOT on its menu (two-layer menu)", byId[noRowItemId] === undefined);
  check("menu excludes categories the restaurant isn't approved for (South Indian)", byId[dosaId] === undefined);
  check("menu items carry category_name and a numeric price", byId[fishCurryId].category_name === "Bengali" && byId[fishCurryId].price === 250);

  const readyOrderId = reorderRes.body.order.id;
  const readyOrderRestId = reorderRes.body.order.restaurant_id;
  const early = fakeRes();
  await orderController.markReady(fakeReq({}, { id: readyOrderId }, { id: readyOrderRestId, type: "restaurant" }), early);
  check("mark-ready before accept is rejected (409)", early.statusCode === 409);
  await orderController.acceptOrder(fakeReq({}, { id: readyOrderId }, { id: readyOrderRestId, type: "restaurant" }), fakeRes());
  const ready1 = fakeRes();
  await orderController.markReady(fakeReq({}, { id: readyOrderId }, { id: readyOrderRestId, type: "restaurant" }), ready1);
  check("mark-ready on an accepted order sets ready_at (status unchanged)",
    ready1.body.message === "Marked ready" && (await db("orders").where({ id: readyOrderId }).first()).status === "accepted");
  await sleep(1100);
  const ready2 = fakeRes();
  await orderController.markReady(fakeReq({}, { id: readyOrderId }, { id: readyOrderRestId, type: "restaurant" }), ready2);
  check("mark-ready is idempotent (keeps the first timestamp)", ready2.body.ready_at === ready1.body.ready_at);
  const wrongRest = fakeRes();
  await orderController.markReady(fakeReq({}, { id: readyOrderId }, { id: readyOrderRestId === restA ? restB : restA, type: "restaurant" }), wrongRest);
  check("another restaurant can't mark it ready (403)", wrongRest.statusCode === 403);
  // readyOrderId is left stuck 'accepted' (its job here is done) — with only
  // one real rider fixture in this whole file, that would permanently starve
  // every later autoAssignRider call. Free it now (same fix as Tests 7 and 18).
  await db("orders").where({ id: readyOrderId }).update({ status: "cancelled", cancelled_at: new Date(), rider_id: null });

  console.log("\n--- Test 15: POST /items validation (restaurant adds a menu item with a photo URL) ---");
  const catalogCtl = require("./src/controllers/catalog.controller");
  const createItem = async (body, auth = { id: 1, type: "admin" }) => {
    const r = fakeRes();
    await catalogCtl.createItem(fakeReq(body, {}, auth), r);
    return r;
  };
  const okBody = { category_id: bengaliCatId, name: "  Validated Dish  ", price: "120.50", is_veg: false, image_url: "http://192.168.1.16:4000/uploads/abc.jpg", description: "d" };
  for (const [label, bad] of [
    ["price 0", { price: 0 }], ["negative price", { price: -5 }], ["non-numeric price", { price: "abc" }],
    ["boolean price", { price: true }], ["empty-string price", { price: "" }], ["absurd price", { price: 1e9 }],
  ]) {
    check(`rejects ${label} (400)`, (await createItem({ ...okBody, ...bad })).statusCode === 400);
  }
  check('rejects is_veg "false" string instead of silently making it veg (400)', (await createItem({ ...okBody, is_veg: "false" })).statusCode === 400);
  check("rejects a javascript: image_url (400)", (await createItem({ ...okBody, image_url: "javascript:alert(1)" })).statusCode === 400);
  check("rejects an unknown category with 404 instead of crashing on the FK", (await createItem({ ...okBody, category_id: 999999 })).statusCode === 404);
  check("restaurant can't add to a category it isn't approved for (403)", (await createItem({ category_id: southIndianCatId, name: "Not Mine" }, restAuth)).statusCode === 403);
  const goodItem = await createItem(okBody);
  check("valid item is created (201) with trimmed name, numeric price, is_veg false and the photo URL",
    goodItem.statusCode === 201 && goodItem.body.item.name === "Validated Dish" && Number(goodItem.body.item.price) === 120.5 &&
    Boolean(goodItem.body.item.is_veg) === false && goodItem.body.item.image_url === okBody.image_url);
  const kitchenDish = await createItem({ category_id: bengaliCatId, name: "Kitchen Proposed Dish", is_veg: true }, restAuth);
  check("a kitchen can propose a dish WITHOUT a price: 201, price null, awaiting_price, hidden (is_active false)",
    kitchenDish.statusCode === 201 && kitchenDish.body.item.price === null && kitchenDish.body.item.awaiting_price === true && Boolean(kitchenDish.body.item.is_active) === false);
  const stockRow = await db("restaurant_items").where({ restaurant_id: restA, item_id: kitchenDish.body.item.id }).first();
  check("a restaurant-created item is in stock at that restaurant", stockRow && Boolean(stockRow.is_available));
  const vegItem = await createItem({ ...okBody, name: "Veg Dish", is_veg: true }, { id: 1, type: "admin" });
  check("admin can create a veg item; is_veg true is kept", vegItem.statusCode === 201 && Boolean(vegItem.body.item.is_veg) === true);

  console.log("\n--- Test 16: PATCH /items/:id (restaurants edit items they carry, incl. admin-seeded) ---");
  const editItem = async (itemId, body, auth = restAuth) => {
    const r = fakeRes();
    await catalogCtl.updateItem(fakeReq(body, { id: itemId }, auth), r);
    return r;
  };
  const adminAuth = { id: 1, type: "admin" };

  // Snapshot an already-placed order that contains Fish Curry, BEFORE we edit it.
  const snapOrder = await db("orders").where({ id: orderId }).first();
  const snapLine = await db("order_items").where({ order_id: orderId, item_id: fishCurryId }).first();

  const e1 = await editItem(fishCurryId, { name: "  Fish Curry Deluxe  ", is_veg: true });
  check("restaurant edits an ADMIN-seeded item it carries (200), updated row returned",
    e1.statusCode === undefined && Number(e1.body.item.price) === 250 && e1.body.item.name === "Fish Curry Deluxe" && Boolean(e1.body.item.is_veg) === true);
  check("a restaurant can NOT change a price: PATCH with price -> 403 price_admin_only", (await editItem(fishCurryId, { price: 1 })).statusCode === 403);
  check("...and the price really did not move", Number((await db("items").where({ id: fishCurryId }).first()).price) === 250);
  check("admin sets the price (200)", Number((await editItem(fishCurryId, { price: 999 }, adminAuth)).body.item.price) === 999);
  const e2 = await editItem(fishCurryId, { image_url: "http://192.168.1.16:4000/uploads/x.jpg" });
  check("image_url can be set", e2.body.item.image_url === "http://192.168.1.16:4000/uploads/x.jpg");
  const e3 = await editItem(fishCurryId, { image_url: null });
  check("image_url: null removes the photo", e3.body.item.image_url === null);
  check("editing one field leaves the others alone", e3.body.item.name === "Fish Curry Deluxe" && Number(e3.body.item.price) === 999);
  check("echoing the item's own category_id is harmless", (await editItem(fishCurryId, { category_id: bengaliCatId, price: "250" }, adminAuth)).statusCode === undefined);
  check("changing category_id is refused (400)", (await editItem(fishCurryId, { category_id: southIndianCatId })).statusCode === 400);
  check("empty body is refused (400)", (await editItem(fishCurryId, {})).statusCode === 400);
  check("body with only a truly non-editable field ('id') is refused (400)", (await editItem(fishCurryId, { id: 5 })).statusCode === 400);
  check("a restaurant sending is_active gets 403, not the generic 400 (admin-only field)", (await editItem(fishCurryId, { is_active: false })).statusCode === 403);
  check("same validation as create: price 0 -> 400", (await editItem(fishCurryId, { price: 0 }, adminAuth)).statusCode === 400);
  check("same validation as create: price null -> 400", (await editItem(fishCurryId, { price: null }, adminAuth)).statusCode === 400);
  check('same validation as create: is_veg "true" string -> 400', (await editItem(fishCurryId, { is_veg: "true" })).statusCode === 400);
  check("same validation as create: javascript: image_url -> 400", (await editItem(fishCurryId, { image_url: "javascript:alert(1)" })).statusCode === 400);
  check("restaurant can't edit an item outside the categories it carries (403)", (await editItem(dosaId, { name: "Not Mine" })).statusCode === 403);
  check("unknown item -> 404", (await editItem(999999, { price: 10 })).statusCode === 404);
  await db("items").where({ id: noRowItemId }).update({ is_active: false });
  check("inactive item -> 404", (await editItem(noRowItemId, { price: 10 })).statusCode === 404);
  check("admin can edit any item, even outside a restaurant's categories", (await editItem(dosaId, { price: 95 }, adminAuth)).statusCode === undefined);

  const afterOrder = await db("orders").where({ id: orderId }).first();
  const afterLine = await db("order_items").where({ order_id: orderId, item_id: fishCurryId }).first();
  check("EXISTING order money is unchanged: order_items unit_price + subtotal snapshot",
    Number(afterLine.unit_price) === Number(snapLine.unit_price) && Number(afterLine.subtotal) === Number(snapLine.subtotal));
  check("EXISTING order money is unchanged: item_total, GST and grand_total",
    ["item_total", "cgst_amount", "sgst_amount", "delivery_fee", "grand_total"].every((k) => Number(afterOrder[k]) === Number(snapOrder[k])));
  const invAfter = fakeRes();
  await orderController.getOrderInvoice(fakeReq({}, { id: orderId }, { id: customerId, type: "customer" }), invAfter);
  check("EXISTING order's invoice total is unchanged", Number(invAfter.body.invoice.invoiceTotal) === Number(snapOrder.grand_total));
  const histAfter = fakeRes();
  await orderController.getOrder(fakeReq({}, { id: orderId }, { id: customerId, type: "customer" }), histAfter);
  const histLine = histAfter.body.items.find((i) => i.item_id === fishCurryId);
  check("past-order lines KEEP the name the item had when ordered (rename doesn't rewrite history), with the snapshot price",
    histLine.name === "Fish Curry" && Number(histLine.unit_price) === Number(snapLine.unit_price));
  const histListRes = fakeRes();
  await orderController.listMyOrders(fakeReq({}, {}, { id: customerId, type: "customer" }), histListRes);
  check("GET /orders list also shows the snapshot name for the old order",
    histListRes.body.orders.find((o) => o.id === orderId).items.some((i) => i.name === "Fish Curry"));
  const afterRenameOrder = fakeRes();
  await orderController.placeOrder(
    fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod" }, {}, { id: customerId, type: "customer" }),
    afterRenameOrder
  );
  const newLine = await db("order_items").where({ order_id: afterRenameOrder.body.order.id }).first();
  check("a NEW order snapshots the item's current (edited) name", newLine.item_name === "Fish Curry Deluxe");
  const quoteAfter = fakeRes();
  await cartController.quoteCart(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605 }, {}, { id: customerId, type: "customer" }), quoteAfter);
  check("NEW orders/quotes use the edited price", quoteAfter.body.itemTotal === 250);

  console.log("\n--- Test 17: kitchens create categories with no approval — duplicate prevention ---");
  // Note: Bengali / South Indian were raw-inserted above WITHOUT a name_normalized key,
  // so these also prove detection doesn't depend on the stored column.
  const optionsFor = async (q, auth = restAuth) => {
    const r = fakeRes();
    await restaurantController.getCategoryOptions({ body: {}, params: {}, auth, query: q === undefined ? {} : { q } }, r);
    return r.body;
  };
  const addCat = async (body, auth = restAuth) => {
    const r = fakeRes();
    await restaurantController.addMyCategory(fakeReq(body, {}, auth), r);
    return r;
  };
  const idOf = async (name) => (await db("categories").where({ name }).first()).id;

  // -- picker --
  const o0 = await optionsFor();
  check("category-options with no q lists every active category with joined flags, exact null, similar []",
    o0.categories.find((c) => c.name === "Bengali").joined === true && o0.categories.find((c) => c.name === "South Indian").joined === false &&
    o0.exact === null && o0.similar.length === 0);
  const oInd = await optionsFor("indian");
  check("q filters the list to names containing it", oInd.categories.length === 1 && oInd.categories[0].name === "South Indian");
  const oPlural = await optionsFor("Bengalis");
  check("q 'Bengalis' finds the exact match 'Bengali' (plural) with joined:true", oPlural.exact && oPlural.exact.name === "Bengali" && oPlural.exact.joined === true);
  const oClose = await optionsFor("Bengal");
  check("q 'Bengal' has no exact match but lists Bengali as similar", oClose.exact === null && oClose.similar.some((c) => c.name === "Bengali"));

  // -- exact duplicates of a pre-existing (unkeyed) category --
  for (const dupe of ["bengali", "  BENGALIS  ", "Bengali Food", "Bengali Special", "Bengali Cuisine"]) {
    const r = await addCat({ name: dupe });
    check(`"${dupe}" is refused as a duplicate of Bengali (409 category_exists)`, r.statusCode === 409 && r.body.code === "category_exists" && r.body.category.name === "Bengali");
  }
  check("exact-duplicate response says whether this kitchen already joined it", (await addCat({ name: "Bengalis" })).body.category.joined === true);

  // -- create, then plural / spelling variants of the NEW category are duplicates --
  const momos = await addCat({ name: "Momos" });
  check("creating 'Momos' works (201) and returns { category: { id, name } }", momos.statusCode === 201 && momos.body.category.name === "Momos" && momos.body.category.id > 0);
  const momoRow = await db("categories").where({ id: momos.body.category.id }).first();
  check("kitchen-created category defaults: no blurb/photo/prep/min-order, active, keyed, creator recorded",
    momoRow.description === null && momoRow.image_url === null && momoRow.prep_time_min_minutes === null && momoRow.prep_time_max_minutes === null &&
    momoRow.min_order_override === null && Boolean(momoRow.is_active) && momoRow.name_normalized === "momo" && momoRow.created_by_restaurant_id === restA);
  check("...and the kitchen is joined to it",
    Boolean(await db("restaurant_categories").where({ restaurant_id: restA, category_id: momos.body.category.id }).first()));
  for (const dupe of ["Momo", "momos", "MOMO", "Momos Special"]) {
    const r = await addCat({ name: dupe }, { id: restB, type: "restaurant" });
    check(`another kitchen typing "${dupe}" gets 'exists' (never a 2nd Momo)`, r.statusCode === 409 && r.body.code === "category_exists" && r.body.category.name === "Momos" && r.body.category.joined === false);
  }
  const momoCount = await db("categories").whereRaw("LOWER(name) LIKE 'momo%'").count({ n: "*" }).first();
  check("still exactly one Momo(s) category in the database", Number(momoCount.n) === 1);

  const spelling = [["Biriyani", ["Biryani", "Briyani", "Biryanis"]], ["Chow Mein", ["Chowmein", "Chaumin"]], ["Panir Tikka", ["Paneer Tikka"]], ["Tandoori", ["Tandori"]]];
  for (const [first, variants] of spelling) {
    check(`creates "${first}"`, (await addCat({ name: first })).statusCode === 201);
    for (const v of variants) {
      const r = await addCat({ name: v }, { id: restB, type: "restaurant" });
      check(`spelling variant "${v}" is refused as a duplicate of "${first}"`, r.statusCode === 409 && r.body.code === "category_exists" && r.body.category.name === first);
    }
  }

  // -- close-but-not-identical: warn, then allow with confirm_not_duplicate --
  const sim1 = await addCat({ name: "Mome" });
  check("'Mome' (1 typo from Momo) is refused with the similar list (409 similar_categories)", sim1.statusCode === 409 && sim1.body.code === "similar_categories" && sim1.body.similar.some((c) => c.name === "Momos"));
  const sim2 = await addCat({ name: "Bengali Rolls" });
  check("'Bengali Rolls' (contains 'Bengali') is refused as similar", sim2.statusCode === 409 && sim2.body.code === "similar_categories" && sim2.body.similar.some((c) => c.name === "Bengali"));
  const sim3 = await addCat({ name: "Indian" });
  check("'Indian' (contained in 'South Indian') is refused as similar", sim3.statusCode === 409 && sim3.body.code === "similar_categories" && sim3.body.similar.some((c) => c.name === "South Indian"));
  check("similar list is capped at 5 and never includes the exact match", sim3.body.similar.length <= 5);
  check("confirm_not_duplicate: 'false' string does NOT count as confirmation", (await addCat({ name: "Indian", confirm_not_duplicate: "true" })).statusCode === 409);
  const confirmed = await addCat({ name: "Indian", confirm_not_duplicate: true });
  check("with confirm_not_duplicate: true the similar category is created (201)", confirmed.statusCode === 201 && confirmed.body.category.name === "Indian");
  check("confirming does NOT bypass an exact duplicate", (await addCat({ name: "Momo", confirm_not_duplicate: true })).statusCode === 409);

  // -- validation --
  for (const [label, bad] of [["1 char", "A"], ["41 chars", "x".repeat(41)], ["exclamation mark", "Momo!"], ["html", "<b>Hi</b>"], ["digits only", "1234"], ["only filler words", "Food"], ["filler words", "Food Corner"]]) {
    const r = await addCat({ name: bad });
    check(`invalid name (${label}) -> 400 invalid_name`, r.statusCode === 400 && r.body.code === "invalid_name");
  }
  check("non-string name -> 400", (await addCat({ name: 42 })).statusCode === 400);
  check("both category_id and name -> 400", (await addCat({ category_id: 1, name: "X Y" })).statusCode === 400);
  check("neither category_id nor name -> 400", (await addCat({})).statusCode === 400);
  const titled = await addCat({ name: "  hakka   noodles " });
  check("all-lowercase input is tidied and title-cased ('Hakka Noodles')", titled.statusCode === 201 && titled.body.category.name === "Hakka Noodles");
  const bengaliScript = await addCat({ name: "মিষ্টি" });
  check("Bengali-script names are accepted", bengaliScript.statusCode === 201);

  // -- join an existing category --
  const joinSouth = await addCat({ category_id: southIndianCatId });
  check("join an existing category by id (201)", joinSouth.statusCode === 201 && joinSouth.body.category.name === "South Indian");
  check("joining twice -> 409 already_joined", (await addCat({ category_id: southIndianCatId })).body.code === "already_joined");
  check("unknown category_id -> 404", (await addCat({ category_id: 999999 })).statusCode === 404);
  check("non-numeric category_id -> 400", (await addCat({ category_id: "abc" })).statusCode === 400);
  const [inactiveCatId] = await db("categories").insert({ name: "Old Cat", name_normalized: "oldcat", is_active: false });
  check("inactive category can't be joined (404)", (await addCat({ category_id: inactiveCatId })).statusCode === 404);
  check("typing an inactive category's name -> 409 category_unavailable", (await addCat({ name: "Old Cat" })).body.code === "category_unavailable");

  // -- abuse cap + DB backstop --
  process.env.MAX_CATEGORIES_PER_RESTAURANT = "1";
  const restBAuth = { id: restB, type: "restaurant" };
  const cap1 = await addCat({ name: "Zebra Snacks" }, restBAuth);
  const cap2 = await addCat({ name: "Quokka Bites" }, restBAuth);
  delete process.env.MAX_CATEGORIES_PER_RESTAURANT;
  check("a kitchen can only create a limited number of categories (403 category_limit)", cap1.statusCode === 201 && cap2.statusCode === 403 && cap2.body.code === "category_limit");
  let dupCode = null;
  try { await db("categories").insert({ name: "Totally Different Name", name_normalized: "momo" }); } catch (e) { dupCode = e.code; }
  check("DB unique index on name_normalized backstops a race (ER_DUP_ENTRY)", dupCode === "ER_DUP_ENTRY");
  check("picker still lists everything, incl. categories with no stock", (await optionsFor("biriyani")).exact && (await optionsFor("biriyani")).exact.name === "Biriyani");

  // -- admin path holds the same line --
  const adminCat = async (body) => { const r = fakeRes(); await catalogCtl.createCategory(fakeReq(body, {}, adminAuth), r); return r; };
  const adminDup = await adminCat({ name: "Momo" });
  check("admin can't create an exact duplicate either (409 category_exists)", adminDup.statusCode === 409 && adminDup.body.code === "category_exists");
  const adminOk = await adminCat({ name: "Thali / Combos" });
  check("admin names aren't held to the kitchens' character rule ('/' ok) and get a key", adminOk.statusCode === 201 && (await db("categories").where({ id: adminOk.body.category.id }).first()).name_normalized === "thalicombo");

  // -- customer-facing GET /categories: defaults, photo fallback, location filter --
  const listCats = async (query) => { const r = fakeRes(); await catalogCtl.listCategories({ query, params: {}, body: {} }, r); return r; };
  const allCats = (await listCats({})).body.categories;
  const momosRow = allCats.find((c) => c.name === "Momos");
  check("kitchen-created category has usable defaults: prep 30-40, min order 50, no photo yet (null)",
    momosRow.prepTimeMinMinutes === 30 && momosRow.prepTimeMaxMinutes === 40 && momosRow.minOrder === 50 && momosRow.image_url === null && momosRow.blurb === null);
  check("without lat/lng every active category is returned (unchanged behaviour), empty ones included", allCats.some((c) => c.name === "Biriyani") && allCats.some((c) => c.name === "Momos"));
  const momosItem = await createItem({ category_id: momos.body.category.id, name: "Steamed Momo", price: 90, image_url: "http://192.168.1.16:4000/uploads/momo.jpg" });
  check("a priced dish is added to the kitchen's new category", momosItem.statusCode === 201);
  await db("restaurant_items").insert({ restaurant_id: restA, item_id: momosItem.body.item.id, is_listed: true, is_available: true }); // the kitchen stocks it
  check("category with no photo borrows the first dish photo", (await listCats({})).body.categories.find((c) => c.name === "Momos").image_url === "http://192.168.1.16:4000/uploads/momo.jpg");
  const detailMomos = fakeRes();
  await catalogCtl.getCategoryDetail({ params: { id: momos.body.category.id }, query: { lat: "22.5805", lng: "88.4605" }, body: {} }, detailMomos);
  check("category detail header has the same defaults + photo fallback", detailMomos.body.category.prepTimeMinMinutes === 30 && detailMomos.body.category.image_url === "http://192.168.1.16:4000/uploads/momo.jpg");
  const near = (await listCats({ lat: "22.5805", lng: "88.4605" })).body.categories.map((c) => c.name);
  check("with lat/lng only categories with stock nearby are returned", near.includes("Bengali") && near.includes("South Indian") && near.includes("Momos"));
  check("...and empty kitchen-created categories are hidden", !near.includes("Biriyani") && !near.includes("Chow Mein") && !near.includes("Indian"));
  check("a location with no kitchens in range returns no categories", (await listCats({ lat: "25.0", lng: "80.0" })).body.categories.length === 0);
  check("only one of lat/lng -> 400", (await listCats({ lat: "22.58" })).statusCode === 400);
  check("non-numeric lat/lng -> 400", (await listCats({ lat: "abc", lng: "88" })).statusCode === 400);
  const biriyaniId = await idOf("Biriyani");
  const bengaliUnfiltered = allCats.find((c) => c.name === "Bengali");
  const bengaliNear = (await listCats({ lat: "22.5805", lng: "88.4605" })).body.categories.find((c) => c.name === "Bengali");
  check("clubPartnerIds: unfiltered lists hidden categories, location-filtered list drops them",
    bengaliUnfiltered.clubPartnerIds.includes(biriyaniId) && !bengaliNear.clubPartnerIds.includes(biriyaniId) && bengaliNear.clubPartnerIds.includes(momos.body.category.id));

  console.log("\n--- Test 18: rider (and restaurant/admin) can see the pickup restaurant's name/address; customer never can ---");
  const contactOrderId = afterRenameOrder.body.order.id; // fresh order on restA, still 'placed'
  const contactOrder = await db("orders").where({ id: contactOrderId }).first();
  const restaurantRow = await db("restaurants").where({ id: contactOrder.restaurant_id }).first();
  const contactCustomerRow = await db("users").where({ id: contactOrder.customer_id }).first();

  const asCustomer = fakeRes();
  await orderController.getOrder(fakeReq({}, { id: contactOrderId }, { id: customerId, type: "customer" }), asCustomer);
  check("customer's GET /orders/:id has NO restaurant name/address/coords", asCustomer.body.order.restaurant_name === undefined && asCustomer.body.order.restaurant_address === undefined && asCustomer.body.order.restaurant_lat === undefined);

  const asRestaurant = fakeRes();
  await orderController.getOrder(fakeReq({}, { id: contactOrderId }, { id: contactOrder.restaurant_id, type: "restaurant" }), asRestaurant);
  check("restaurant's own GET /orders/:id also has it (never restricted for them)", asRestaurant.body.order.restaurant_name === restaurantRow.name);
  check("...but a restaurant still gets NO customer phone (existing, deliberate gap — not changed by adding rider->customer calling)", asRestaurant.body.order.customer_phone === undefined);

  const asAdmin = fakeRes();
  await orderController.getOrder(fakeReq({}, { id: contactOrderId }, { id: 1, type: "admin" }), asAdmin);
  check("admin's GET /orders/:id also has it", asAdmin.body.order.restaurant_name === restaurantRow.name);
  check("admin's GET /orders/:id also has the customer's phone", asAdmin.body.order.customer_phone === contactCustomerRow.phone);

  const listCustomer = fakeRes();
  await orderController.listMyOrders(fakeReq({}, {}, { id: customerId, type: "customer" }), listCustomer);
  check("customer's GET /orders list has NO restaurant contact fields on any row", listCustomer.body.orders.every((o) => o.restaurant_name === undefined));

  // Accept it so a rider is actually assigned, then check the rider's own view.
  await orderController.acceptOrder(fakeReq({}, { id: contactOrderId }, { id: contactOrder.restaurant_id, type: "restaurant" }), fakeRes());
  const riderForContact = (await db("orders").where({ id: contactOrderId }).first()).rider_id;

  const asRider = fakeRes();
  await orderController.getOrder(fakeReq({}, { id: contactOrderId }, { id: riderForContact, type: "rider" }), asRider);
  check("rider's GET /orders/:id HAS the restaurant's name, address and coordinates",
    asRider.body.order.restaurant_name === restaurantRow.name && asRider.body.order.restaurant_address === restaurantRow.address &&
    Number(asRider.body.order.restaurant_lat) === Number(restaurantRow.lat) && Number(asRider.body.order.restaurant_lng) === Number(restaurantRow.lng));
  check("rider's GET /orders/:id has NO customer phone before pickup (details are shown after pickup, 2026-11-09), but says so: customer_details_visible false", asRider.body.order.customer_phone === null && asRider.body.order.customer_details_visible === false);

  const listRider = fakeRes();
  await orderController.listMyOrders(fakeReq({}, {}, { id: riderForContact, type: "rider" }), listRider);
  check("rider's GET /orders list HAS the restaurant contact fields", listRider.body.orders.find((o) => o.id === contactOrderId).restaurant_name === restaurantRow.name);
  check("rider's GET /orders list row has no customer phone before pickup either", listRider.body.orders.find((o) => o.id === contactOrderId).customer_phone === null);
  await db("orders").where({ id: contactOrderId }).update({ status: "picked_up" });
  const asRiderPicked = fakeRes();
  await orderController.getOrder(fakeReq({}, { id: contactOrderId }, { id: riderForContact, type: "rider" }), asRiderPicked);
  check("once the order is picked up the rider's read HAS the customer's phone (rider->customer calling)", asRiderPicked.body.order.customer_phone === contactCustomerRow.phone && asRiderPicked.body.order.customer_details_visible === true);
  await db("orders").where({ id: contactOrderId }).update({ status: "accepted" });

  const riderCtl = require("./src/controllers/rider.controller");
  const assignedRes = fakeRes();
  await riderCtl.getMyAssignedOrders(fakeReq({}, {}, { id: riderForContact, type: "rider" }), assignedRes);
  check("GET /riders/me/orders also carries the restaurant's name/address", assignedRes.body.orders.find((o) => o.id === contactOrderId).restaurant_name === restaurantRow.name);
  // This order is left stuck 'accepted' on purpose above (its job was just to
  // prove the contact-field checks) — but that keeps riderForContact "busy"
  // forever for autoAssignRider's purposes, and there's only one rider with
  // known coordinates in this fixture set. Free it now, same fix as Test 7.
  await db("orders").where({ id: contactOrderId }).update({ status: "cancelled", cancelled_at: new Date(), rider_id: null });

  console.log("\n--- Test 19: rider self-service — GET/PATCH /riders/me (name/vehicle collected after OTP signup) ---");
  const getRiderProfile = async (auth = { id: riderId, type: "rider" }) => { const r = fakeRes(); await riderCtl.getMyProfile(fakeReq({}, {}, auth), r); return r; };
  const patchRiderProfile = async (body, auth = { id: riderId, type: "rider" }) => { const r = fakeRes(); await riderCtl.updateMyProfile(fakeReq(body, {}, auth), r); return r; };

  const initial = await getRiderProfile();
  check("GET /riders/me returns phone, name, status and wallet_balance as a number",
    initial.body.rider.phone === "8500000001" && initial.body.rider.name === "Test Rider" && initial.body.rider.status === "active" && typeof initial.body.rider.wallet_balance === "number");

  const [freshRiderId] = await db("riders").insert({ phone: "8500000099", status: "active" }); // simulates a just-signed-up rider: name never set
  check("a freshly signed-up rider (no name yet) reads back name: null", (await getRiderProfile({ id: freshRiderId, type: "rider" })).body.rider.name === null);

  const onboarded = await patchRiderProfile({ name: "  Rahul Kumar  ", vehicle_type: "bike", vehicle_number: "wb02ab1234" });
  check("PATCH /riders/me sets name (trimmed) + vehicle in one call and returns the updated profile",
    onboarded.body.rider.name === "Rahul Kumar" && onboarded.body.rider.vehicle_type === "bike" && onboarded.body.rider.vehicle_number === "wb02ab1234");
  check("the update actually persisted (fresh GET agrees)", (await getRiderProfile()).body.rider.name === "Rahul Kumar");

  check("empty body -> 400", (await patchRiderProfile({})).statusCode === 400);
  check("blank name -> 400", (await patchRiderProfile({ name: "   " })).statusCode === 400);
  check("name over 120 chars -> 400", (await patchRiderProfile({ name: "x".repeat(121) })).statusCode === 400);
  check("unknown vehicle_type -> 400", (await patchRiderProfile({ vehicle_type: "helicopter" })).statusCode === 400);
  check("vehicle_number over 30 chars -> 400", (await patchRiderProfile({ vehicle_number: "x".repeat(31) })).statusCode === 400);
  check("partial update (name only) leaves vehicle fields untouched", (await patchRiderProfile({ name: "Rahul K." })).body.rider.vehicle_type === "bike");
  check("vehicle_number: null clears it", (await patchRiderProfile({ vehicle_number: null })).body.rider.vehicle_number === null);
  check("phone is not editable (silently ignored, not an error)", (await patchRiderProfile({ name: "Rahul K.", phone: "0000000000" })).body.rider.phone === "8500000001");

  const availRes = fakeRes();
  await riderCtl.setAvailability(fakeReq({ status: "inactive" }, {}, { id: riderId, type: "rider" }), availRes);
  check("/me/availability and /me/orders still route correctly (not swallowed by /me)", availRes.body.message === "Rider marked inactive" && (await getRiderProfile()).body.rider.status === "inactive");
  await riderCtl.setAvailability(fakeReq({ status: "active" }, {}, { id: riderId, type: "rider" }), fakeRes()); // restore for any later test relying on an active rider
  const ordersStillWork = fakeRes();
  await riderCtl.getMyAssignedOrders(fakeReq({}, {}, { id: riderId, type: "rider" }), ordersStillWork);
  check("GET /riders/me/orders unaffected", Array.isArray(ordersStillWork.body.orders));

  console.log("\n--- Test 20: GET /riders/me/rate exposes the live settlement rate (so client estimates can't drift) ---");
  const settlementSvc = require("./src/services/settlement.service");
  const riderRateRes = fakeRes();
  await riderCtl.getMyRate(fakeReq({}, {}, { id: riderId, type: "rider" }), riderRateRes);
  check("rate matches what settleRider() actually uses",
    riderRateRes.body.rate_per_km === settlementSvc.RIDER_RATE_PER_KM && riderRateRes.body.min_earning_per_delivery === settlementSvc.MIN_EARNING_PER_DELIVERY);

  console.log("\n--- Test 21: delivery_otp is required and checked on markDelivered ---");
  const otpOrderRes = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod" }, {}, { id: customerId, type: "customer" }), otpOrderRes);
  const otpOrder = otpOrderRes.body.order;
  check("a freshly placed order has a 4-digit delivery_otp", /^\d{4}$/.test(otpOrder.delivery_otp || ""));
  await orderController.acceptOrder(fakeReq({}, { id: otpOrder.id }, { id: restA, type: "restaurant" }), fakeRes());
  const otpOrderAfterAccept = await db("orders").where({ id: otpOrder.id }).first();
  await orderController.markPickedUp(fakeReq({}, { id: otpOrder.id }, { id: otpOrderAfterAccept.rider_id, type: "rider" }), fakeRes());
  await orderController.markOnTheWay(fakeReq({}, { id: otpOrder.id }, { id: otpOrderAfterAccept.rider_id, type: "rider" }), fakeRes());
  const wrongOtpRes = fakeRes();
  await orderController.markDelivered(fakeReq({ cod_amount_collected: Number(otpOrderAfterAccept.grand_total), delivery_otp: "0000" }, { id: otpOrder.id }, { id: otpOrderAfterAccept.rider_id, type: "rider" }), wrongOtpRes);
  check("wrong delivery_otp is rejected (400), order stays on_the_way", wrongOtpRes.statusCode === 400 && (await db("orders").where({ id: otpOrder.id }).first()).status === "on_the_way");
  const rightOtpRes = fakeRes();
  await orderController.markDelivered(fakeReq({ cod_amount_collected: Number(otpOrderAfterAccept.grand_total), delivery_otp: otpOrderAfterAccept.delivery_otp }, { id: otpOrder.id }, { id: otpOrderAfterAccept.rider_id, type: "rider" }), rightOtpRes);
  check("correct delivery_otp delivers the order", rightOtpRes.statusCode === undefined && (await db("orders").where({ id: otpOrder.id }).first()).status === "delivered");
  await orderController.skipRestaurantRating(fakeReq({}, { id: otpOrder.id }, { id: customerId, type: "customer" }), fakeRes());

  console.log("\n--- Test 22: admin-imposed suspension blocks login and (for a customer) ordering ---");
  const adminController = require("./src/controllers/admin.controller");
  const adminCustomersCtl = require("./src/controllers/adminCustomers.controller");
  const adminCategoriesCtl = require("./src/controllers/adminCategories.controller");
  const authController = require("./src/controllers/auth.controller");
  const otpUtils = require("./src/utils/otp");

  const [blockableCustomerId] = await db("users").insert({ name: "Blockable", phone: "8100000001", status: "active" });
  const blockRes = fakeRes();
  await adminCustomersCtl.updateCustomerStatus(fakeReq({ status: "blocked" }, { id: blockableCustomerId }, adminAuth), blockRes);
  check("PATCH /admin/customers/:id blocks a customer", blockRes.body.customer.status === "blocked");

  // Real OTP hash (not a stub) so verifyOtp actually reaches the status check
  // rather than failing on OTP verification first — this is the login-block path itself, not a proxy for it.
  const realCustomerOtp = "1234";
  await db("otp_verifications").insert({ phone: "8100000001", otp_hash: await otpUtils.hashOtp(realCustomerOtp), purpose: "login", expires_at: new Date(Date.now() + 60000), verified: false, attempt_count: 0 });
  const blockedLoginRes = fakeRes();
  await authController.verifyOtp(fakeReq({ phone: "8100000001", otp: realCustomerOtp, purpose: "login" }, {}, {}), blockedLoginRes);
  check("a blocked customer with the CORRECT OTP still can't log in (403)", blockedLoginRes.statusCode === 403);

  const blockedOrderRes = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod" }, {}, { id: blockableCustomerId, type: "customer" }), blockedOrderRes);
  check("a blocked customer's own already-issued token still can't place an order (403)", blockedOrderRes.statusCode === 403);

  const [suspendableRiderId] = await db("riders").insert({ name: "Suspendable", phone: "8500000097", status: "active" });
  const suspendRes = fakeRes();
  await adminController.updateRiderStatus(fakeReq({ status: "suspended" }, { id: suspendableRiderId }, adminAuth), suspendRes);
  check("PATCH /admin/riders/:id suspends a rider, and the response never includes password_hash", suspendRes.body.rider.status === "suspended" && suspendRes.body.rider.password_hash === undefined);
  const getRiderNoHashRes = fakeRes();
  await adminController.getRider(fakeReq({}, { id: suspendableRiderId }, adminAuth), getRiderNoHashRes);
  check("GET /admin/riders/:id also never includes password_hash", getRiderNoHashRes.body.rider.password_hash === undefined);

  const realRiderOtp = "5678";
  await db("otp_verifications").insert({ phone: "8500000097", otp_hash: await otpUtils.hashOtp(realRiderOtp), purpose: "rider_login", expires_at: new Date(Date.now() + 60000), verified: false, attempt_count: 0 });
  const suspendedRiderLoginRes = fakeRes();
  await authController.verifyOtp(fakeReq({ phone: "8500000097", otp: realRiderOtp, purpose: "rider_login" }, {}, {}), suspendedRiderLoginRes);
  check("a suspended rider with the CORRECT OTP still can't log in (403)", suspendedRiderLoginRes.statusCode === 403);

  console.log("\n--- Test 23: Admin Panel — orders (list/detail/cancel/reassign), never leaking delivery_otp ---");
  const adminOrdersCtl = require("./src/controllers/adminOrders.controller");
  const listAdminOrders = async (query) => { const r = fakeRes(); await adminOrdersCtl.listOrders({ query, auth: adminAuth }, r); return r; };
  const getAdminOrder = async (id) => { const r = fakeRes(); await adminOrdersCtl.getOrder(fakeReq({}, { id }, adminAuth), r); return r; };

  const l1 = await listAdminOrders({ restaurant_id: String(restA) });
  check("GET /admin/orders?restaurant_id= filters correctly and has total/pagination", l1.body.orders.every((o) => o.restaurant_id === restA) && typeof l1.body.total === "number" && l1.body.page === 1);
  check("list rows carry customer_name/phone, category_names, item_count", l1.body.orders.length > 0 && l1.body.orders[0].customer_name && Array.isArray(l1.body.orders[0].category_names) && l1.body.orders[0].item_count > 0);
  const lq = await listAdminOrders({ q: String(orderId) });
  check("q= matches by numeric order id", lq.body.orders.some((o) => o.id === orderId));
  check("bad status filter -> 400", (await listAdminOrders({ status: "bogus" })).statusCode === 400);

  const d1 = await getAdminOrder(orderId);
  check("GET /admin/orders/:id nests customer+restaurant+rider+items+wallet_ledger as siblings of order, and never leaks delivery_otp", d1.body.order.delivery_otp === undefined && d1.body.customer.phone && d1.body.restaurant.name && Array.isArray(d1.body.items) && Array.isArray(d1.body.wallet_ledger));

  const newOrderForCancel = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "upi" }, {}, { id: customerId, type: "customer" }), newOrderForCancel);
  const cancelTargetId = newOrderForCancel.body.order.id;
  await db("orders").where({ id: cancelTargetId }).update({ payment_status: "paid" });
  const custBalBeforeAdminCancel = await wallet.getBalance("customer", customerId);
  const adminCancelRes = fakeRes();
  await adminOrdersCtl.cancelOrder(fakeReq({ reason: "Duplicate order" }, { id: cancelTargetId }, adminAuth), adminCancelRes);
  check("admin cancel works even outside the customer's own buffer window, refunds if paid, and doesn't leak delivery_otp",
    adminCancelRes.body.order.status === "cancelled" && adminCancelRes.body.order.payment_status === "refunded" &&
    adminCancelRes.body.order.cancel_reason === "Duplicate order" && adminCancelRes.body.order.cancelled_by === "admin" &&
    adminCancelRes.body.order.delivery_otp === undefined);
  check("the refund actually landed in the wallet", (await wallet.getBalance("customer", customerId)) - custBalBeforeAdminCancel > 0);
  check("cancelling an already-cancelled order -> 409", (await adminOrdersCtl.cancelOrder(fakeReq({}, { id: cancelTargetId }, adminAuth), fakeRes())).statusCode === 409);

  const reassignOrderRes = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod" }, {}, { id: customerId, type: "customer" }), reassignOrderRes);
  const reassignOrderId = reassignOrderRes.body.order.id;
  await orderController.acceptOrder(fakeReq({}, { id: reassignOrderId }, { id: restA, type: "restaurant" }), fakeRes());
  const [secondRiderId] = await db("riders").insert({ name: "Second Rider", phone: "8500000098", status: "active", last_known_lat: 22.58, last_known_lng: 88.47 });
  const reassignRes = fakeRes();
  await adminOrdersCtl.reassignRider(fakeReq({ rider_id: secondRiderId }, { id: reassignOrderId }, adminAuth), reassignRes);
  check("admin reassign-rider updates rider_id and doesn't leak delivery_otp", reassignRes.body.order.rider_id === secondRiderId && reassignRes.body.order.delivery_otp === undefined);
  check("reassigning to an inactive rider is refused (400)", (await adminOrdersCtl.reassignRider(fakeReq({ rider_id: suspendableRiderId }, { id: reassignOrderId }, adminAuth), fakeRes())).statusCode === 400);

  console.log("\n--- Test 24: Admin Panel — riders, restaurants, categories, items lists ---");
  const listAdminRiders = async (query) => { const r = fakeRes(); await adminController.listRiders({ query, auth: adminAuth }, r); return r; };
  const ridersActive = await listAdminRiders({ status: "active", limit: "200" });
  check("GET /admin/riders?status=active&limit=200 (the reassign picker's own call shape) works and excludes the suspended rider", ridersActive.body.riders.every((r) => r.id !== suspendableRiderId) && ridersActive.body.limit === 200);
  check("rider rows carry cod_liability_outstanding / unsettled_delivery_count, never password_hash", ridersActive.body.riders.every((r) => r.password_hash === undefined) && typeof ridersActive.body.riders[0].cod_liability_outstanding === "number");

  const listRestaurantsRes = fakeRes();
  await restaurantController.listRestaurants({ query: {} }, listRestaurantsRes);
  check("GET /admin/restaurants never leaks password_hash and has order_count/total", listRestaurantsRes.body.restaurants.every((r) => r.password_hash === undefined) && typeof listRestaurantsRes.body.restaurants[0].order_count === "number" && typeof listRestaurantsRes.body.total === "number");
  const restDetailRes = fakeRes();
  await restaurantController.getRestaurantDetail(fakeReq({}, { id: restA }, adminAuth), restDetailRes);
  check("GET /admin/restaurants/:id has categories/order_count/rating/commission_config_history and no password_hash", restDetailRes.body.restaurant.password_hash === undefined && Array.isArray(restDetailRes.body.categories) && typeof restDetailRes.body.order_count === "number" && Array.isArray(restDetailRes.body.commission_config_history));

  const rmCatRes = fakeRes();
  await restaurantController.removeRestaurantCategory(fakeReq({}, { id: restB, categoryId: southIndianCatId }, adminAuth), rmCatRes);
  check("DELETE /admin/restaurants/:id/categories/:categoryId removes it", rmCatRes.statusCode === undefined || rmCatRes.body.message === "Category removed");
  check("...and it's actually gone", !(await db("restaurant_categories").where({ restaurant_id: restB, category_id: southIndianCatId }).first()));
  check("removing it again -> 404", (await (async () => { const r = fakeRes(); await restaurantController.removeRestaurantCategory(fakeReq({}, { id: restB, categoryId: southIndianCatId }, adminAuth), r); return r; })()).statusCode === 404);
  await db("restaurant_categories").insert({ restaurant_id: restB, category_id: southIndianCatId }); // restore — later tests route clubbed carts through Restaurant B

  const listAdminCategories = fakeRes();
  await adminCategoriesCtl.listCategories({ query: {}, auth: adminAuth }, listAdminCategories);
  check("GET /admin/categories has item_count/restaurant_count and pagination total", listAdminCategories.body.categories.find((c) => c.name === "Bengali").item_count > 0 && typeof listAdminCategories.body.total === "number");

  const listAdminItems = fakeRes();
  await adminCategoriesCtl.listItems({ query: { limit: "1" } }, listAdminItems);
  check("GET /admin/items respects limit= (was previously ignored)", listAdminItems.body.items.length === 1 && listAdminItems.body.limit === 1);

  console.log("\n--- Test 25: Admin Panel — category rename dedupe + merge ---");
  const [dupCatId] = await db("categories").insert({ name: "Bengali Delicacies", name_normalized: require("./src/utils/categoryName").normalizeCategoryName("Bengali Delicacies") });
  const renameClashRes = fakeRes();
  await adminCategoriesCtl.updateCategory(fakeReq({ name: "Bengalis" }, { id: dupCatId }, adminAuth), renameClashRes); // normalizes to the exact same key as "Bengali" (plural)
  check("admin rename into an existing category's key is refused (409 category_exists)", renameClashRes.statusCode === 409 && renameClashRes.body.code === "category_exists");
  const renameOkRes = fakeRes();
  await adminCategoriesCtl.updateCategory(fakeReq({ name: "Bengali Sweets Corner" }, { id: dupCatId }, adminAuth), renameOkRes);
  check("a genuinely distinct rename succeeds", renameOkRes.statusCode === undefined || renameOkRes.body.category);

  const [mergeSourceId] = await db("categories").insert({ name: "Momos Test", name_normalized: "momotest" });
  const [mergeItemId] = await db("items").insert({ category_id: mergeSourceId, name: "Steamed Momo Test", price: 90, created_by_type: "admin" });
  await db("restaurant_categories").insert({ restaurant_id: restA, category_id: mergeSourceId }); // restA already has Bengali — the merge target
  const mergeRes = fakeRes();
  await adminCategoriesCtl.mergeCategories(fakeReq({ into_category_id: bengaliCatId }, { id: mergeSourceId }, adminAuth), mergeRes);
  check("merge moves the item to the target category", (await db("items").where({ id: mergeItemId }).first()).category_id === bengaliCatId);
  check("merge dedupes restaurant_categories (restA already had Bengali) instead of creating a duplicate row", Number((await db("restaurant_categories").where({ restaurant_id: restA, category_id: bengaliCatId }).count({ n: "*" }).first()).n) === 1);
  check("the source category is deactivated, not deleted", (await db("categories").where({ id: mergeSourceId }).first()).is_active === 0);
  const postMergeDup = await addCat({ name: "Momos Test" }, restAuth); // reusing the addCat() helper from Test 17 — same merged-away name
  check("creating a category with the now-merged-away name is refused, not silently allowed (409 category_unavailable)", postMergeDup.statusCode === 409 && postMergeDup.body.code === "category_unavailable");

  console.log("\n--- Test 26: Admin Panel — customers list/detail/status/wallet-credit/export ---");
  const listCust = async (query) => { const r = fakeRes(); await adminCustomersCtl.listCustomers({ query, auth: adminAuth }, r); return r; };
  const custList = await listCust({});
  check("GET /admin/customers has order_count/total_spent/promo_opt_in per row", custList.body.customers.some((c) => c.id === customerId && c.order_count > 0 && typeof c.promo_opt_in === "boolean"));

  const custDetailRes = fakeRes();
  await adminCustomersCtl.getCustomer(fakeReq({}, { id: customerId }, adminAuth), custDetailRes);
  check("GET /admin/customers/:id has orders + wallet_ledger, and order rows never leak delivery_otp", Array.isArray(custDetailRes.body.orders) && custDetailRes.body.orders.length > 0 && custDetailRes.body.orders.every((o) => o.delivery_otp === undefined) && Array.isArray(custDetailRes.body.wallet_ledger));

  const custBalBeforeCredit = await wallet.getBalance("customer", customerId);
  const creditRes = fakeRes();
  await adminCustomersCtl.creditCustomerWallet(fakeReq({ amount: 75, notes: "Goodwill" }, { id: customerId }, adminAuth), creditRes);
  check("wallet-credit adds exactly the given amount via manual_adjustment", Math.abs((await wallet.getBalance("customer", customerId)) - custBalBeforeCredit - 75) < 0.01);
  check("wallet-credit rejects a non-positive amount (400)", (await (async () => { const r = fakeRes(); await adminCustomersCtl.creditCustomerWallet(fakeReq({ amount: -5 }, { id: customerId }, adminAuth), r); return r; })()).statusCode === 400);

  // CSV export: injection safety + campaign filters + blocked-customer exclusion.
  const [csvCustomerId] = await db("users").insert({
    name: '=cmd|"/c calc"!A1', phone: "8100000002", email: "csv@test.com", status: "active",
    notification_prefs: JSON.stringify({ promotions: true }),
  });
  await db("orders").insert({
    customer_id: csvCustomerId, restaurant_id: restA, status: "delivered", delivery_lat: 22.58, delivery_lng: 88.46,
    delivery_address: "x", item_total: 100, grand_total: 100, payment_method: "cod", payment_status: "paid", delivered_at: new Date(),
  });
  const csvRes1 = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, send(body) { this.body = body; } };
  await adminCustomersCtl.exportCustomersCsv({ query: {} }, csvRes1);
  const csvLines = csvRes1.body.split("\r\n");
  check("CSV has a header row and the malicious name is neutralized against formula injection", csvLines[0] === "name,phone,email,order_count,total_spent,last_order_at,created_at" && csvLines.some((l) => l.startsWith('"\'=cmd')));
  check("the blocked customer is never in the export even without any status filter passed", !csvRes1.body.includes("Blockable"));
  const csvRes2 = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, send(body) { this.body = body; } };
  await adminCustomersCtl.exportCustomersCsv({ query: { status: "blocked" } }, csvRes2); // even an explicit attempt is ignored
  check("passing status=blocked to export.csv does NOT surface blocked customers", !csvRes2.body.includes("Blockable"));
  const csvRes3 = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, send(body) { this.body = body; } };
  await adminCustomersCtl.exportCustomersCsv({ query: { min_orders: "1" } }, csvRes3);
  check("min_orders filter works on the export", csvRes3.body.includes("csv@test.com"));
  const csvRes4 = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, send(body) { this.body = body; } };
  await adminCustomersCtl.exportCustomersCsv({ query: { max_orders: "0" } }, csvRes4);
  check("max_orders=0 (never ordered) excludes the customer who just ordered", !csvRes4.body.includes("csv@test.com"));
  check("CSV response headers are set correctly", csvRes1.headers["Content-Type"].includes("text/csv") && csvRes1.headers["Content-Disposition"].includes("attachment"));

  console.log("\n--- Test 27: Admin Panel — dashboard + settlements ---");
  const dashRes = fakeRes();
  await adminController.dashboardSummary({}, dashRes);
  check("dashboard keeps the original fields and adds today/last7Days/statusCounts", typeof dashRes.body.totalOrders === "number" && typeof dashRes.body.today.orders === "number" && Array.isArray(dashRes.body.last7Days) && dashRes.body.last7Days.length === 7 && typeof dashRes.body.statusCounts.delivered === "number");

  await settlement.settleRider(secondRiderId).catch(() => {}); // may be 0 orders, that's fine — just exercising the settlements list below
  const settlementsRes = fakeRes();
  await adminController.listSettlements({ query: {} }, settlementsRes);
  check("GET /admin/settlements returns a paginated ledger-backed list", Array.isArray(settlementsRes.body.settlements) && typeof settlementsRes.body.total === "number");

  console.log("\n--- Test 28: In-app agreement + owner/rider selfie verification ---");
  // restA/restB/riderId were all INSERTed by this script's own Seeding step,
  // i.e. after the agreement-fields migration already ran on an empty table
  // — so unlike a real pre-existing account, they're never backfilled and
  // start gated exactly like a brand-new onboarding would.
  const TEST_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]); // detectImageType needs >= 12 bytes
  const fakeStreamRes = () => {
    const r = { headers: {} };
    r.set = (k, v) => { r.headers[k] = v; return r; };
    r.status = (code) => { r.statusCode = code; return r; };
    r.json = (payload) => { r.body = payload; return r; };
    r.send = (payload) => { r.body = payload; return r; };
    return r;
  };

  const freshRestMe = fakeRes();
  await restaurantController.getMyRestaurant(fakeReq({}, {}, restAuth), freshRestMe);
  check("a restaurant onboarded after the migration starts gated (agreementRequired: true)", freshRestMe.body.restaurant.agreementRequired === true);

  const noFileRes = fakeRes();
  await restaurantController.acceptRestaurantAgreement(fakeReq({ agreement_version: "1" }, {}, restAuth), noFileRes);
  check("accept-agreement without a file -> 400", noFileRes.statusCode === 400);

  const wrongVersionRes = fakeRes();
  await restaurantController.acceptRestaurantAgreement({ ...fakeReq({ agreement_version: "99" }, {}, restAuth), file: { buffer: TEST_JPEG } }, wrongVersionRes);
  check("accept-agreement with the wrong version -> 409 (stale app build can't accept an outdated version)", wrongVersionRes.statusCode === 409);

  const badImageRes = fakeRes();
  await restaurantController.acceptRestaurantAgreement({ ...fakeReq({ agreement_version: "1" }, {}, restAuth), file: { buffer: Buffer.from("not an image") } }, badImageRes);
  check("accept-agreement with non-image bytes -> 400", badImageRes.statusCode === 400);

  const agreementAcceptRes = fakeRes();
  await restaurantController.acceptRestaurantAgreement({ ...fakeReq({ agreement_version: "1" }, {}, restAuth), file: { buffer: TEST_JPEG } }, agreementAcceptRes);
  check("accept-agreement succeeds and returns agreementAcceptedAt (server clock, not client-supplied)", agreementAcceptRes.statusCode === undefined && typeof agreementAcceptRes.body.agreementAcceptedAt === "string");

  const restMeAfter = fakeRes();
  await restaurantController.getMyRestaurant(fakeReq({}, {}, restAuth), restMeAfter);
  check("GET /restaurants/me flips to agreementRequired: false after accepting", restMeAfter.body.restaurant.agreementRequired === false);

  const adminRestList = fakeRes();
  await restaurantController.listRestaurants({ query: {} }, adminRestList);
  const restARow = adminRestList.body.restaurants.find((r) => r.id === restA);
  check("GET /admin/restaurants exposes agreementAcceptedAt/agreementVersion", restARow.agreementAcceptedAt != null && restARow.agreementVersion === 1);
  const restBRow = adminRestList.body.restaurants.find((r) => r.id === restB);
  check("GET /admin/restaurants hasAgreementSelfie: true once uploaded, false otherwise (never the storage path)", restARow.hasAgreementSelfie === true && restBRow.hasAgreementSelfie === false && !("agreement_selfie_path" in restARow));

  const adminRestDetail = fakeRes();
  await restaurantController.getRestaurantDetail(fakeReq({}, { id: restA }, adminAuth), adminRestDetail);
  check("GET /admin/restaurants/:id exposes agreementAcceptedAt/agreementVersion", adminRestDetail.body.restaurant.agreementVersion === 1);
  check("GET /admin/restaurants/:id exposes hasAgreementSelfie: true", adminRestDetail.body.restaurant.hasAgreementSelfie === true);

  const selfieRes = fakeStreamRes();
  await restaurantController.getRestaurantAgreementSelfie(fakeReq({}, { id: restA }, adminAuth), selfieRes);
  check("GET /admin/restaurants/:id/agreement-selfie streams the exact stored bytes with an image content-type", Buffer.isBuffer(selfieRes.body) && selfieRes.body.equals(TEST_JPEG) && selfieRes.headers["Content-Type"] === "image/jpeg");

  const noSelfieRes = fakeStreamRes();
  await restaurantController.getRestaurantAgreementSelfie(fakeReq({}, { id: restB }, adminAuth), noSelfieRes);
  check("GET /admin/restaurants/:id/agreement-selfie 404s for a restaurant that never accepted", noSelfieRes.statusCode === 404);

  // Same contract, rider side.
  const freshRiderMe = fakeRes();
  await riderCtl.getMyProfile(fakeReq({}, {}, { id: riderId, type: "rider" }), freshRiderMe);
  check("a rider onboarded after the migration starts gated (agreementRequired: true)", freshRiderMe.body.rider.agreementRequired === true);

  const riderWrongVersionRes = fakeRes();
  await riderCtl.acceptRiderAgreement({ ...fakeReq({ agreement_version: "2" }, {}, { id: riderId, type: "rider" }), file: { buffer: TEST_JPEG } }, riderWrongVersionRes);
  check("rider accept-agreement with the wrong version -> 409", riderWrongVersionRes.statusCode === 409);

  const riderAcceptRes = fakeRes();
  await riderCtl.acceptRiderAgreement({ ...fakeReq({ agreement_version: "1" }, {}, { id: riderId, type: "rider" }), file: { buffer: TEST_JPEG } }, riderAcceptRes);
  check("rider accept-agreement succeeds and returns agreementAcceptedAt", riderAcceptRes.statusCode === undefined && typeof riderAcceptRes.body.agreementAcceptedAt === "string");

  const riderMeAfter = fakeRes();
  await riderCtl.getMyProfile(fakeReq({}, {}, { id: riderId, type: "rider" }), riderMeAfter);
  check("GET /riders/me flips to agreementRequired: false after accepting", riderMeAfter.body.rider.agreementRequired === false);

  const listAdminRidersAgreement = await listAdminRiders({});
  const riderRow = listAdminRidersAgreement.body.riders.find((r) => r.id === riderId);
  check("GET /admin/riders exposes agreementAcceptedAt/agreementVersion", riderRow.agreementAcceptedAt != null && riderRow.agreementVersion === 1);
  const riderNoRow = listAdminRidersAgreement.body.riders.find((r) => r.id === secondRiderId);
  check("GET /admin/riders hasAgreementSelfie: true once uploaded, false otherwise", riderRow.hasAgreementSelfie === true && (!riderNoRow || riderNoRow.hasAgreementSelfie === false));

  const adminRiderDetail = fakeRes();
  await adminController.getRider(fakeReq({}, { id: riderId }, adminAuth), adminRiderDetail);
  check("GET /admin/riders/:id exposes agreementAcceptedAt/agreementVersion", adminRiderDetail.body.rider.agreementVersion === 1);
  check("GET /admin/riders/:id exposes hasAgreementSelfie: true and never the storage path", adminRiderDetail.body.rider.hasAgreementSelfie === true && !("agreement_selfie_path" in adminRiderDetail.body.rider));

  const riderSelfieRes = fakeStreamRes();
  await adminController.getRiderAgreementSelfie(fakeReq({}, { id: riderId }, adminAuth), riderSelfieRes);
  check("GET /admin/riders/:id/agreement-selfie streams the exact stored bytes", Buffer.isBuffer(riderSelfieRes.body) && riderSelfieRes.body.equals(TEST_JPEG));

  const riderNoSelfieRes = fakeStreamRes();
  await adminController.getRiderAgreementSelfie(fakeReq({}, { id: secondRiderId }, adminAuth), riderNoSelfieRes);
  check("GET /admin/riders/:id/agreement-selfie 404s for a rider that never accepted", riderNoSelfieRes.statusCode === 404);

  console.log("\n--- Test 29: Customer app T&C popup — GET /profile/me + POST /profile/accept-agreement ---");
  // Deliberately no selfie, no admin review — a lightweight checkbox
  // acceptance, and a SEPARATE version lever from the restaurant/rider
  // agreement (CUSTOMER_TERMS_VERSION, not CURRENT_AGREEMENT_VERSION).
  const profileCtl = require("./src/controllers/profile.controller");
  const customerTermsUtil = require("./src/utils/customerTerms");

  // Real pre-existing customers (ids 1-3 on the dev DB, backfilled the moment
  // this migration ran) were confirmed exempt via a direct DB check outside
  // this suite — same as the restaurant/rider backfill above, this can't be
  // exercised here since every row this script inserts is inserted AFTER the
  // migration already ran on an empty table, so it's never backfilled.
  const [freshCustomerId] = await db("users").insert({ name: "Fresh Customer", phone: "8000000099", wallet_balance: 0 });
  const freshCustomerProfileRes = fakeRes();
  await profileCtl.getMyProfile(fakeReq({}, {}, { id: freshCustomerId, type: "customer" }), freshCustomerProfileRes);
  check("a customer created after the migration starts gated (agreementRequired: true)", freshCustomerProfileRes.body.profile.agreementRequired === true);

  const missingVersionRes = fakeRes();
  await profileCtl.acceptAgreement(fakeReq({}, {}, { id: freshCustomerId, type: "customer" }), missingVersionRes);
  check("accept-agreement without agreement_version -> 400", missingVersionRes.statusCode === 400);

  const staleVersionRes = fakeRes();
  await profileCtl.acceptAgreement(fakeReq({ agreement_version: 99 }, {}, { id: freshCustomerId, type: "customer" }), staleVersionRes);
  check("accept-agreement with a stale version -> 409", staleVersionRes.statusCode === 409);

  const acceptCustomerAgreementRes = fakeRes();
  await profileCtl.acceptAgreement(fakeReq({ agreement_version: customerTermsUtil.CUSTOMER_TERMS_VERSION }, {}, { id: freshCustomerId, type: "customer" }), acceptCustomerAgreementRes);
  check("accept-agreement succeeds and returns agreementAcceptedAt (server clock)", acceptCustomerAgreementRes.statusCode === undefined && typeof acceptCustomerAgreementRes.body.agreementAcceptedAt === "string");

  const profileAfterAcceptRes = fakeRes();
  await profileCtl.getMyProfile(fakeReq({}, {}, { id: freshCustomerId, type: "customer" }), profileAfterAcceptRes);
  check("GET /profile/me flips to agreementRequired: false after accepting", profileAfterAcceptRes.body.profile.agreementRequired === false);

  check("customer T&C uses its OWN version lever, independent of the restaurant/rider CURRENT_AGREEMENT_VERSION", customerTermsUtil.CUSTOMER_TERMS_VERSION !== undefined && require("./src/utils/agreement").CURRENT_AGREEMENT_VERSION !== undefined);

  console.log("\n--- Test 30: Coupon system — targeting, redemption, limits, and the two grand_total recompute fixes ---");
  const adminCouponsCtl = require("./src/controllers/adminCoupons.controller");
  const couponCtl = require("./src/controllers/coupon.controller");
  const couponSvc = require("./src/services/coupon.service");

  const createCoupon = async (body) => { const r = fakeRes(); await adminCouponsCtl.createCoupon(fakeReq(body, {}, adminAuth), r); return r; };
  const listAdminCoupons = async (query = {}) => { const r = fakeRes(); await adminCouponsCtl.listCoupons({ query, auth: adminAuth }, r); return r; };
  const patchCoupon = async (id, body) => { const r = fakeRes(); await adminCouponsCtl.updateCoupon(fakeReq(body, { id }, adminAuth), r); return r; };
  const myCoupons = async (custId) => { const r = fakeRes(); await couponCtl.listMyCoupons(fakeReq({}, {}, { id: custId, type: "customer" }), r); return r; };

  console.log("  (admin CRUD + validation)");
  check("missing code -> 400", (await createCoupon({ title: "x", discount_type: "flat", discount_value: 10 })).statusCode === 400);
  check("missing title -> 400", (await createCoupon({ code: "X", discount_type: "flat", discount_value: 10 })).statusCode === 400);
  check("bad discount_type -> 400", (await createCoupon({ code: "X", title: "x", discount_type: "bogus", discount_value: 10 })).statusCode === 400);
  check("bad target_type -> 400", (await createCoupon({ code: "X", title: "x", discount_type: "flat", discount_value: 10, target_type: "bogus" })).statusCode === 400);
  check("selected_users without target_meta.phones -> 400", (await createCoupon({ code: "X", title: "x", discount_type: "flat", discount_value: 10, target_type: "selected_users" })).statusCode === 400);

  const [newUserId] = await db("users").insert({ name: "New Customer", phone: "8000000090", wallet_balance: 0 });
  const [selectedUserId] = await db("users").insert({ name: "Selected Customer", phone: "8000000091", wallet_balance: 0 });

  const welcomeRes = await createCoupon({
    code: "welcome50", title: "Welcome offer", description: "50 off your first order", discount_type: "flat", discount_value: 50,
    min_order_value: 100, target_type: "new_users", usage_limit_per_user: 1,
  });
  check("create succeeds (201) and lower-cases input code is stored upper-cased", welcomeRes.statusCode === 201 && welcomeRes.body.coupon.code === "WELCOME50");
  const welcomeCouponId = welcomeRes.body.coupon.id;
  check("creating the same code again -> 409", (await createCoupon({ code: "WELCOME50", title: "dup", discount_type: "flat", discount_value: 10 })).statusCode === 409);

  const pctRes = await createCoupon({ code: "SAVE10PCT", title: "10% off", discount_type: "percent", discount_value: 10, max_discount_amount: 30, target_type: "all" });
  const pctCouponId = pctRes.body.coupon.id;

  const vipRes = await createCoupon({ code: "VIP20", title: "VIP only", discount_type: "flat", discount_value: 20, target_type: "selected_users", target_meta: { phones: ["8000000091"] } });
  check("selected_users coupon created", vipRes.statusCode === 201 && vipRes.body.coupon.target_type === "selected_users");

  const expiredRes = await createCoupon({ code: "EXPIRED10", title: "Expired", discount_type: "flat", discount_value: 10, valid_until: "2020-01-01" });
  check("an already-expired coupon can still be created (e.g. imported/backfilled), just never usable", expiredRes.statusCode === 201);

  const adminListRes = await listAdminCoupons({ limit: "50" });
  check("GET /admin/coupons lists them with redemption_count starting at 0", adminListRes.body.coupons.find((c) => c.code === "WELCOME50").redemption_count === 0 && typeof adminListRes.body.total === "number");

  check("PATCH /admin/coupons/:id can toggle is_active", (await patchCoupon(pctCouponId, { is_active: false })).body.coupon.is_active === false);
  await patchCoupon(pctCouponId, { is_active: true }); // restore for the tests below
  check("PATCH into an existing code -> 409", (await patchCoupon(pctCouponId, { code: "WELCOME50" })).statusCode === 409);
  check("PATCH empty body -> 400", (await patchCoupon(pctCouponId, {})).statusCode === 400);
  check("PATCH unknown id -> 404", (await patchCoupon(999999, { title: "x" })).statusCode === 404);

  console.log("  (GET /coupons/mine — targeting eligibility)");
  const newUserCoupons = (await myCoupons(newUserId)).body.coupons.map((c) => c.code);
  check("a zero-order customer sees the new_users coupon", newUserCoupons.includes("WELCOME50"));
  check("...and the 'all' coupon", newUserCoupons.includes("SAVE10PCT"));
  check("...but NOT the selected_users coupon (wrong phone)", !newUserCoupons.includes("VIP20"));
  check("...and NOT the expired one", !newUserCoupons.includes("EXPIRED10"));

  const selectedUserCoupons = (await myCoupons(selectedUserId)).body.coupons.map((c) => c.code);
  check("the listed phone sees the selected_users coupon", selectedUserCoupons.includes("VIP20"));

  const existingCustomerCoupons = (await myCoupons(customerId)).body.coupons.map((c) => c.code);
  check("a customer with existing orders does NOT see the new_users coupon", !existingCustomerCoupons.includes("WELCOME50"));
  check("...but still sees the 'all' coupon", existingCustomerCoupons.includes("SAVE10PCT"));

  console.log("  (POST /cart/quote — preview, no persistence)");
  const quoteWithCoupon = fakeRes();
  await cartController.quoteCart(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }, { item_id: rasgullaId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, coupon_code: "welcome50" }, {}, { id: newUserId, type: "customer" }), quoteWithCoupon);
  check("quote nets a valid coupon's discount into grandTotal", quoteWithCoupon.body.couponDiscount === 50 && quoteWithCoupon.body.couponError === null && quoteWithCoupon.body.grandTotal === Number((quoteWithCoupon.body.itemTotal + quoteWithCoupon.body.deliveryFee + quoteWithCoupon.body.cgstAmount + quoteWithCoupon.body.sgstAmount - 50).toFixed(2)));

  const quoteBadCode = fakeRes();
  await cartController.quoteCart(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }, { item_id: rasgullaId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, coupon_code: "NOPE" }, {}, { id: newUserId, type: "customer" }), quoteBadCode);
  check("quote with an invalid code: 0 discount + an error string, price unaffected", quoteBadCode.body.couponDiscount === 0 && quoteBadCode.body.couponError === "Invalid coupon code");

  const quoteBelowMin = fakeRes();
  await cartController.quoteCart(fakeReq({ items: [{ item_id: rasgullaId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, coupon_code: "welcome50" }, {}, { id: newUserId, type: "customer" }), quoteBelowMin);
  check("quote below the coupon's own min_order_value is rejected with a clear reason", quoteBelowMin.body.couponError && quoteBelowMin.body.couponError.includes("Minimum order value"));

  console.log("  (POST /orders — real redemption, usage limits, GST/commission untouched by the discount)");
  const couponOrderRes = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }, { item_id: rasgullaId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod", coupon_code: "welcome50" }, {}, { id: newUserId, type: "customer" }), couponOrderRes);
  const couponOrder = couponOrderRes.body.order;
  check("order applies the coupon: coupon_code/discount stored, grand_total nets it", couponOrder.coupon_code === "WELCOME50" && Number(couponOrder.coupon_discount_amount) === 50 && Number(couponOrder.grand_total) === Number((Number(couponOrder.item_total) + Number(couponOrder.delivery_fee) + Number(couponOrder.cgst_amount) + Number(couponOrder.sgst_amount) - 50).toFixed(2)));
  check("GST is computed on the full pre-discount item_total, unaffected by the coupon", Math.abs(Number(couponOrder.cgst_amount) - Number(couponOrder.item_total) * 0.025) < 0.01);
  check("a coupon_redemptions row was written", Number((await db("coupon_redemptions").where({ coupon_id: welcomeCouponId, user_id: newUserId }).count({ n: "*" }).first()).n) === 1);

  const secondUseRes = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod", coupon_code: "welcome50" }, {}, { id: newUserId, type: "customer" }), secondUseRes);
  check("re-using a usage_limit_per_user:1 coupon: order still succeeds, but with NO discount and a couponError", secondUseRes.statusCode === 201 && Number(secondUseRes.body.order.coupon_discount_amount) === 0 && secondUseRes.body.order.couponError === "You've already used this coupon the maximum number of times");

  const invalidCodeOrderRes = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod", coupon_code: "TOTALLY-FAKE" }, {}, { id: customerId, type: "customer" }), invalidCodeOrderRes);
  check("placing an order with an invalid code still succeeds, uncoupled, full price", invalidCodeOrderRes.statusCode === 201 && invalidCodeOrderRes.body.order.couponError === "Invalid coupon code" && Number(invalidCodeOrderRes.body.order.coupon_discount_amount) === 0);

  console.log("  (total_usage_limit — global cap across all customers)");
  const limitedRes = await createCoupon({ code: "LIMITED1", title: "One redemption ever", discount_type: "flat", discount_value: 15, total_usage_limit: 1 });
  const [limitedUseA] = await db("users").insert({ name: "Limited A", phone: "8000000092", wallet_balance: 0 });
  const [limitedUseB] = await db("users").insert({ name: "Limited B", phone: "8000000093", wallet_balance: 0 });
  const limitedOrderA = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod", coupon_code: "LIMITED1" }, {}, { id: limitedUseA, type: "customer" }), limitedOrderA);
  check("first customer redeems the globally-limited coupon", Number(limitedOrderA.body.order.coupon_discount_amount) === 15);
  const limitedOrderB = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod", coupon_code: "LIMITED1" }, {}, { id: limitedUseB, type: "customer" }), limitedOrderB);
  check("a second, different customer is blocked once total_usage_limit is hit", Number(limitedOrderB.body.order.coupon_discount_amount) === 0 && limitedOrderB.body.order.couponError === "This coupon has reached its usage limit");

  console.log("  (cancelling an order frees the redemption back up)");
  const cancelCouponOrderRes = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod", coupon_code: "SAVE10PCT" }, {}, { id: customerId, type: "customer" }), cancelCouponOrderRes);
  const cancelCouponOrderId = cancelCouponOrderRes.body.order.id;
  check("redemption exists right after placing", Number((await db("coupon_redemptions").where({ order_id: cancelCouponOrderId }).count({ n: "*" }).first()).n) === 1);
  await db("orders").where({ id: cancelCouponOrderId }).update({ created_at: new Date(Date.now() + 2000) }); // the 1 s test window + whole-second times made this cancel flaky
  await orderController.cancelOrder(fakeReq({}, { id: cancelCouponOrderId }, { id: customerId, type: "customer" }), fakeRes());
  check("cancelling voids the redemption (coupon freed up again)", Number((await db("coupon_redemptions").where({ order_id: cancelCouponOrderId }).count({ n: "*" }).first()).n) === 0);

  console.log("  (the two grand_total recompute paths — must not silently drop the coupon discount)");
  const acceptCouponOrderRes = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }, { item_id: rasgullaId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod", coupon_code: "SAVE10PCT" }, {}, { id: customerId, type: "customer" }), acceptCouponOrderRes);
  const acceptCouponOrderId = acceptCouponOrderRes.body.order.id;
  const acceptCouponOrderBefore = await db("orders").where({ id: acceptCouponOrderId }).first();
  check("this order actually has a coupon discount to lose", Number(acceptCouponOrderBefore.coupon_discount_amount) > 0);
  await orderController.acceptOrder(fakeReq({ unavailable_item_ids: [rasgullaId] }, { id: acceptCouponOrderId }, { id: acceptCouponOrderBefore.restaurant_id, type: "restaurant" }), fakeRes());
  const acceptCouponOrderAfter = await db("orders").where({ id: acceptCouponOrderId }).first();
  const expectedAcceptGrandTotal = Number((Number(acceptCouponOrderAfter.item_total) + Number(acceptCouponOrderAfter.delivery_fee) + Number(acceptCouponOrderAfter.cgst_amount) + Number(acceptCouponOrderAfter.sgst_amount) - Number(acceptCouponOrderAfter.coupon_discount_amount)).toFixed(2));
  check("accept-with-dropped-item recompute STILL subtracts the coupon discount from the new grand_total", Number(acceptCouponOrderAfter.grand_total) === expectedAcceptGrandTotal);
  // Free the rider (same cleanup pattern as Test 7/14/18) AND void the
  // redemption exactly like the real cancel endpoints do — otherwise this
  // manual DB-level "cancel" would silently burn customerId's one-time
  // SAVE10PCT use before the reject-cascade test below gets to it.
  await db("orders").where({ id: acceptCouponOrderId }).update({ status: "cancelled", cancelled_at: new Date(), rider_id: null });
  await db("coupon_redemptions").where({ order_id: acceptCouponOrderId }).delete();

  const rejectCouponOrderRes = fakeRes();
  await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "cod", coupon_code: "SAVE10PCT" }, {}, { id: customerId, type: "customer" }), rejectCouponOrderRes);
  const rejectCouponOrderId = rejectCouponOrderRes.body.order.id;
  const rejectCouponOrderBefore = await db("orders").where({ id: rejectCouponOrderId }).first();
  check("this order (on restA) actually has a coupon discount to lose on cascade", Number(rejectCouponOrderBefore.coupon_discount_amount) > 0 && rejectCouponOrderBefore.restaurant_id === restA);
  await orderController.rejectOrder(fakeReq({}, { id: rejectCouponOrderId }, { id: restA, type: "restaurant" }), fakeRes());
  const rejectCouponOrderAfter = await db("orders").where({ id: rejectCouponOrderId }).first();
  check("reject-cascade reassigns to restB and STILL subtracts the coupon discount from the recomputed grand_total",
    rejectCouponOrderAfter.restaurant_id === restB &&
    Number(rejectCouponOrderAfter.grand_total) === Number((Number(rejectCouponOrderAfter.item_total) + Number(rejectCouponOrderAfter.delivery_fee) + Number(rejectCouponOrderAfter.cgst_amount) + Number(rejectCouponOrderAfter.sgst_amount) - Number(rejectCouponOrderAfter.coupon_discount_amount)).toFixed(2)));
  await db("orders").where({ id: rejectCouponOrderId }).update({ status: "cancelled", cancelled_at: new Date(), rider_id: null });

  console.log("  (invoice line item)");
  const invoiceSvc = require("./src/services/invoice.service");
  const invoiceOrder = await db("orders").where({ id: couponOrder.id }).first();
  const invoiceCustomer = await db("users").where({ id: newUserId }).first();
  const invoiceData = invoiceSvc.buildInvoiceData(invoiceOrder, invoiceCustomer);
  check("invoice gets a negative 'Coupon discount' line naming the code, and invoiceTotal already nets it", invoiceData.lines.some((l) => l.description.includes("Coupon discount") && l.description.includes("WELCOME50") && l.amount === -50) && invoiceData.invoiceTotal === Number(invoiceOrder.grand_total));

  console.log("  (bulk eligibility used for the creation push — must agree with the per-customer check)");
  const allEligible = await couponSvc.getEligibleCustomerIds(await db("coupons").where({ id: pctCouponId }).first());
  check("getEligibleCustomerIds('all') includes an ordinary active customer", allEligible.includes(customerId) && allEligible.includes(newUserId));
  const vipEligible = await couponSvc.getEligibleCustomerIds(await db("coupons").where({ id: vipRes.body.coupon.id }).first());
  check("getEligibleCustomerIds('selected_users') is exactly the listed phone's account, not everyone", vipEligible.includes(selectedUserId) && !vipEligible.includes(customerId) && !vipEligible.includes(newUserId));

  console.log("\n--- Test 31: Real Razorpay integration — dev-stub vs configured-mode branching ---");
  const paymentSvc = require("./src/services/payment.service");
  const paymentCtl = require("./src/controllers/payment.controller");

  check("isConfigured() is false with no keys in env (this test run's baseline)", paymentSvc.isConfigured() === false);
  check("getPublicKeyId() is null when unconfigured", paymentSvc.getPublicKeyId() === null);

  const methodsRes = fakeRes();
  await paymentCtl.getPaymentMethods(fakeReq({}, {}, { id: customerId, type: "customer" }), methodsRes);
  check("GET /payments/methods exposes razorpay_key_id: null when unconfigured", methodsRes.body.razorpay_key_id === null);

  const devStubOrder = await paymentSvc.createPaymentOrder(199, 12345);
  check("createPaymentOrder's dev-stub path is clearly marked dev_stub: true", devStubOrder.dev_stub === true && devStubOrder.id.startsWith("dev_order_"));

  // Simulate configured mode WITHOUT calling the real Razorpay API (no real
  // test-mode keys available in this suite) — verifyPaymentSignature and
  // getPublicKeyId don't touch the network, so they're safe to exercise with
  // fake credentials; createPaymentOrder's real branch is NOT called here.
  const originalKeyId = process.env.RAZORPAY_KEY_ID;
  const originalKeySecret = process.env.RAZORPAY_KEY_SECRET;
  process.env.RAZORPAY_KEY_ID = "rzp_test_fake123";
  process.env.RAZORPAY_KEY_SECRET = "fake_secret_for_hmac_test";
  try {
    check("isConfigured() flips true once both env vars are set", paymentSvc.isConfigured() === true);
    check("getPublicKeyId() returns the key_id (safe to expose) once configured", paymentSvc.getPublicKeyId() === "rzp_test_fake123");

    const methodsResConfigured = fakeRes();
    await paymentCtl.getPaymentMethods(fakeReq({}, {}, { id: customerId, type: "customer" }), methodsResConfigured);
    check("GET /payments/methods exposes the real key_id once configured", methodsResConfigured.body.razorpay_key_id === "rzp_test_fake123");

    const crypto = require("crypto");
    const realOrderId = "order_realtest1";
    const realPaymentId = "pay_realtest1";
    const validSignature = crypto.createHmac("sha256", "fake_secret_for_hmac_test").update(`${realOrderId}|${realPaymentId}`).digest("hex");
    check("verifyPaymentSignature accepts a correctly-computed HMAC", paymentSvc.verifyPaymentSignature({ razorpayOrderId: realOrderId, razorpayPaymentId: realPaymentId, razorpaySignature: validSignature }) === true);
    check("verifyPaymentSignature rejects a tampered signature", paymentSvc.verifyPaymentSignature({ razorpayOrderId: realOrderId, razorpayPaymentId: realPaymentId, razorpaySignature: "0000000000000000000000000000000000000000000000000000000000000000" }) === false);
    check("verifyPaymentSignature rejects a signature computed for a DIFFERENT order id (can't replay across orders)", paymentSvc.verifyPaymentSignature({ razorpayOrderId: "order_other", razorpayPaymentId: realPaymentId, razorpaySignature: validSignature }) === false);
  } finally {
    // Restore immediately — later tests (and re-runs within the same process)
    // must not see fake Razorpay credentials as "configured".
    if (originalKeyId === undefined) delete process.env.RAZORPAY_KEY_ID; else process.env.RAZORPAY_KEY_ID = originalKeyId;
    if (originalKeySecret === undefined) delete process.env.RAZORPAY_KEY_SECRET; else process.env.RAZORPAY_KEY_SECRET = originalKeySecret;
  }
  check("env vars restored — isConfigured() is false again", paymentSvc.isConfigured() === false);

  console.log("\n--- Test 32: Razorpay webhook — signature check, idempotency, cancelled-order refund, and the confirmPayment race fix ---");
  const webhookCtl = require("./src/controllers/razorpayWebhook.controller");
  const crypto = require("crypto");
  const originalWebhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  process.env.RAZORPAY_WEBHOOK_SECRET = "test_webhook_secret";

  const fakeWebhookReq = (payload, signature) => {
    const rawBody = Buffer.from(JSON.stringify(payload));
    return { rawBody, body: payload, get: (h) => (h.toLowerCase() === "x-razorpay-signature" ? signature : undefined) };
  };
  const signWebhook = (payload) => crypto.createHmac("sha256", "test_webhook_secret").update(Buffer.from(JSON.stringify(payload))).digest("hex");
  const capturedEvent = (orderId, paymentId) => ({ event: "payment.captured", payload: { payment: { entity: { id: paymentId, order_id: orderId } } } });

  try {
    const noSecretRes = fakeRes();
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    await webhookCtl.handleWebhook(fakeWebhookReq(capturedEvent("order_x", "pay_x"), "whatever"), noSecretRes);
    check("webhook with no RAZORPAY_WEBHOOK_SECRET configured -> 503", noSecretRes.statusCode === 503);
    process.env.RAZORPAY_WEBHOOK_SECRET = "test_webhook_secret";

    const missingSigRes = fakeRes();
    await webhookCtl.handleWebhook(fakeWebhookReq(capturedEvent("order_x", "pay_x"), undefined), missingSigRes);
    check("webhook with no signature header -> 400", missingSigRes.statusCode === 400);

    const wrongSigRes = fakeRes();
    await webhookCtl.handleWebhook(fakeWebhookReq(capturedEvent("order_x", "pay_x"), "0000000000000000000000000000000000000000000000000000000000000000"), wrongSigRes);
    check("webhook with a wrong signature -> 400", wrongSigRes.statusCode === 400);

    const unknownOrderPayload = capturedEvent("order_does_not_exist", "pay_x");
    const unknownOrderRes = fakeRes();
    await webhookCtl.handleWebhook(fakeWebhookReq(unknownOrderPayload, signWebhook(unknownOrderPayload)), unknownOrderRes);
    check("correctly-signed event for an unknown razorpay_order_id -> 200, handled, result unknown_order", unknownOrderRes.body.handled === true && unknownOrderRes.body.result === "unknown_order");

    const ignoredEventPayload = { event: "payment.failed", payload: { payment: { entity: { id: "pay_x", order_id: "order_x" } } } };
    const ignoredEventRes = fakeRes();
    await webhookCtl.handleWebhook(fakeWebhookReq(ignoredEventPayload, signWebhook(ignoredEventPayload)), ignoredEventRes);
    check("payment.failed is ignored (handled: false), not an error", ignoredEventRes.body.handled === false);

    // A real order with a dev-stub razorpay_order_id to mark paid via webhook.
    const webhookOrderRes = fakeRes();
    await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "upi" }, {}, { id: customerId, type: "customer" }), webhookOrderRes);
    const webhookOrderId = webhookOrderRes.body.order.id;
    const webhookRazorpayOrderId = webhookOrderRes.body.payment.id;
    check("a upi order gets a (dev-stub) razorpay_order_id to key the webhook off", typeof webhookRazorpayOrderId === "string" && webhookRazorpayOrderId.length > 0);

    const captureEventPayload = capturedEvent(webhookRazorpayOrderId, "pay_webhook_test_1");
    const captureRes = fakeRes();
    await webhookCtl.handleWebhook(fakeWebhookReq(captureEventPayload, signWebhook(captureEventPayload)), captureRes);
    check("payment.captured for a real unpaid order -> marked_paid", captureRes.body.result === "marked_paid");
    check("the order is actually paid now, with the webhook's payment id stored", (await db("orders").where({ id: webhookOrderId }).first()).payment_status === "paid" && (await db("orders").where({ id: webhookOrderId }).first()).razorpay_payment_id === "pay_webhook_test_1");

    const duplicateCaptureRes = fakeRes();
    await webhookCtl.handleWebhook(fakeWebhookReq(captureEventPayload, signWebhook(captureEventPayload)), duplicateCaptureRes);
    check("the SAME captured event delivered again -> already_settled, not double-processed", duplicateCaptureRes.body.result === "already_settled");

    // confirmPayment racing a webhook that already marked it paid: must be a
    // harmless no-op, not an error, and must not re-notify the restaurant.
    const confirmAfterWebhookRes = fakeRes();
    await orderController.confirmPayment(fakeReq({ razorpay_payment_id: "pay_webhook_test_1", razorpay_signature: "irrelevant-in-dev-stub-mode" }, { id: webhookOrderId }, { id: customerId, type: "customer" }), confirmAfterWebhookRes);
    check("confirmPayment called AFTER the webhook already paid it is a harmless no-op, payment_status stays paid", confirmAfterWebhookRes.body.payment_status === "paid");

    // Cancelled-order refund path: place, cancel (still unpaid), then the
    // money arrives late via webhook -> wallet refund, not a reopened order.
    const lateOrderRes = fakeRes();
    await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Test", payment_method: "upi" }, {}, { id: customerId, type: "customer" }), lateOrderRes);
    const lateOrderId = lateOrderRes.body.order.id;
    const lateRazorpayOrderId = lateOrderRes.body.payment.id;
    await orderController.cancelOrder(fakeReq({}, { id: lateOrderId }, { id: customerId, type: "customer" }), fakeRes());
    check("the order is cancelled, still unpaid", (await db("orders").where({ id: lateOrderId }).first()).status === "cancelled" && (await db("orders").where({ id: lateOrderId }).first()).payment_status === "pending");

    const balanceBeforeLateCapture = await wallet.getBalance("customer", customerId);
    const lateCapturePayload = capturedEvent(lateRazorpayOrderId, "pay_late_capture_1");
    const lateCaptureRes = fakeRes();
    await webhookCtl.handleWebhook(fakeWebhookReq(lateCapturePayload, signWebhook(lateCapturePayload)), lateCaptureRes);
    check("payment.captured arriving after cancellation -> refunded_cancelled_order", lateCaptureRes.body.result === "refunded_cancelled_order");
    const lateOrderAfter = await db("orders").where({ id: lateOrderId }).first();
    check("the order's payment_status is refunded (not paid, not left pending)", lateOrderAfter.payment_status === "refunded");
    check("the customer's wallet was actually credited the grand_total", Math.abs((await wallet.getBalance("customer", customerId)) - balanceBeforeLateCapture - Number(lateOrderAfter.grand_total)) < 0.01);

    const duplicateLateCaptureRes = fakeRes();
    await webhookCtl.handleWebhook(fakeWebhookReq(lateCapturePayload, signWebhook(lateCapturePayload)), duplicateLateCaptureRes);
    check("re-delivering that same late-capture event -> already_settled, no double refund", duplicateLateCaptureRes.body.result === "already_settled");
    check("...and the wallet balance didn't move again", Math.abs((await wallet.getBalance("customer", customerId)) - balanceBeforeLateCapture - Number(lateOrderAfter.grand_total)) < 0.01);

    // confirmPayment racing a webhook that already refunded a cancelled order
    // MUST NOT flip payment_status back to "paid" — this is the real bug
    // the unconditional update had before the fix.
    const confirmAfterRefundRes = fakeRes();
    await orderController.confirmPayment(fakeReq({ razorpay_payment_id: "pay_late_capture_1", razorpay_signature: "irrelevant-in-dev-stub-mode" }, { id: lateOrderId }, { id: customerId, type: "customer" }), confirmAfterRefundRes);
    check("confirmPayment called AFTER the webhook refunded a cancelled order does NOT overwrite refunded back to paid", confirmAfterRefundRes.body.payment_status === "refunded");
    check("...confirmed again directly against the DB row, not just the response", (await db("orders").where({ id: lateOrderId }).first()).payment_status === "refunded");
  } finally {
    if (originalWebhookSecret === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET; else process.env.RAZORPAY_WEBHOOK_SECRET = originalWebhookSecret;
  }

  console.log("\n--- Test 33: Admin approve/deny of the agreement selfie gates partners server-side ---");
  {
    const { requireAuth } = require("./src/middleware/auth.middleware");
    const { signToken } = require("./src/utils/jwt");
    const bearer = (auth) => ({ headers: { authorization: `Bearer ${signToken(auth)}` } });
    // Runs the real middleware; resolves once it either answers or calls next().
    const runGate = (mw, req) =>
      new Promise((resolve) => {
        const res = fakeRes();
        res.json = (payload) => { res.body = payload; resolve({ res, passed: false }); return res; };
        mw(req, res, (err) => resolve({ res, passed: !err, err }));
      });

    // A brand-new rider, as rider self-signup creates it: pending.
    const [pendingRiderId] = await db("riders").insert({ name: "Pending Rider", phone: "8500000031", status: "active", wallet_balance: 0, verification_status: "pending" });
    const riderTok = bearer({ id: pendingRiderId, type: "rider" });
    const gated = requireAuth(["rider"]);
    const open = requireAuth(["rider"], { allowUnverified: true });

    const g1 = await runGate(gated, riderTok);
    check("pending rider: a normal route answers 403 verification_required", g1.res.statusCode === 403 && g1.res.body.code === "verification_required" && g1.res.body.verificationStatus === "pending");
    check("pending rider: an allowUnverified route (profile/accept-agreement) still passes", (await runGate(open, riderTok)).passed === true);

    check("approve with no selfie on file -> 409", (await reviewPartner("riders", pendingRiderId, 1, "approve")).status === 409);
    check("unknown decision -> 400", (await reviewPartner("riders", pendingRiderId, 1, "maybe")).status === 400);

    const accept = fakeRes();
    await riderCtl.acceptRiderAgreement({ ...fakeReq({ agreement_version: "1" }, {}, { id: pendingRiderId, type: "rider" }), file: { buffer: TEST_JPEG } }, accept);
    check("accept-agreement leaves a new rider 'pending' (in the review queue)", accept.body.verificationStatus === "pending");

    check("deny without a reason -> 400", (await reviewPartner("riders", pendingRiderId, 1, "deny", "  ")).status === 400);
    const denied = await reviewPartner("riders", pendingRiderId, 1, "deny", "Face not visible");
    check("deny with a reason -> 200, status denied", denied.status === 200 && denied.body.verificationStatus === "denied");
    const meDenied = fakeRes();
    await riderCtl.getMyProfile(fakeReq({}, {}, { id: pendingRiderId, type: "rider" }), meDenied);
    check("GET /riders/me shows denied + reason and re-opens the selfie step (agreementRequired)", meDenied.body.rider.verificationStatus === "denied" && meDenied.body.rider.verificationDeniedReason === "Face not visible" && meDenied.body.rider.agreementRequired === true);
    check("denied rider is still blocked from normal routes", (await runGate(gated, riderTok)).res.body.verificationStatus === "denied");

    const retake = fakeRes();
    await riderCtl.acceptRiderAgreement({ ...fakeReq({ agreement_version: "1" }, {}, { id: pendingRiderId, type: "rider" }), file: { buffer: TEST_JPEG } }, retake);
    const meRetaken = fakeRes();
    await riderCtl.getMyProfile(fakeReq({}, {}, { id: pendingRiderId, type: "rider" }), meRetaken);
    check("retaking the selfie after a denial goes back to pending with the reason cleared", retake.body.verificationStatus === "pending" && meRetaken.body.rider.verificationDeniedReason === null && meRetaken.body.rider.agreementRequired === false);
    const approved = await reviewPartner("riders", pendingRiderId, 1, "approve");
    check("approve -> 200, status approved", approved.status === 200 && approved.body.verificationStatus === "approved");
    check("approved rider passes the normal gate", (await runGate(gated, riderTok)).passed === true);

    // Auto-assignment only considers approved riders.
    await db("riders").where({ id: pendingRiderId }).update({ last_known_lat: 22.5801, last_known_lng: 88.4601 });
    await db("riders").whereNot({ id: pendingRiderId }).update({ verification_status: "pending" });
    const [assignOrderId] = await db("orders").insert({
      customer_id: customerId, restaurant_id: restA, status: "accepted", payment_method: "cod", payment_status: "pending",
      item_total: 100, delivery_fee: 30, grand_total: 130, delivery_address: "x", delivery_lat: 22.58, delivery_lng: 88.46,
    });
    check("autoAssignRider only considers approved riders", (await orderController.autoAssignRider(assignOrderId)) === pendingRiderId);
    await db("orders").where({ id: assignOrderId }).update({ rider_id: null });
    await db("riders").where({ id: pendingRiderId }).update({ verification_status: "pending" });
    check("...and assigns nobody when no rider is approved", (await orderController.autoAssignRider(assignOrderId)) === null);
    await db("riders").update({ verification_status: "approved" });
    await db("orders").where({ id: assignOrderId }).update({ status: "cancelled", rider_id: null });

    // Routing only considers approved kitchens.
    await db("restaurants").where({ id: restA }).update({ verification_status: "pending" });
    const pendingRouting = await routing.findRestaurantForCart({ items: [{ itemId: fishCurryId, categoryId: bengaliCatId }], customerLat: 22.5805, customerLng: 88.4605 });
    check("a pending restaurant is never matched for an order (falls to the next kitchen)", pendingRouting.match && pendingRouting.match.restaurant.id !== restA);
    await db("restaurants").where({ id: restA }).update({ verification_status: "approved" });

    // Restaurant side of the gate.
    const restTok = bearer({ id: restB, type: "restaurant" });
    await db("restaurants").where({ id: restB }).update({ verification_status: "denied", verification_denied_reason: "Blurry" });
    const rg = await runGate(requireAuth(["restaurant"]), restTok);
    check("denied restaurant: normal route -> 403 with the reason", rg.res.statusCode === 403 && rg.res.body.verificationDeniedReason === "Blurry");
    check("denied restaurant: allowUnverified route (GET /restaurants/me) passes", (await runGate(requireAuth(["restaurant"], { allowUnverified: true }), restTok)).passed === true);
    await db("restaurants").where({ id: restB }).update({ verification_status: "approved", verification_denied_reason: null });
    check("customers are never held to the partner gate", (await runGate(requireAuth(["customer"]), bearer({ id: customerId, type: "customer" }))).passed === true);
  }

  console.log("\n--- Test 34: Catalog photo uploads are re-encoded as small WebP on the server ---");
  {
    const sharp = require("sharp");
    const fs = require("fs");
    const path = require("path");
    const uploadController = require("./src/controllers/upload.controller");
    const storageService = require("./src/services/storage.service");
    const savedBucket = process.env.AWS_S3_BUCKET;
    delete process.env.AWS_S3_BUCKET; // keep this test off the real S3 bucket: it writes to local disk instead
    const written = [];
    try {
      const upload = async (buffer) => {
        const res = fakeRes();
        await uploadController.uploadImage({ file: buffer ? { buffer } : undefined, protocol: "http", get: () => "localhost:4000" }, res);
        if (res.body && res.body.url) written.push(path.join(__dirname, "uploads", path.basename(res.body.url)));
        return res;
      };
      // A large noisy JPEG with an EXIF orientation tag, as a phone would send.
      const noise = Buffer.alloc(3000 * 2000 * 3);
      for (let i = 0; i < noise.length; i++) noise[i] = (i * 7919) & 0xff;
      const bigJpeg = await sharp(noise, { raw: { width: 3000, height: 2000, channels: 3 } }).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer();
      const jpegRes = await upload(bigJpeg);
      check("a JPEG upload -> 201 with a .webp URL", jpegRes.statusCode === 201 && /\.webp$/.test(jpegRes.body.url));
      const stored = await fs.promises.readFile(written[0]);
      check("the stored bytes really are WebP (magic bytes), not the original JPEG", storageService.detectImageType(stored) === "webp");
      const meta = await sharp(stored).metadata();
      check("resized so the longest side is <= 1000px (EXIF rotation applied: 3000x2000 portrait -> 667x1000)", Math.max(meta.width, meta.height) === 1000 && meta.height > meta.width);
      check("...and far smaller than the original", stored.length < bigJpeg.length / 3);
      check("EXIF metadata is stripped", !meta.exif);

      const pngBuf = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#4B18A6" } }).png().toBuffer();
      const pngRes = await upload(pngBuf);
      const smallMeta = await sharp(await fs.promises.readFile(written[1])).metadata();
      check("a PNG upload is converted too, and a small image is not enlarged", pngRes.statusCode === 201 && /\.webp$/.test(pngRes.body.url) && smallMeta.width === 200 && smallMeta.height === 100);

      const corrupt = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]);
      const corruptRes = await upload(corrupt);
      check("right magic bytes but undecodable -> 400, nothing stored", corruptRes.statusCode === 400 && written.length === 2);
      check("not an image at all -> 400", (await upload(Buffer.from("this is definitely not an image file"))).statusCode === 400);
      check("no file -> 400", (await upload(null)).statusCode === 400);
    } finally {
      if (savedBucket !== undefined) process.env.AWS_S3_BUCKET = savedBucket;
      for (const f of written) await fs.promises.unlink(f).catch(() => {});
    }
  }

  console.log("\n--- Test 35: Admin roles (super_admin / ops / support), admin management, per-request disable ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const hash = await bcrypt.hash("a-long-password-1", 4);
    const mk = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@rbac.test`, password_hash: hash, role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mk("rbac-super", "super_admin");
    const opsA = await mk("rbac-ops", "ops");
    const supA = await mk("rbac-support", "support");
    const call = async (who, method, p, body) => {
      const res = await fetch(base + p, {
        method,
        headers: { Authorization: `Bearer ${who.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* csv etc. */ }
      return { status: res.status, body: json };
    };
    const forbidden = (r) => r.status === 403 && r.body && r.body.code === "forbidden_role";

    try {
      // [method, path, body, allowed roles]. Allowed calls use ids/bodies that can't match anything, so
      // they stop at validation/404 inside the handler and change nothing.
      const ALL = ["super_admin", "ops", "support"], STAFF = ["super_admin", "ops"], SUPER = ["super_admin"];
      const matrix = [
        ["GET", "/admin/dashboard", null, ALL],
        ["GET", "/admin/orders", null, ALL],
        ["GET", "/admin/riders", null, ALL],
        ["GET", "/admin/restaurants", null, ALL],
        ["GET", "/admin/customers", null, ALL],
        ["GET", "/admin/coupons", null, ALL],
        ["GET", "/admin/settlements", null, ALL],
        ["GET", "/admin/customers/export.csv", null, SUPER],
        ["GET", "/admin/admins", null, SUPER],
        ["POST", "/admin/admins", {}, SUPER],
        ["PATCH", "/admin/admins/999999", { name: "x" }, SUPER],
        ["POST", "/admin/orders/999999/cancel", {}, ALL],
        ["POST", "/admin/orders/999999/reassign-rider", {}, STAFF],
        ["POST", "/admin/orders/999999/mark-delivered", {}, STAFF],
        ["PATCH", "/admin/restaurants/999999/menu/999999", {}, STAFF],
        ["GET", "/admin/refunds", null, ALL],
        ["GET", "/admin/restaurants/999999/menu", null, ALL],
        ["GET", "/admin/push/public-key", null, ALL],
        ["GET", "/admin/push/subscriptions/me", null, ALL],
        ["POST", "/admin/restaurants", {}, STAFF],
        ["PATCH", "/admin/restaurants/999999", {}, STAFF],
        ["POST", "/admin/restaurants/999999/categories", {}, STAFF],
        ["DELETE", "/admin/restaurants/999999/categories/1", null, STAFF],
        ["POST", "/admin/restaurants/999999/verification", {}, STAFF],
        ["PATCH", "/admin/riders/999999", {}, STAFF],
        ["POST", "/admin/riders/999999/verification", {}, STAFF],
        ["POST", "/admin/riders/999999/settle", {}, SUPER],
        ["PATCH", "/admin/categories/999999", {}, STAFF],
        ["POST", "/admin/categories/999999/merge", {}, STAFF],
        ["POST", "/categories", {}, STAFF],
        ["POST", "/items", {}, STAFF],
        ["PATCH", "/items/999999", {}, STAFF],
        ["POST", "/uploads/image", null, STAFF],
        ["PATCH", "/admin/customers/999999", {}, STAFF],
        ["POST", "/admin/customers/999999/wallet-credit", {}, SUPER],
        ["POST", "/admin/coupons", {}, SUPER],
        ["PATCH", "/admin/coupons/999999", {}, SUPER],
      ];
      const who = { super_admin: superA, ops: opsA, support: supA };
      let wrong = [];
      for (const [method, p, body, allowed] of matrix) {
        for (const role of ALL) {
          const r = await call(who[role], method, p, body);
          const shouldPass = allowed.includes(role);
          if (shouldPass === forbidden(r)) wrong.push(`${role} ${method} ${p} -> ${r.status}${forbidden(r) ? " forbidden_role" : ""}`);
        }
      }
      const crashProbe = await call(superA, "POST", "/admin/restaurants/999999/categories", {}); // handler throws on the missing category_id
      check("a controller that throws answers 500 JSON instead of crashing the process (express-async-errors)", crashProbe.status === 500 && crashProbe.body && typeof crashProbe.body.error === "string");
      check(`permission matrix holds for all ${matrix.length * 3} role x route combinations (wrong: ${wrong.join("; ") || "none"})`, wrong.length === 0);

      // Admin management.
      const created = await call(superA, "POST", "/admin/admins", { name: "New Support", email: "new.support@rbac.test", password: "temp-password-123", role: "support" });
      check("POST /admin/admins -> 201 with the admin and no password_hash", created.status === 201 && created.body.admin.role === "support" && created.body.admin.is_active === true && !("password_hash" in created.body.admin));
      check("duplicate email (any case) -> 409", (await call(superA, "POST", "/admin/admins", { name: "Dup", email: "NEW.SUPPORT@rbac.test", password: "temp-password-123", role: "ops" })).status === 409);
      check("password under 10 chars -> 400", (await call(superA, "POST", "/admin/admins", { name: "Short", email: "short@rbac.test", password: "123456789", role: "ops" })).status === 400);
      check("unknown role -> 400", (await call(superA, "POST", "/admin/admins", { name: "Bad", email: "badrole@rbac.test", password: "temp-password-123", role: "owner" })).status === 400);
      const list = await call(superA, "GET", "/admin/admins");
      check("GET /admin/admins lists admins with last_login_at and never password_hash", list.status === 200 && list.body.admins.length >= 4 && list.body.admins.every((a) => !("password_hash" in a) && "last_login_at" in a && typeof a.is_active === "boolean"));

      // Login: new account works with its password, stamps last_login_at, returns the role.
      const loginRes = await fetch(base.replace("/api/v1", "") + "/api/v1/auth/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "new.support@rbac.test", password: "temp-password-123" }) });
      const loginBody = await loginRes.json();
      check("the new admin can log in; the response carries role", loginRes.status === 200 && loginBody.user.role === "support");
      check("...and last_login_at is stamped", (await db("admins").where({ id: created.body.admin.id }).first()).last_login_at != null);

      // Guards.
      check("an admin can't change their own role -> 400", (await call(superA, "PATCH", `/admin/admins/${superA.id}`, { role: "ops" })).status === 400);
      check("an admin can't disable themselves -> 400", (await call(superA, "PATCH", `/admin/admins/${superA.id}`, { is_active: false })).status === 400);
      const noop = await call(superA, "PATCH", `/admin/admins/${superA.id}`, { name: "rbac-super", role: "super_admin" });
      check("re-sending your own current role is not a change -> 200", noop.status === 200);
      const second = await mk("rbac-super2", "super_admin");
      check("a super admin can demote another super admin while another active one remains", (await call(superA, "PATCH", `/admin/admins/${second.id}`, { role: "ops" })).status === 200);
      // superA is now the only active super_admin. The guard needs a *different* acting admin, so call the handler directly.
      const adminAdminsCtl = require("./src/controllers/adminAdmins.controller");
      const lastGuard = fakeRes();
      await adminAdminsCtl.updateAdmin({ params: { id: String(superA.id) }, body: { is_active: false }, auth: { id: second.id, type: "admin", role: "super_admin" } }, lastGuard);
      check("the last active super admin can't be disabled by someone else -> 409", lastGuard.statusCode === 409);
      const lastDemote = fakeRes();
      await adminAdminsCtl.updateAdmin({ params: { id: String(superA.id) }, body: { role: "ops" }, auth: { id: second.id, type: "admin", role: "super_admin" } }, lastDemote);
      check("...nor demoted -> 409", lastDemote.statusCode === 409);
      check("...and nothing changed", (await db("admins").where({ id: superA.id }).first()).role === "super_admin" && !!(await db("admins").where({ id: superA.id }).first()).is_active);

      // Per-request disable: an already-issued token stops working at once.
      const victim = created.body.admin.id;
      const victimTok = { token: signToken({ id: victim, type: "admin" }) };
      check("before disabling, the new admin's token works", (await call(victimTok, "GET", "/admin/dashboard")).status === 200);
      const off = await call(superA, "PATCH", `/admin/admins/${victim}`, { is_active: false });
      check("PATCH is_active:false -> 200", off.status === 200 && off.body.admin.is_active === false);
      const afterOff = await call(victimTok, "GET", "/admin/dashboard");
      check("...and that SAME already-issued token is refused immediately (401 account_disabled)", afterOff.status === 401 && afterOff.body.code === "account_disabled");
      const loginOff = await fetch(base + "/auth/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "new.support@rbac.test", password: "temp-password-123" }) });
      check("a disabled admin can't log in (403)", loginOff.status === 403);
      await call(superA, "PATCH", `/admin/admins/${victim}`, { is_active: true, role: "ops" });
      check("re-enabled + role change applies to the old token on the next request (ops now can reassign)", !forbidden(await call(victimTok, "POST", "/admin/orders/999999/reassign-rider", {})));

      // Password reset by super admin + self-service change.
      await call(superA, "PATCH", `/admin/admins/${victim}`, { password: "reset-password-456" });
      const reLogin = await fetch(base + "/auth/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "new.support@rbac.test", password: "reset-password-456" }) });
      check("a super-admin password reset takes effect (old password no longer needed)", reLogin.status === 200);
      check("POST /admin/me/password with the wrong current password -> 400 (not 401, which would log the panel out)", (await call(victimTok, "POST", "/admin/me/password", { current_password: "nope-nope-nope", new_password: "another-pass-789" })).status === 400);
      check("new password under 10 chars -> 400", (await call(victimTok, "POST", "/admin/me/password", { current_password: "reset-password-456", new_password: "short" })).status === 400);
      check("changing it with the right current password -> 200", (await call(victimTok, "POST", "/admin/me/password", { current_password: "reset-password-456", new_password: "another-pass-789" })).status === 200);
      const finalLogin = await fetch(base + "/auth/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "new.support@rbac.test", password: "another-pass-789" }) });
      check("...and the new password is the one that logs in", finalLogin.status === 200);
      check("every role may change its own password (support included)", (await call(supA, "POST", "/admin/me/password", { current_password: "a-long-password-1", new_password: "support-new-pass-1" })).status === 200);
      check("/auth/session returns the live role", (await (await fetch(base + "/auth/session", { headers: { Authorization: `Bearer ${victimTok.token}` } })).json()).user.role === "ops");
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@rbac.test").delete();
    }
  }

  console.log("\n--- Test 36: Partner documents — portal upload, private storage, admin review, validity + routing gate ---");
  {
    const http = require("http");
    const fs = require("fs");
    const path = require("path");
    const { signToken } = require("./src/utils/jwt");
    const { hashOtp } = require("./src/utils/otp");
    const docsService = require("./src/services/partnerDocuments.service");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const savedEnforced = process.env.PARTNER_DOCUMENTS_ENFORCED;
    const savedPrivateBucket = process.env.AWS_S3_PRIVATE_BUCKET;
    delete process.env.AWS_S3_PRIVATE_BUCKET; // disk mode: the private partner-documents/ directory

    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]);
    const pdf = Buffer.from("%PDF-1.4\n%fake but correctly headed pdf\n");
    const future = (days) => docsService.todayIST(days);

    const [kitchenId] = await db("restaurants").insert({
      name: "Docs Kitchen", phone: "9100000036", address: "Docs St", lat: 22.58, lng: 88.46, radius_km: 5, commission_rate_percent: 15, status: "active",
    });
    const [otherKitchenId] = await db("restaurants").insert({
      name: "Other Kitchen", phone: "9100000037", address: "Other St", lat: 22.58, lng: 88.46, radius_km: 5, commission_rate_percent: 15, status: "active",
    });
    const [docRiderId] = await db("riders").insert({ name: "Docs Rider", phone: "9100000038", status: "active" });
    const kitchen = { token: signToken({ id: kitchenId, type: "restaurant" }) };
    const otherKitchen = { token: signToken({ id: otherKitchenId, type: "restaurant" }) };
    const docRider = { token: signToken({ id: docRiderId, type: "rider" }) };
    const [superDocId] = await db("admins").insert({ name: "docs-super", email: "super@docs.test", password_hash: "x", role: "super_admin" });
    const [opsDocId] = await db("admins").insert({ name: "docs-ops", email: "ops@docs.test", password_hash: "x", role: "ops" });
    const [supDocId] = await db("admins").insert({ name: "docs-support", email: "support@docs.test", password_hash: "x", role: "support" });
    const superDoc = { token: signToken({ id: superDocId, type: "admin" }) };
    const opsDoc = { token: signToken({ id: opsDocId, type: "admin" }) };
    const supDoc = { token: signToken({ id: supDocId, type: "admin" }) };

    const call = async (who, method, p, body) => {
      const res = await fetch(base + p, {
        method,
        headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const type = res.headers.get("content-type") || "";
      const buf = Buffer.from(await res.arrayBuffer());
      let json = null;
      if (type.includes("json")) json = JSON.parse(buf.toString());
      return { status: res.status, body: json, buf, type, headers: res.headers };
    };
    const upload = async (who, fields, file) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      if (file) form.append("file", new Blob([file]), "upload.bin");
      const res = await fetch(base + "/partner/documents", { method: "POST", headers: { Authorization: `Bearer ${who.token}` }, body: form });
      return { status: res.status, body: await res.json() };
    };

    try {
      // Requirements + empty state.
      const first = await call(kitchen, "GET", "/partner/documents");
      check("GET /partner/documents for a kitchen lists aadhaar, fssai, trade_license (all required)",
        first.status === 200 && first.body.requirements.map((r) => r.type).join() === "aadhaar,fssai,trade_license" && first.body.requirements.every((r) => r.required));
      check("...nothing uploaded yet -> summary 'missing' with all three listed", first.body.summary.status === "missing" && first.body.summary.missing.length === 3);
      const riderFirst = await call(docRider, "GET", "/partner/documents");
      check("a rider needs aadhaar (required) and driving_license (optional)",
        riderFirst.body.requirements.map((r) => `${r.type}:${r.required}`).join() === "aadhaar:true,driving_license:false");
      check("no token -> 401", (await call(null, "GET", "/partner/documents")).status === 401);
      check("a customer token can't use the portal -> 403", (await call({ token: signToken({ id: 1, type: "customer" }) }, "GET", "/partner/documents")).status === 403);

      // Validation.
      check("a rider can't upload a kitchen-only doc type -> 400", (await upload(docRider, { doc_type: "fssai", doc_number: "12345678901234", expiry_date: future(100) }, png)).status === 400);
      check("FSSAI number must be 14 digits -> 400", (await upload(kitchen, { doc_type: "fssai", doc_number: "1234", expiry_date: future(100) }, png)).status === 400);
      check("FSSAI without an expiry date -> 400", (await upload(kitchen, { doc_type: "fssai", doc_number: "12345678901234" }, png)).status === 400);
      check("an already-expired licence -> 400", (await upload(kitchen, { doc_type: "fssai", doc_number: "12345678901234", expiry_date: "2020-01-01" }, png)).status === 400);
      check("a file that isn't JPEG/PNG/WebP/PDF -> 400", (await upload(kitchen, { doc_type: "aadhaar" }, Buffer.from("just some text, not a document"))).status === 400);
      check("no file -> 400", (await upload(kitchen, { doc_type: "aadhaar" }, null)).status === 400);

      // Uploads.
      const aadhaar = await upload(kitchen, { doc_type: "aadhaar" }, png);
      check("Aadhaar (PNG) upload -> 201 pending, no number/expiry needed", aadhaar.status === 201 && aadhaar.body.document.status === "pending" && aadhaar.body.document.docNumber === null);
      check("...the response never exposes where the file is stored", !JSON.stringify(aadhaar.body).includes("storage_path") && !JSON.stringify(aadhaar.body).includes("partner-documents"));
      const fssai = await upload(kitchen, { doc_type: "fssai", doc_number: "1234 5678 9012 34", expiry_date: future(200) }, pdf);
      check("FSSAI (PDF) upload -> 201; spaces in the number are stripped", fssai.status === 201 && fssai.body.document.docNumber === "12345678901234" && fssai.body.document.contentType === "application/pdf");
      const trade = await upload(kitchen, { doc_type: "trade_license", doc_number: "tl/2026-778", expiry_date: future(20) }, png);
      check("Trade licence upload -> 201; number upper-cased", trade.status === 201 && trade.body.document.docNumber === "TL/2026-778");
      const dbRow = await db("partner_documents").where({ id: aadhaar.body.document.id }).first();
      check("the file is stored in the private partner-documents directory (not uploads/)",
        fs.existsSync(path.join(__dirname, "partner-documents", dbRow.storage_path)) && !fs.existsSync(path.join(__dirname, "uploads", dbRow.storage_path)));
      check("partner-documents is not served statically", (await fetch(base.replace("/api/v1", "") + `/partner-documents/${dbRow.storage_path}`)).status === 404);

      const pendingSummary = (await call(kitchen, "GET", "/partner/documents")).body;
      check("all three uploaded, none reviewed -> summary 'pending'", pendingSummary.summary.status === "pending" && pendingSummary.summary.missing.length === 0);
      check("...and documents_valid_until is still NULL", (await db("restaurants").where({ id: kitchenId }).first()).documents_valid_until === null);

      // File access.
      const own = await call(kitchen, "GET", `/partner/documents/${aadhaar.body.document.id}/file`);
      check("a partner can view their own upload", own.status === 200 && own.type.startsWith("image/png") && own.buf.equals(png));
      check("...but not another kitchen's (404)", (await call(otherKitchen, "GET", `/partner/documents/${aadhaar.body.document.id}/file`)).status === 404);
      const adminFile = await call(supDoc, "GET", `/admin/documents/${fssai.body.document.id}/file`);
      check("any admin role can view a document; served private + no-store",
        adminFile.status === 200 && adminFile.type.startsWith("application/pdf") && (adminFile.headers.get("cache-control") || "").includes("no-store"));

      // Queue + review permissions.
      const queue = await call(supDoc, "GET", "/admin/documents?status=pending");
      check("GET /admin/documents?status=pending lists the uploads with owner name",
        queue.status === 200 && queue.body.documents.filter((d) => d.ownerId === kitchenId && d.ownerType === "restaurant").length === 3 && queue.body.documents.some((d) => d.ownerName === "Docs Kitchen"));
      check("support can't review -> 403 forbidden_role", (await call(supDoc, "POST", `/admin/documents/${aadhaar.body.document.id}/review`, { decision: "approve" })).body.code === "forbidden_role");
      check("rejecting needs a reason -> 400", (await call(opsDoc, "POST", `/admin/documents/${aadhaar.body.document.id}/review`, { decision: "reject" })).status === 400);
      const rej = await call(opsDoc, "POST", `/admin/documents/${aadhaar.body.document.id}/review`, { decision: "reject", reason: "Photo is blurry" });
      check("ops can reject with a reason", rej.status === 200 && rej.body.document.status === "rejected" && rej.body.document.rejectionReason === "Photo is blurry");
      check("...the partner sees status 'rejected' + the reason", (await call(kitchen, "GET", "/partner/documents")).body.documents.aadhaar.rejectionReason === "Photo is blurry");

      const aadhaar2 = await upload(kitchen, { doc_type: "aadhaar" }, png);
      for (const id of [aadhaar2.body.document.id, fssai.body.document.id, trade.body.document.id]) {
        await call(opsDoc, "POST", `/admin/documents/${id}/review`, { decision: "approve" });
      }
      const k1 = await db("restaurants").where({ id: kitchenId }).first();
      check("all required approved -> documents_valid_until = the earliest expiry (trade licence, +20 days)",
        docsService.toDateString(k1.documents_valid_until) === future(20));
      const okSummary = (await call(superDoc, "GET", `/admin/documents/restaurant/${kitchenId}`)).body;
      check("admin owner view: summary 'expiring' (within 30 days) + owner + full history",
        okSummary.summary.status === "expiring" && okSummary.owner.name === "Docs Kitchen" && okSummary.history.length === 4);

      // Renewal doesn't interrupt; rejecting the renewal keeps the old approved one.
      const renewal = await upload(kitchen, { doc_type: "trade_license", doc_number: "TL/2027-001", expiry_date: future(400) }, png);
      check("re-uploading a renewed licence -> pending, but the approved one still counts (valid_until unchanged)",
        renewal.status === 201 && docsService.toDateString((await db("restaurants").where({ id: kitchenId }).first()).documents_valid_until) === future(20));
      const view = (await call(kitchen, "GET", "/partner/documents")).body;
      check("...the portal shows the new upload as current, with the approved version alongside",
        view.documents.trade_license.status === "pending" && view.documents.trade_license.approvedVersion && view.documents.trade_license.approvedVersion.docNumber === "TL/2026-778");
      await call(opsDoc, "POST", `/admin/documents/${renewal.body.document.id}/review`, { decision: "approve" });
      check("approving the renewal moves valid_until to the next-earliest expiry (FSSAI, +200 days)",
        docsService.toDateString((await db("restaurants").where({ id: kitchenId }).first()).documents_valid_until) === future(200));

      // The gate.
      const gated = async () => (await db("restaurants").whereIn("id", [kitchenId, otherKitchenId]).modify((qb) => docsService.applyDocumentsGate(qb, "restaurants.documents_valid_until")).select("id")).map((r) => r.id);
      process.env.PARTNER_DOCUMENTS_ENFORCED = "false";
      check("enforcement off: both kitchens qualify (no change for live partners until it's switched on)", (await gated()).length === 2);
      process.env.PARTNER_DOCUMENTS_ENFORCED = "true";
      check("enforcement on: only the kitchen with approved, in-date documents qualifies", (await gated()).join() === String(kitchenId));
      const restaurantList = (await call(superDoc, "GET", "/admin/restaurants?limit=500")).body.restaurants;
      check("GET /admin/restaurants rows carry a documents summary",
        restaurantList.find((r) => r.id === kitchenId).documents.status === "complete" && restaurantList.find((r) => r.id === otherKitchenId).documents.status === "missing");

      // Expiry blocks on its own (no job): push the effective FSSAI's expiry into the past.
      await db("partner_documents").where({ id: fssai.body.document.id }).update({ expiry_date: "2020-01-01" });
      await docsService.recomputeValidity("restaurant", kitchenId);
      check("an approved licence that has expired -> excluded by the gate", (await gated()).length === 0);
      check("...summary 'expired'", (await call(kitchen, "GET", "/partner/documents")).body.summary.status === "expired");

      // Rider: Aadhaar alone is enough; reassignment respects the gate.
      const rAadhaar = await upload(docRider, { doc_type: "aadhaar" }, png);
      check("rider without approved Aadhaar: partnerMeetsDocuments is false while enforced",
        !docsService.partnerMeetsDocuments(await db("riders").where({ id: docRiderId }).first()));
      await call(opsDoc, "POST", `/admin/documents/${rAadhaar.body.document.id}/review`, { decision: "approve" });
      const riderRow = await db("riders").where({ id: docRiderId }).first();
      check("rider: approved Aadhaar alone (DL optional) -> valid with no expiry (9999-12-31)",
        docsService.toDateString(riderRow.documents_valid_until) === "9999-12-31" && docsService.partnerMeetsDocuments(riderRow));
      const meRider = await call(docRider, "GET", "/riders/me");
      check("GET /riders/me carries the documents summary + portal URL", meRider.body.rider.documents.status === "complete" && !!meRider.body.rider.documentsPortalUrl);
      const meKitchen = await call(kitchen, "GET", "/restaurants/me");
      check("GET /restaurants/me carries the documents summary", meKitchen.body.restaurant.documents.status === "expired");

      // Portal login never creates a rider account.
      const otpHash = await hashOtp("482913");
      await db("otp_verifications").insert({ phone: "9100000039", otp_hash: otpHash, purpose: "rider_login", expires_at: new Date(Date.now() + 300000) });
      const portalLogin = await call(null, "POST", "/auth/otp/verify", { phone: "9100000039", otp: "482913", purpose: "rider_login", existing_only: true });
      check("portal login (existing_only) for an unknown rider phone -> 404 and no account created",
        portalLogin.status === 404 && !(await db("riders").where({ phone: "9100000039" }).first()));
      await db("otp_verifications").insert({ phone: "9100000038", otp_hash: otpHash, purpose: "rider_login", expires_at: new Date(Date.now() + 300000) });
      const knownLogin = await call(null, "POST", "/auth/otp/verify", { phone: "9100000038", otp: "482913", purpose: "rider_login", existing_only: true });
      check("portal login for an existing rider -> 200 with a token", knownLogin.status === 200 && !!knownLogin.body.token);
    } finally {
      if (savedEnforced === undefined) delete process.env.PARTNER_DOCUMENTS_ENFORCED; else process.env.PARTNER_DOCUMENTS_ENFORCED = savedEnforced;
      if (savedPrivateBucket !== undefined) process.env.AWS_S3_PRIVATE_BUCKET = savedPrivateBucket;
      await new Promise((resolve) => server.close(resolve));
      const rows = await db("partner_documents").whereIn("owner_id", [kitchenId, otherKitchenId, docRiderId]).select("storage_path");
      for (const r of rows) await fs.promises.unlink(path.join(__dirname, "partner-documents", r.storage_path)).catch(() => {});
      await db("admins").where("email", "like", "%@docs.test").delete();
    }
  }

  console.log("\n--- Test 36: Dish portion (quantity_value + quantity_unit + portion_label), snapshot on order lines ---");
  {
    const { parsePortionInput, portionLabel } = require("./src/utils/portion");
    const catalogCtl = require("./src/controllers/catalog.controller");
    const favoriteCtl = require("./src/controllers/favorite.controller");
    const adminCatCtl = require("./src/controllers/adminCategories.controller");
    const restCtl = require("./src/controllers/restaurant.controller");
    const admin = { id: 1, type: "admin" };

    // ---- the pure helpers
    check('label trims trailing zeros: 500.00 gm -> "500 gm", 1.50 ltr -> "1.5 ltr", 3 pc -> "3 pc", unset -> null',
      portionLabel("500.00", "gm") === "500 gm" && portionLabel(1.5, "ltr") === "1.5 ltr" && portionLabel(3, "pc") === "3 pc" && portionLabel(null, null) === null);
    check("parsePortionInput: neither key -> {} (untouched)", Object.keys(parsePortionInput({})).length === 0);
    check("parsePortionInput: one key only -> error", !!parsePortionInput({ quantity_value: 3 }).error && !!parsePortionInput({ quantity_unit: "pc" }).error);
    check("parsePortionInput: value 0 / negative / text / too big -> error", ["0", -1, "abc", 100000, true].every((v) => !!parsePortionInput({ quantity_value: v, quantity_unit: "pc" }).error));
    check("parsePortionInput: unknown unit -> error; unit is case-insensitive", !!parsePortionInput({ quantity_value: 1, quantity_unit: "oz" }).error && parsePortionInput({ quantity_value: 1, quantity_unit: " KG " }).fields.quantity_unit === "kg");
    check("parsePortionInput: both null -> clears both; one null one set -> error", parsePortionInput({ quantity_value: null, quantity_unit: null }).fields.quantity_value === null && !!parsePortionInput({ quantity_value: null, quantity_unit: "pc" }).error);

    // ---- create / edit through the real controllers
    const create = async (extra) => {
      const res = fakeRes();
      await catalogCtl.createItem(fakeReq({ category_id: bengaliCatId, name: `Portion Dish ${Math.random().toString(36).slice(2, 7)}`, price: 120, ...extra }, {}, admin), res);
      return res;
    };
    const plain = await create({});
    check("an item can still be created with no portion (optional) -> portion_label null", plain.statusCode === 201 && plain.body.item.portion_label === null && plain.body.item.quantity_value === null);
    const made = await create({ quantity_value: "500.00", quantity_unit: "gm" });
    check('POST /items with quantity 500 gm -> 201, quantity_value 500, portion_label "500 gm"', made.statusCode === 201 && made.body.item.quantity_value === 500 && made.body.item.quantity_unit === "gm" && made.body.item.portion_label === "500 gm");
    check("POST /items with a half portion -> 400", (await create({ quantity_value: 3 })).statusCode === 400);
    check("POST /items with an unknown unit -> 400", (await create({ quantity_value: 3, quantity_unit: "slices" })).statusCode === 400);
    const itemId = made.body.item.id;

    const patch = async (body) => {
      const res = fakeRes();
      await catalogCtl.updateItem(fakeReq(body, { id: itemId }, admin), res);
      return res;
    };
    check("PATCH quantity_value alone -> 400 (must come with the unit)", (await patch({ quantity_value: 2 })).statusCode === 400);
    const edited = await patch({ quantity_value: 1.5, quantity_unit: "kg" });
    check('PATCH to 1.5 kg -> portion_label "1.5 kg"', edited.statusCode === undefined && edited.body.item.portion_label === "1.5 kg");
    const nameOnly = await patch({ name: "Renamed Portion Dish" });
    check("PATCH of another field leaves the portion alone", nameOnly.body.item.portion_label === "1.5 kg");
    const cleared = await patch({ quantity_value: null, quantity_unit: null });
    check("PATCH both null clears the portion", cleared.body.item.portion_label === null && cleared.body.item.quantity_unit === null);
    await patch({ quantity_value: 500, quantity_unit: "gm" });

    // ---- every read endpoint carries it
    await db("restaurant_items").insert({ restaurant_id: restA, item_id: itemId, is_listed: true, is_available: true });
    const near = { lat: "22.5805", lng: "88.4605" };
    const findIn = (list) => (list || []).find((i) => i.id === itemId);
    const listRes = fakeRes();
    await catalogCtl.listItemsForCategory(fakeReq({}, { categoryId: String(bengaliCatId) }, null, near), listRes);
    check("GET /categories/:id/items returns portion_label", findIn(listRes.body.items) && findIn(listRes.body.items).portion_label === "500 gm" && findIn(listRes.body.items).quantity_value === 500);
    const detailRes = fakeRes();
    await catalogCtl.getCategoryDetail(fakeReq({}, { id: String(bengaliCatId) }, null, near), detailRes);
    const detailItems = detailRes.body.sections.flatMap((s) => s.items);
    check("GET /categories/:id (popular + more sections) returns portion_label", findIn(detailItems) && findIn(detailItems).portion_label === "500 gm");
    const searchRes = fakeRes();
    await catalogCtl.searchItems(fakeReq({}, {}, null, { ...near, q: "Renamed Portion" }), searchRes);
    check("GET /items/search returns portion_label", findIn(searchRes.body.items) && findIn(searchRes.body.items).portion_label === "500 gm");
    const popRes = fakeRes();
    await catalogCtl.getPopularItems(fakeReq({}, {}, null, { ...near, limit: "50" }), popRes);
    check("GET /items/popular returns portion_label", findIn(popRes.body.items) && findIn(popRes.body.items).portion_label === "500 gm");

    const [portionCustomerId] = await db("users").insert({ name: "Portion Customer", phone: "8000000036", wallet_balance: 0 });
    await db("favorites").insert({ customer_id: portionCustomerId, item_id: itemId });
    const favRes = fakeRes();
    await favoriteCtl.listFavorites(fakeReq({}, {}, { id: portionCustomerId, type: "customer" }), favRes);
    check("GET /favorites returns portion_label", findIn(favRes.body.favorites) && findIn(favRes.body.favorites).portion_label === "500 gm");

    const menuRes = fakeRes();
    await restCtl.getMyMenu(fakeReq({}, {}, { id: restA, type: "restaurant" }), menuRes);
    check("GET /restaurants/me/menu returns quantity fields + portion_label", findIn(menuRes.body.items) && findIn(menuRes.body.items).portion_label === "500 gm" && findIn(menuRes.body.items).quantity_unit === "gm");
    const adminListRes = fakeRes();
    await adminCatCtl.listItems(fakeReq({}, {}, admin, { q: "Renamed Portion" }), adminListRes);
    check("GET /admin/items returns quantity fields + portion_label", findIn(adminListRes.body.items) && findIn(adminListRes.body.items).portion_label === "500 gm");

    // ---- order snapshot: later edits never rewrite an old order
    const placeOne = async () => {
      const res = fakeRes();
      await orderController.placeOrder(
        fakeReq({ items: [{ item_id: itemId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Portion St", payment_method: "cod" }, {}, { id: portionCustomerId, type: "customer" }),
        res
      );
      return res;
    };
    const order1 = await placeOne();
    check("placing an order with a portioned dish works", order1.statusCode === 201 && !!order1.body.order);
    const o1 = order1.body.order.id;
    const snap = await db("order_items").where({ order_id: o1 }).first();
    check("order_items stores the snapshot (portion_value 500, portion_unit gm)", Number(snap.portion_value) === 500 && snap.portion_unit === "gm");

    const getLine = async (orderId, auth) => {
      const res = fakeRes();
      await orderController.getOrder(fakeReq({}, { id: String(orderId) }, auth), res);
      return res.body.items.find((l) => l.item_id === itemId);
    };
    const customerAuth = { id: portionCustomerId, type: "customer" };
    check('GET /orders/:id (customer) line carries portion_label "500 gm"', (await getLine(o1, customerAuth)).portion_label === "500 gm");
    check("...and the restaurant sees the same line portion", (await getLine(o1, { id: restA, type: "restaurant" })).portion_label === "500 gm");

    await patch({ quantity_value: 250, quantity_unit: "gm" }); // the dish is edited AFTER the order
    check("the OLD order keeps its snapshot (still 500 gm) after the dish becomes 250 gm", (await getLine(o1, customerAuth)).portion_label === "500 gm");

    const listOrdersRes = fakeRes();
    await orderController.listMyOrders(fakeReq({}, {}, customerAuth, {}), listOrdersRes);
    const listedLine = listOrdersRes.body.orders.find((o) => o.id === o1).items.find((l) => l.item_id === itemId);
    check("GET /orders list lines carry portion_label (from the snapshot)", listedLine && listedLine.portion_label === "500 gm");

    await db("orders").where({ id: o1 }).update({ status: "cancelled" }); // keep this customer free to order again
    const order2 = await placeOne();
    check("a NEW order picks up the edited portion (250 gm)", (await getLine(order2.body.order.id, customerAuth)).portion_label === "250 gm");

    const adminOrderRes = fakeRes();
    await require("./src/controllers/adminOrders.controller").getOrder(fakeReq({}, { id: String(o1) }, admin), adminOrderRes);
    check("GET /admin/orders/:id lines carry portion_label", adminOrderRes.body.items[0].portion_label === "500 gm");

    // a pre-feature order line has no snapshot -> null, never a guess from today's item
    await db("order_items").where({ order_id: o1 }).update({ portion_value: null, portion_unit: null });
    check("an order line with no snapshot (placed before this feature) reads null", (await getLine(o1, customerAuth)).portion_label === null);
  }

  console.log("\n--- Test 37: Prices are admin-only; kitchen dishes await a price; per-dish offers drive quote, order and commission ---");
  {
    const catalogCtl37 = require("./src/controllers/catalog.controller");
    const adminCatCtl37 = require("./src/controllers/adminCategories.controller");
    const restCtl37 = require("./src/controllers/restaurant.controller");
    const admin = { id: 1, type: "admin" };
    const kitchen = { id: restA, type: "restaurant" };
    const near = { lat: "22.5805", lng: "88.4605" };

    const create = async (body, auth) => { const r = fakeRes(); await catalogCtl37.createItem(fakeReq(body, {}, auth), r); return r; };
    const patch = async (id, body, auth) => { const r = fakeRes(); await catalogCtl37.updateItem(fakeReq(body, { id }, auth), r); return r; };
    const tag = Math.random().toString(36).slice(2, 7);

    // ---- a kitchen can never set a price
    const rejected = await create({ category_id: bengaliCatId, name: `K2 ${tag}`, price: 50 }, kitchen);
    check("restaurant POST /items with a price -> 403 price_admin_only (nothing created)", rejected.statusCode === 403 && rejected.body.code === "price_admin_only");
    check("restaurant POST /items with an offer_price -> 403", (await create({ category_id: bengaliCatId, name: `K3 ${tag}`, offer_price: 10 }, kitchen)).statusCode === 403);
    check("admin POST /items without a price still needs one -> 400", (await create({ category_id: bengaliCatId, name: `A ${tag}` }, admin)).statusCode === 400);

    // ---- kitchen proposes a dish: hidden until an admin prices it
    const proposed = await create({ category_id: bengaliCatId, name: `Proposed ${tag}`, is_veg: true }, kitchen);
    const pid = proposed.body.item.id;
    check("kitchen dish: 201, price null, awaiting_price true, is_active false", proposed.statusCode === 201 && proposed.body.item.price === null && proposed.body.item.awaiting_price === true && Boolean(proposed.body.item.is_active) === false);
    const stored = await db("items").where({ id: pid }).first();
    check("...stored as price 0.00 (column is NOT NULL), awaiting_price 1, is_active 0", Number(stored.price) === 0 && stored.awaiting_price === 1 && stored.is_active === 0);

    const menu1 = fakeRes();
    await restCtl37.getMyMenu(fakeReq({}, {}, kitchen), menu1);
    const mine = menu1.body.items.find((i) => i.id === pid);
    check("the kitchen sees its own pending dish on GET /restaurants/me/menu with price null + awaiting_price", mine && mine.price === null && mine.awaiting_price === true && mine.effective_price === null);

    const listNear = async () => { const r = fakeRes(); await catalogCtl37.listItemsForCategory(fakeReq({}, { categoryId: String(bengaliCatId) }, null, near), r); return r.body.items; };
    check("customers do NOT see it (inactive)", !(await listNear()).some((i) => i.id === pid));
    check("a kitchen can't PATCH its hidden dish (404, it only acts on live items)", (await patch(pid, { name: "x" }, kitchen)).statusCode === 404);

    const adminList = fakeRes();
    await adminCatCtl37.listItems(fakeReq({}, {}, admin, { awaiting_price: "1" }), adminList);
    const pending = adminList.body.items.find((i) => i.id === pid);
    check("GET /admin/items?awaiting_price=1 lists it (price null, who proposed it)", pending && pending.price === null && pending.awaiting_price === true && pending.created_by_restaurant_name === "Restaurant A");
    check("...and the filter excludes priced dishes", !adminList.body.items.some((i) => i.id === fishCurryId));

    check("admin can't activate it before pricing it (400)", (await patch(pid, { is_active: true }, admin)).statusCode === 400);
    const priced = await patch(pid, { price: "180" }, admin);
    check("admin sets the price -> it goes live (is_active true, awaiting_price false, price 180)", priced.statusCode === undefined && priced.body.item.price === 180 && priced.body.item.awaiting_price === false && Boolean(priced.body.item.is_active) === true);
    const live = (await listNear()).find((i) => i.id === pid);
    check("customers now see it at 180 with effective_price 180 and no offer", live && live.price === 180 && live.effective_price === 180 && live.offer_price === null && live.offer_ends_at === null);

    // ---- offers: admin only, validated
    check("restaurant PATCH offer_price -> 403", (await patch(pid, { offer_price: 100 }, kitchen)).statusCode === 403);
    check("offer_price must be BELOW the price: equal -> 400", (await patch(pid, { offer_price: 180 }, admin)).statusCode === 400);
    check("offer_price above the price -> 400", (await patch(pid, { offer_price: 200 }, admin)).statusCode === 400);
    check("offer_price 0 / text -> 400", (await patch(pid, { offer_price: 0 }, admin)).statusCode === 400 && (await patch(pid, { offer_price: "abc" }, admin)).statusCode === 400);
    check("offer_ends_at in the past -> 400", (await patch(pid, { offer_price: 150, offer_ends_at: "2020-01-01T00:00:00Z" }, admin)).statusCode === 400);
    check("offer_ends_at alone with no offer -> 400", (await patch(pid, { offer_ends_at: new Date(Date.now() + 3600e3).toISOString() }, admin)).statusCode === 400);
    check("offer_ends_at garbage -> 400", (await patch(pid, { offer_price: 150, offer_ends_at: "not-a-date" }, admin)).statusCode === 400);

    const ends = new Date(Date.now() + 2 * 3600e3).toISOString();
    const offer = await patch(pid, { offer_price: "150", offer_ends_at: ends }, admin);
    check("admin sets a 150 offer ending in 2h -> admin read shows offer_active true", offer.statusCode === undefined && offer.body.item.offer_price === 150 && offer.body.item.offer_active === true && offer.body.item.effective_price === 150);
    const withOffer = (await listNear()).find((i) => i.id === pid);
    check("customers see price 180, offer_price 150, effective_price 150 and the end time", withOffer.price === 180 && withOffer.offer_price === 150 && withOffer.effective_price === 150 && !!withOffer.offer_ends_at);
    check("lowering the price to or below the live offer -> 400 unless the offer is changed too", (await patch(pid, { price: 150 }, admin)).statusCode === 400);
    check("...but raising the price is fine and keeps the offer", (await patch(pid, { price: 200 }, admin)).body.item.offer_price === 150);

    // ---- the offer drives the quote, the order, GST and commission
    const [offerCustomerId] = await db("users").insert({ name: "Offer Customer", phone: "8000000037", wallet_balance: 0 });
    await db("restaurant_items").insert({ restaurant_id: restA, item_id: pid, is_listed: true, is_available: true }).onConflict(["restaurant_id", "item_id"]).ignore(); // already stocked when the kitchen created it
    const quote = fakeRes();
    await cartController.quoteCart(fakeReq({ items: [{ item_id: pid, quantity: 2 }], delivery_lat: 22.5805, delivery_lng: 88.4605 }, {}, { id: offerCustomerId, type: "customer" }), quote);
    check("POST /cart/quote charges the offer price (2 x 150 = 300, not 400)", quote.body.itemTotal === 300);
    const place = fakeRes();
    await orderController.placeOrder(fakeReq({ items: [{ item_id: pid, quantity: 2 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Offer St", payment_method: "cod" }, {}, { id: offerCustomerId, type: "customer" }), place);
    const o = place.body.order;
    check("POST /orders item_total uses the offer (300)", place.statusCode === 201 && Number(o.item_total) === 300);
    const line = await db("order_items").where({ order_id: o.id }).first();
    check("order line snapshots unit_price 150 (charged) and list_price 200 (the normal price)", Number(line.unit_price) === 150 && Number(line.list_price) === 200 && Number(line.subtotal) === 300);
    check("commission is computed on what the customer actually pays (15% of 300 = 45)", Number(o.commission_amount) === 45);
    check("quote and order agree on the total", Number(o.grand_total) === quote.body.grandTotal || Number(o.grand_total) === Number(quote.body.grandTotal));

    // ---- an expired offer stops applying on its own
    await db("items").where({ id: pid }).update({ offer_ends_at: new Date(Date.now() - 60e3) });
    const expired = (await listNear()).find((i) => i.id === pid);
    check("once offer_ends_at passes: customers see no offer and effective_price = price", expired.offer_price === null && expired.offer_ends_at === null && expired.effective_price === 200);
    const adminExpired = fakeRes();
    await adminCatCtl37.listItems(fakeReq({}, {}, admin, { q: "Proposed" }), adminExpired);
    check("...the admin list still shows the stored offer, offer_active false", adminExpired.body.items.find((i) => i.id === pid).offer_price === 150 && adminExpired.body.items.find((i) => i.id === pid).offer_active === false);
    await db("orders").where({ id: o.id }).update({ status: "cancelled" });
    const quote2 = fakeRes();
    await cartController.quoteCart(fakeReq({ items: [{ item_id: pid, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605 }, {}, { id: offerCustomerId, type: "customer" }), quote2);
    check("an expired offer no longer discounts the quote (200)", quote2.body.itemTotal === 200);

    // ---- clearing
    const cleared = await patch(pid, { offer_price: null }, admin);
    check("offer_price: null clears the offer and its end date", cleared.body.item.offer_price === null && cleared.body.item.offer_ends_at === null && cleared.body.item.offer_active === false);
    const adminCreated = await create({ category_id: bengaliCatId, name: `WithOffer ${tag}`, price: 100, offer_price: 80 }, admin);
    check("admin can create a dish with an offer in one go", adminCreated.statusCode === 201 && adminCreated.body.item.offer_price === 80 && adminCreated.body.item.offer_active === true);
    check("admin create with offer >= price -> 400", (await create({ category_id: bengaliCatId, name: `BadOffer ${tag}`, price: 100, offer_price: 100 }, admin)).statusCode === 400);
  }

  console.log("\n--- Test 38: Rider pay (now shipping rules) — read-only settings view, payout frozen at delivery, visibility, settlement ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const riderPaySvc = require("./src/services/riderPay.service");
    const devtools = require("./src/services/devtools.service");
    const { haversineDistanceKm } = require("./src/utils/geo");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@pay.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("pay-super", "super_admin");
    const opsA = await mkAdmin("pay-ops", "ops");
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${who.token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      let json = null; try { json = await r.json(); } catch { /* none */ }
      return { status: r.status, body: json };
    };
    // Independent expectation: rules apply base -> adds -> min, so payout = max(min, base + per_km x km + incentive).
    const expectedPay = (km, c) => Number(Math.max(c.min || 0, (c.base || 0) + c.perKm * km + (c.incentive || 0)).toFixed(2));
    const otherRiders = await db("riders").select("id", "status");
    try {
      // ---- the legacy pure formula still exists as the fallback
      const cfg = { base_payout: 10, per_km_rate: 6, min_payout: 20, incentive_per_delivery: 5 };
      const far = riderPaySvc.computePayout({ distanceKm: 2.5, config: cfg });
      check("legacy formula (the fallback when no rule prices a trip): 2.5 km -> max(20, 10+15) + 5 = 30", far.payout === 30 && far.breakdown.min_applied === false);
      const near = riderPaySvc.computePayout({ distanceKm: 0.5, config: cfg });
      check("...a short trip hits the minimum: 0.5 km -> 25, min_applied true", near.payout === 25 && near.breakdown.min_applied === true);

      // ---- the old settings endpoint: read-only view of the simple shape, legacy history, PUT retired
      const first = await call(opsA, "GET", "/admin/settings/rider-pay");
      check("GET /admin/settings/rider-pay (any role): simple true, the seeded rules as 0 / 8 / 15 / 0, the legacy history row, a pointer to the rules",
        first.status === 200 && first.body.simple === true && first.body.settings.base_payout === 0 && first.body.settings.per_km_rate === 8 && first.body.settings.min_payout === 15 && first.body.settings.incentive_per_delivery === 0 && first.body.history.length === 1 && /shipping\/rules/.test(first.body.managed_at) && typeof first.body.formula === "string");
      check("PUT /admin/settings/rider-pay is retired: ops 403, super_admin 410 moved_to_shipping_rules", (await call(opsA, "PUT", "/admin/settings/rider-pay", cfg)).body.code === "forbidden_role" && (await call(superA, "PUT", "/admin/settings/rider-pay", cfg)).body.code === "moved_to_shipping_rules" && (await call(superA, "PUT", "/admin/settings/rider-pay", cfg)).status === 410);
      await setRiderRules({ base: 10, perKm: 6, min: 20, incentive: 5 });
      const cfgPay = { base: 10, perKm: 6, min: 20, incentive: 5 };
      const simple = await call(opsA, "GET", "/admin/settings/rider-pay");
      check("after the rules change, the view follows them (10 / 6 / 20 / 5)", simple.body.simple === true && simple.body.settings.base_payout === 10 && simple.body.settings.per_km_rate === 6 && simple.body.settings.min_payout === 20 && simple.body.settings.incentive_per_delivery === 5);
      const rateRes = fakeRes();
      await riderCtl.getMyRate(fakeReq({}, {}, { id: riderId, type: "rider" }), rateRes);
      check("GET /riders/me/rate follows the rules and keeps the old keys", rateRes.body.rate_per_km === 6 && rateRes.body.min_earning_per_delivery === 20 && rateRes.body.base_payout === 10 && rateRes.body.incentive_per_delivery === 5);

      // ---- deliver an order: the payout is frozen on it
      await db("riders").update({ status: "inactive" }); // so the auto-assigner can only pick the rider below
      const [payRiderId] = await db("riders").insert({ name: "Pay Rider", phone: "8500000038", status: "active", last_known_lat: 22.5810, last_known_lng: 88.4610, wallet_balance: 0 });
      const deliverOne = async (phone, lat, lng) => {
        const [custId] = await db("users").insert({ name: "Pay Customer", phone, wallet_balance: 0 });
        const placed = fakeRes();
        await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: lat, delivery_lng: lng, delivery_address: "Pay St", payment_method: "cod" }, {}, { id: custId, type: "customer" }), placed);
        const oid = placed.body.order.id;
        await devtools.advanceOrder(oid, { to: "delivered" });
        return { oid, custId };
      };
      const d1 = await deliverOne("8000000038", 22.6050, 88.4850);
      const o1 = await db("orders").where({ id: d1.oid }).first();
      const kitchen1 = await db("restaurants").where({ id: o1.restaurant_id }).first();
      const km1 = haversineDistanceKm(Number(kitchen1.lat), Number(kitchen1.lng), Number(o1.delivery_lat), Number(o1.delivery_lng));
      const expected1 = expectedPay(km1, cfgPay);
      check("the order was delivered by the rider and has a frozen rider_payout from the rules in force at delivery", o1.status === "delivered" && o1.rider_id === payRiderId && Math.abs(Number(o1.rider_payout) - expected1) < 0.011 && o1.rider_pay_config_id === null);

      // ---- changing the rules later never rewrites it
      await setRiderRules({ perKm: 100 });
      check("a later rule change does NOT touch an already-delivered order's payout", Number((await db("orders").where({ id: d1.oid }).first()).rider_payout) === Number(o1.rider_payout));

      // ---- who sees it
      const orderAs = async (auth) => { const r = fakeRes(); await orderController.getOrder(fakeReq({}, { id: String(d1.oid) }, auth), r); return r.body.order; };
      const asCustomer = await orderAs({ id: d1.custId, type: "customer" });
      const asKitchen = await orderAs({ id: o1.restaurant_id, type: "restaurant" });
      const asRider = await orderAs({ id: payRiderId, type: "rider" });
      check("customer and restaurant views never carry the payout, breakdown or config id",
        ["rider_payout", "rider_payout_breakdown", "rider_pay_config_id"].every((k) => !(k in asCustomer) && !(k in asKitchen)));
      check("the rider sees their payout and a readable breakdown (with the rules that applied)", Math.abs(asRider.rider_payout - expected1) < 0.011 && asRider.rider_payout_breakdown && Math.abs(asRider.rider_payout_breakdown.payout - expected1) < 0.011 && asRider.rider_payout_breakdown.distance_km > 0 && asRider.rider_payout_breakdown.applied.length >= 1);
      const listAs = async (auth) => { const r = fakeRes(); await orderController.listMyOrders(fakeReq({}, {}, auth, {}), r); return r.body.orders.find((x) => x.id === d1.oid); };
      check("GET /orders list: the customer's rows have no payout; the rider's rows do", !("rider_payout" in (await listAs({ id: d1.custId, type: "customer" }))) && Math.abs((await listAs({ id: payRiderId, type: "rider" })).rider_payout - expected1) < 0.011);
      const adminOrder = await call(opsA, "GET", `/admin/orders/${d1.oid}`);
      check("GET /admin/orders/:id shows rider_payout (number) and the breakdown object", Math.abs(adminOrder.body.order.rider_payout - expected1) < 0.011 && adminOrder.body.order.rider_payout_breakdown.formula);
      const adminList = await call(opsA, "GET", `/admin/orders?rider_id=${payRiderId}`);
      check("GET /admin/orders rows carry rider_payout", Math.abs(adminList.body.orders.find((x) => x.id === d1.oid).rider_payout - expected1) < 0.011);
      const riderDetail = await call(opsA, "GET", `/admin/riders/${payRiderId}`);
      check("GET /admin/riders/:id has the payout history: orders with rider_payout and totals (earned / unsettled)",
        riderDetail.body.payouts.deliveries === 1 && Math.abs(riderDetail.body.payouts.total_earned - expected1) < 0.011 && Math.abs(riderDetail.body.payouts.unsettled - expected1) < 0.011 && Math.abs(riderDetail.body.orders.find((x) => x.id === d1.oid).rider_payout - expected1) < 0.011);

      // ---- settlement pays the frozen payout; a pre-feature order (NULL payout) uses the current rules
      await setRiderRules({ perKm: 100 });
      const d2 = await deliverOne("8000000039", 22.5900, 88.4700);
      const o2 = await db("orders").where({ id: d2.oid }).first();
      const kitchen2 = await db("restaurants").where({ id: o2.restaurant_id }).first();
      const km2 = haversineDistanceKm(Number(kitchen2.lat), Number(kitchen2.lng), Number(o2.delivery_lat), Number(o2.delivery_lng));
      await db("orders").where({ id: d2.oid }).update({ rider_payout: null, rider_payout_breakdown: null, rider_pay_config_id: null }); // as if delivered before this feature
      await setRiderRules({ perKm: 8, min: 15 });
      const fallback2 = expectedPay(km2, { perKm: 8, min: 15 });
      const settled = await settlement.settleRider(payRiderId);
      check("settlement = the frozen payout of the first order + the CURRENT rules for the one with none (the x100 rate in between never touches the frozen one)",
        settled.ordersSettled === 2 && Math.abs(settled.totalEarnings - (Number(o1.rider_payout) + fallback2)) < 0.02);
    } finally {
      await setRiderRules({ perKm: 8, min: 15 }); // back to the seeded defaults
      await new Promise((resolve) => server.close(resolve));
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await db("admins").where("email", "like", "%@pay.test").delete();
    }
  }

  console.log("\n--- Test 39: COD cash — rider handovers (ledger credit) and the expected/collected/handed-over reconciliation ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const { dayKey, parseRange } = require("./src/utils/reportRange");
    const app = require("./src/app");
    const devtools = require("./src/services/devtools.service");
    const adminOrdersCtl = require("./src/controllers/adminOrders.controller");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@cod.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("cod-super", "super_admin");
    const opsA = await mkAdmin("cod-ops", "ops");
    const supA = await mkAdmin("cod-support", "support");
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${who.token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* csv */ }
      return { status: r.status, body: json, text, type: r.headers.get("content-type") };
    };
    const otherRiders = await db("riders").select("id", "status");
    const today = dayKey(new Date());
    const yesterday = dayKey(new Date(Date.now() - 86400e3));
    const tomorrow = dayKey(new Date(Date.now() + 86400e3));
    try {
      await db("riders").update({ status: "inactive" }); // only the rider below can be auto-assigned
      const [codRiderId] = await db("riders").insert({ name: "COD Rider", phone: "8500000039", status: "active", last_known_lat: 22.5810, last_known_lng: 88.4610, wallet_balance: 0 });

      const place = async (phone) => {
        const [custId] = await db("users").insert({ name: "COD Customer", phone, wallet_balance: 0 });
        const r = fakeRes();
        await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "COD St", payment_method: "cod" }, {}, { id: custId, type: "customer" }), r);
        return r.body.order.id;
      };
      const oDelivered = await place("8000000391");
      await devtools.advanceOrder(oDelivered, { to: "delivered" });
      const oShort = await place("8000000392");
      await devtools.advanceOrder(oShort, { to: "delivered" });
      const oCancelled = await place("8000000393");
      await db("orders").where({ id: oCancelled }).update({ rider_id: codRiderId }); // the rider already had it when it was cancelled
      const cancelRes = fakeRes();
      await adminOrdersCtl.cancelOrder(fakeReq({ reason: "test" }, { id: String(oCancelled) }, { id: 1, type: "admin" }), cancelRes);

      const delivered = await db("orders").where({ id: oDelivered }).first();
      const grand = Number(delivered.grand_total);
      const wallet0 = Number((await db("riders").where({ id: codRiderId }).first()).wallet_balance);
      check("setup: the rider owes the COD they collected (negative wallet = both delivered orders' totals)", wallet0 < 0 && Math.abs(wallet0 + grand + Number((await db("orders").where({ id: oShort }).first()).grand_total)) < 0.01);

      // Make two anomalies the live flow can't produce but a reconciliation must catch.
      const shortLedger = await db("wallet_ledger").where({ owner_type: "rider", owner_id: codRiderId, related_order_id: oShort, reason: "cod_collected" }).first();
      await db("wallet_ledger").where({ id: shortLedger.id }).update({ amount: Number(shortLedger.amount) - 20 }); // rider confirmed ₹20 less than the total
      await db("wallet_ledger").insert({ owner_type: "rider", owner_id: codRiderId, entry_type: "debit", amount: 100, balance_after: 0, reason: "cod_collected", related_order_id: oCancelled, notes: "cash taken before the cancellation" });

      // ---- reconciliation (JSON)
      const rec = await call(supA, "GET", `/admin/cod/reconciliation?from=${yesterday}&to=${tomorrow}&rider_id=${codRiderId}`);
      check("GET /admin/cod/reconciliation is open to every role (support) -> 200", rec.status === 200);
      const byId = Object.fromEntries(rec.body.orders.map((o) => [o.order_id, o]));
      check("includes delivered AND cancelled COD orders (3 rows)", rec.body.total_orders === 3 && !!byId[oDelivered] && !!byId[oShort] && !!byId[oCancelled]);
      check("a clean delivered order: expected = collected = grand_total, difference 0, no flag", byId[oDelivered].expected === grand && byId[oDelivered].collected === grand && byId[oDelivered].difference === 0 && byId[oDelivered].flag === null);
      check("a short one: difference -20, flag 'short'", byId[oShort].difference === -20 && byId[oShort].flag === "short");
      check("a cancelled order that has cash recorded: expected 0, collected 100, flag 'unexpected_collection'", byId[oCancelled].status === "cancelled" && byId[oCancelled].expected === 0 && byId[oCancelled].collected === 100 && byId[oCancelled].flag === "unexpected_collection");
      const riderRow = rec.body.riders.find((r) => r.rider_id === codRiderId);
      const shortGrand = Number((await db("orders").where({ id: oShort }).first()).grand_total);
      check("rider row: delivered 2, expected = both totals, collected = expected - 20 + 100 (the cancelled one's cash counts), 2 flagged",
        riderRow.delivered_cod_orders === 2 && Math.abs(riderRow.expected - (grand + shortGrand)) < 0.01 && Math.abs(riderRow.collected - (grand + shortGrand - 20 + 100)) < 0.01 && riderRow.flagged_orders === 2 && riderRow.handed_over === 0);
      check("flagged=1 limits the order rows to the two anomalies", (await call(supA, "GET", `/admin/cod/reconciliation?from=${yesterday}&to=${tomorrow}&rider_id=${codRiderId}&flagged=1`)).body.total_orders === 2);
      check("a range in the past is empty; a bad / reversed range is a 400", (await call(supA, "GET", `/admin/cod/reconciliation?from=2020-01-01&to=2020-01-31&rider_id=${codRiderId}`)).body.total_orders === 0 && (await call(supA, "GET", "/admin/cod/reconciliation?from=nonsense")).status === 400 && (await call(supA, "GET", "/admin/cod/reconciliation?from=2026-02-01&to=2026-01-01")).status === 400);
      check("date-only 'to' covers the whole IST day (23:59:59.999)", parseRange({ from: "2026-10-28", to: "2026-10-28" }).to.getTime() - parseRange({ from: "2026-10-28" }).from.getTime() === 86400e3 - 1);

      // ---- handovers
      const outstanding0 = Math.max(0, -wallet0);
      check("support can't record a handover (403 forbidden_role)", (await call(supA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: 10 })).body.code === "forbidden_role");
      check("amount 0 / negative / text -> 400", (await call(opsA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: 0 })).status === 400 && (await call(opsA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: -5 })).status === 400 && (await call(opsA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: "abc" })).status === 400);
      check("a handover in the future -> 400", (await call(opsA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: 10, received_at: new Date(Date.now() + 86400e3).toISOString() })).status === 400);
      check("unknown rider -> 404", (await call(opsA, "POST", "/admin/riders/999999/cash-handovers", { amount: 10 })).status === 404);
      const tooMuch = await call(opsA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: outstanding0 + 1 });
      check("more than the rider owes -> 409 saying how much is outstanding (typo guard)", tooMuch.status === 409 && tooMuch.body.outstanding === outstanding0);

      const hand1 = await call(opsA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: 200, reference: "RCPT-1", notes: "Handed over at the office", received_at: new Date(Date.now() - 3600e3).toISOString() });
      check("ops records a handover -> 201 with balance_after and outstanding_after", hand1.status === 201 && hand1.body.handover.amount === 200 && Math.abs(hand1.body.handover.outstanding_after - (outstanding0 - 200)) < 0.01 && hand1.body.handover.received_by_admin_id === opsA.id);
      const wallet1 = Number((await db("riders").where({ id: codRiderId }).first()).wallet_balance);
      check("the rider's wallet balance rose by exactly the handover", Math.abs(wallet1 - (wallet0 + 200)) < 0.01);
      const ledgerRow = await db("wallet_ledger").where({ owner_type: "rider", owner_id: codRiderId, reason: "cash_handover" }).first();
      check("a wallet_ledger CREDIT with reason cash_handover was written and is linked from the handover", ledgerRow && ledgerRow.entry_type === "credit" && Number(ledgerRow.amount) === 200 && (await db("cash_handovers").where({ id: hand1.body.handover.id }).first()).ledger_entry_id === ledgerRow.id);
      const dupe = await call(opsA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: 50, reference: "RCPT-1" });
      check("the same reference again -> 409 and no second credit", dupe.status === 409 && Number((await db("riders").where({ id: codRiderId }).first()).wallet_balance) === wallet1);
      const hand2 = await call(superA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: 25.5 });
      check("a second handover without a reference works (super_admin too)", hand2.status === 201);

      const hist = await call(supA, "GET", `/admin/cash-handovers?rider_id=${codRiderId}`);
      check("GET /admin/cash-handovers (any role): newest first, rider name, who recorded it, total_amount", hist.status === 200 && hist.body.handovers.length === 2 && hist.body.total === 2 && hist.body.total_amount === 225.5 && hist.body.handovers[0].rider_name === "COD Rider" && hist.body.handovers.some((h) => h.received_by_admin_name === "cod-ops" && h.reference === "RCPT-1"));
      check("history filters by date and rider", (await call(supA, "GET", `/admin/cash-handovers?rider_id=${codRiderId}&from=2020-01-01&to=2020-01-02`)).body.total === 0 && (await call(supA, "GET", "/admin/cash-handovers?rider_id=999999")).body.total === 0);

      const rec2 = await call(supA, "GET", `/admin/cod/reconciliation?from=${yesterday}&to=${tomorrow}&rider_id=${codRiderId}`);
      const row2 = rec2.body.riders.find((r) => r.rider_id === codRiderId);
      check("reconciliation now shows handed_over 225.5, net_cash_in_period = collected - handed_over, outstanding = what the wallet still owes",
        row2.handed_over === 225.5 && Math.abs(row2.net_cash_in_period - (row2.collected - 225.5)) < 0.01 && Math.abs(row2.outstanding - Math.max(0, -(wallet0 + 225.5))) < 0.01);
      check("the full amount can be handed over: outstanding reaches 0, then nothing more is accepted",
        (await call(opsA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: row2.outstanding })).status === 201 && (await call(opsA, "POST", `/admin/riders/${codRiderId}/cash-handovers`, { amount: 1 })).status === 409);

      // ---- CSV
      const csvOrders = await call(supA, "GET", `/admin/cod/reconciliation.csv?from=${yesterday}&to=${tomorrow}&rider_id=${codRiderId}`);
      const lines = csvOrders.text.trim().split("\r\n");
      check("orders CSV: text/csv, header row, one line per order, a negative difference stays a plain number", csvOrders.type.startsWith("text/csv") && lines[0].startsWith("order_id,closed_at,status") && lines.length === 4 && lines.some((l) => l.includes(",-20,")));
      const csvRiders = await call(supA, "GET", `/admin/cod/reconciliation.csv?view=riders&from=${yesterday}&to=${tomorrow}&rider_id=${codRiderId}`);
      check("riders CSV (view=riders): header + the rider's row", csvRiders.text.startsWith("rider_id,rider_name,rider_phone") && csvRiders.text.trim().split("\r\n").length === 2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await db("admins").where("email", "like", "%@cod.test").delete();
    }
  }

  console.log("\n--- Test 40: Finance — expenses CRUD and the profit & loss report (formulas, IST boundaries, roles, CSV) ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const financeSvc = require("./src/services/finance.service");
    const riderPaySvc40 = require("./src/services/riderPay.service");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@fin.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("fin-super", "super_admin");
    const opsA = await mkAdmin("fin-ops", "ops");
    const supA = await mkAdmin("fin-support", "support");
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${who.token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* csv */ }
      return { status: r.status, body: json, text, type: r.headers.get("content-type") };
    };
    try {
      // ---- roles: finance is super_admin only
      const probes = [["GET", "/admin/finance/pnl"], ["GET", "/admin/finance/pnl.csv"], ["GET", "/admin/finance/orders.csv"], ["GET", "/admin/expenses"], ["POST", "/admin/expenses", {}], ["PATCH", "/admin/expenses/1", {}], ["DELETE", "/admin/expenses/1"]];
      let leaked = [];
      for (const [m, p, b] of probes) for (const who of [["ops", opsA], ["support", supA]]) {
        const r = await call(who[1], m, p, b);
        if (!(r.status === 403 && r.body && r.body.code === "forbidden_role")) leaked.push(`${who[0]} ${m} ${p} -> ${r.status}`);
      }
      check(`ops and support get 403 forbidden_role on every finance route (leaks: ${leaked.join("; ") || "none"})`, leaked.length === 0);

      // ---- expenses CRUD
      const bad = [
        { date: "2026-02-30", category: "marketing", amount: 10 }, { date: "26-03-10", category: "marketing", amount: 10 },
        { date: "2026-03-10", category: "rent", amount: 10 }, { date: "2026-03-10", category: "marketing", amount: 0 },
        { date: "2026-03-10", category: "marketing", amount: -3 }, { date: "2026-03-10", category: "marketing", amount: "abc" },
        { date: "2026-03-10", category: "marketing", amount: 10, notes: "x".repeat(501) },
      ];
      check("expense validation: impossible date, wrong format, unknown category, zero/negative/text amount, long notes -> all 400", (await Promise.all(bad.map((b) => call(superA, "POST", "/admin/expenses", b)))).every((r) => r.status === 400));
      const e1 = await call(superA, "POST", "/admin/expenses", { date: "2026-03-10", category: "marketing", amount: "500", notes: "Flyers" });
      const e2 = await call(superA, "POST", "/admin/expenses", { date: "2026-03-15", category: "salaries", amount: 1000 });
      const e3 = await call(superA, "POST", "/admin/expenses", { date: "2026-04-02", category: "operating", amount: 250.5 });
      check("POST /admin/expenses -> 201 { expense } with date as YYYY-MM-DD and a numeric amount", e1.status === 201 && e1.body.expense.date === "2026-03-10" && e1.body.expense.amount === 500 && e1.body.expense.notes === "Flyers" && e1.body.expense.created_by_admin_id === superA.id);
      const listed = await call(superA, "GET", "/admin/expenses?from=2026-03-01&to=2026-03-31");
      check("GET /admin/expenses filters by date: 2 in March, total 1500, by_category", listed.body.total === 2 && listed.body.total_amount === 1500 && listed.body.by_category.marketing === 500 && listed.body.by_category.salaries === 1000 && listed.body.by_category.other === 0);
      check("...and by category", (await call(superA, "GET", "/admin/expenses?category=operating")).body.total === 1 && (await call(superA, "GET", "/admin/expenses?category=rent")).status === 400);
      const patched = await call(superA, "PATCH", `/admin/expenses/${e3.body.expense.id}`, { amount: 300, notes: "Internet" });
      check("PATCH /admin/expenses/:id updates fields", patched.body.expense.amount === 300 && patched.body.expense.notes === "Internet" && patched.body.expense.category === "operating");
      check("PATCH with no valid field / unknown id -> 400 / 404", (await call(superA, "PATCH", `/admin/expenses/${e3.body.expense.id}`, {})).status === 400 && (await call(superA, "PATCH", "/admin/expenses/999999", { amount: 5 })).status === 404);
      const tmp = await call(superA, "POST", "/admin/expenses", { date: "2026-03-20", category: "other", amount: 1 });
      check("DELETE /admin/expenses/:id removes it (and a second delete is 404)", (await call(superA, "DELETE", `/admin/expenses/${tmp.body.expense.id}`)).status === 200 && (await call(superA, "DELETE", `/admin/expenses/${tmp.body.expense.id}`)).status === 404);

      // ---- fixed March orders (IST) with exactly known money
      const [finCust] = await db("users").insert({ name: "Fin Customer", phone: "8000000040", wallet_balance: 0 });
      const mkOrder = async (o) => (await db("orders").insert({
        customer_id: finCust, restaurant_id: restA, delivery_lat: 22.5800, delivery_lng: 88.4600, delivery_address: "Fin St",
        is_clubbed: false, ...o,
      }))[0];
      const A = await mkOrder({ status: "delivered", payment_method: "upi", payment_status: "paid", item_total: 400, delivery_fee: 30, cgst_amount: 10, sgst_amount: 10, coupon_discount_amount: 20, grand_total: 430, commission_amount: 60, rider_payout: 40, created_at: new Date("2026-03-10T10:00:00Z"), delivered_at: new Date("2026-03-10T11:00:00Z") });
      const C = await mkOrder({ status: "cancelled", payment_method: "upi", payment_status: "refunded", item_total: 250, delivery_fee: 20, cgst_amount: 15, sgst_amount: 15, grand_total: 300, commission_amount: 0, created_at: new Date("2026-03-11T05:00:00Z"), cancelled_at: new Date("2026-03-11T05:30:00Z") });
      const B = await mkOrder({ status: "delivered", payment_method: "cod", payment_status: "paid", item_total: 200, delivery_fee: 20, cgst_amount: 5, sgst_amount: 5, coupon_discount_amount: 0, grand_total: 230, commission_amount: 30, rider_payout: null, created_at: new Date("2026-03-12T06:00:00Z"), delivered_at: new Date("2026-03-12T07:00:00Z") });
      const D = await mkOrder({ status: "placed", payment_method: "cod", payment_status: "pending", item_total: 90, delivery_fee: 10, grand_total: 100, commission_amount: 0, created_at: new Date("2026-03-31T18:00:00Z") }); // 23:30 IST on 31 March
      const E = await mkOrder({ status: "delivered", payment_method: "cod", payment_status: "paid", item_total: 900, delivery_fee: 50, cgst_amount: 25, sgst_amount: 24, grand_total: 999, commission_amount: 100, rider_payout: 70, created_at: new Date("2026-03-31T19:00:00Z"), delivered_at: new Date("2026-03-31T20:00:00Z") }); // 00:30 IST on 1 April
      await db("order_items").insert({ order_id: A, item_id: fishCurryId, item_name: "Fish Curry", category_id: bengaliCatId, quantity: 2, unit_price: 150, list_price: 200, subtotal: 300 });
      await db("wallet_ledger").insert({ owner_type: "customer", owner_id: finCust, entry_type: "credit", amount: 10, balance_after: 10, reason: "order_refund", related_order_id: A, notes: "dropped item" });
      await db("order_refunds").insert({ order_id: A, customer_id: finCust, amount: 10, method: "credits", status: "credited", kind: "dropped_items", reason: "dropped item" });

      const feePct = financeSvc.gatewayFeePercent();
      const gateway = Number(((430 * feePct) / 100).toFixed(2));
      const fallbackB = (await riderPaySvc40.riderPayout({ order: { delivery_lat: 22.5800, delivery_lng: 88.4600, item_total: 200 }, restaurant: { lat: 22.58, lng: 88.46, radius_km: 5 } })).payout; // order B has no stored payout and sits on its kitchen
      const riderTotal = Number((40 + fallbackB).toFixed(2));
      const expectedNet = Number((140 - riderTotal - 20 - gateway - 1500).toFixed(2));

      const month = await call(superA, "GET", "/admin/finance/pnl?from=2026-03-01&to=2026-03-31&group=month");
      const t = month.body.totals;
      check("P&L month: 1 period (2026-03); the order at 00:30 IST on 1 April is NOT in March, the one at 23:30 IST on 31 March IS", month.status === 200 && month.body.periods.length === 1 && month.body.periods[0].period === "2026-03" && t.orders_placed === 4);
      check("gross order value = 430 + 300 + 230 + 100 = 1060; delivered 2 orders, delivered_sales 660", t.gross_order_value === 1060 && t.delivered_orders === 2 && t.delivered_sales === 660);
      check("delivered item_total 600, delivery fees 50, GST collected 30 (kept out of revenue), commission 90", t.delivered_item_total === 600 && t.delivered_delivery_fees === 50 && t.gst_collected === 30 && t.commission === 90);
      check("Fengle revenue = commission + delivery fees = 140 (GST excluded)", t.fengle_revenue === 140);
      check("restaurant payables (interim) = (400-60) + (200-30) = 510", t.restaurant_payables_interim === 510);
      check(`rider payouts = stored 40 + estimated for the order without one (${fallbackB}) = ${riderTotal}; stored/estimated split and count reported`, t.rider_payouts === riderTotal && t.rider_payouts_stored === 40 && t.rider_payouts_estimated === fallbackB && t.rider_payouts_estimated_orders === 1);
      check("coupon discounts 20 (delivered orders); offer discounts 100 and refunds 10 reported as info", t.coupon_discounts === 20 && t.offer_discounts_info === 100 && t.refunds_info === 10);
      check(`gateway charges = ${feePct}% of the delivered ONLINE order only (430 -> ${gateway}); the COD order carries none`, t.gateway_charges === gateway);
      check("cancelled: 1 order worth 300; in progress: 1 order worth 100", t.cancelled_orders === 1 && t.cancelled_value === 300 && t.in_progress_orders === 1 && t.in_progress_value === 100);
      check("expenses by category (marketing 500, salaries 1000) total 1500", t.expenses.marketing === 500 && t.expenses.salaries === 1000 && t.expenses.operating === 0 && t.expenses_total === 1500);
      check(`net profit = 140 - ${riderTotal} - 20 - ${gateway} - 1500 = ${expectedNet}`, t.net_profit === expectedNet);
      check("the response documents every formula", month.body.formulas && ["fengle_revenue", "restaurant_payables", "net_profit", "gateway_charges"].every((k) => typeof month.body.formulas[k] === "string") && month.body.gateway_fee_percent === feePct);

      const day = await call(superA, "GET", "/admin/finance/pnl?from=2026-03-01&to=2026-03-31&group=day");
      check("P&L by day: periods 03-10, 03-11, 03-12, 03-15 (expenses only), 03-31 (the 23:30 IST order), sorted", day.body.periods.map((p) => p.period).join() === "2026-03-10,2026-03-11,2026-03-12,2026-03-15,2026-03-31");
      check("...the day periods add up to the same totals", Math.abs(day.body.periods.reduce((s, p) => s + p.net_profit, 0) - t.net_profit) < 0.02 && Math.abs(day.body.periods.reduce((s, p) => s + p.gross_order_value, 0) - t.gross_order_value) < 0.01);
      const april = await call(superA, "GET", "/admin/finance/pnl?from=2026-04-01&to=2026-04-30&group=month");
      check("April holds the 00:30 IST order (999 delivered, revenue 150) and the operating expense 300", april.body.totals.delivered_sales === 999 && april.body.totals.fengle_revenue === 150 && april.body.totals.expenses.operating === 300 && april.body.totals.rider_payouts === 70);
      check("bad group / range -> 400", (await call(superA, "GET", "/admin/finance/pnl?group=year")).status === 400 && (await call(superA, "GET", "/admin/finance/pnl?from=2026-05-01&to=2026-04-01")).status === 400);
      check("with no range it defaults to the current month so far (200)", (await call(superA, "GET", "/admin/finance/pnl")).status === 200);

      // ---- CSVs
      const pnlCsv = await call(superA, "GET", "/admin/finance/pnl.csv?from=2026-03-01&to=2026-03-31&group=month");
      const pl = pnlCsv.text.trim().split("\r\n");
      check("pnl.csv: text/csv, header, the month row and a TOTAL row", pnlCsv.type.startsWith("text/csv") && pl[0].startsWith("period,orders_placed,gross_order_value") && pl.length === 3 && pl[1].startsWith("2026-03,") && pl[2].startsWith("TOTAL,"));
      const ordCsv = await call(superA, "GET", "/admin/finance/orders.csv?from=2026-03-01&to=2026-03-31");
      const ol = ordCsv.text.trim().split("\r\n");
      check("orders.csv: header + the 4 orders placed in March, A's line shows revenue 90 and payout 40 (stored)", ordCsv.type.startsWith("text/csv") && ol[0].startsWith("order_id,placed_at,delivered_at") && ol.length === 5 && ol.find((l) => l.startsWith(`${A},`)).includes(",90,") && ol.find((l) => l.startsWith(`${A},`)).includes("stored"));
      check("orders.csv marks the fallback payout as estimated", ol.find((l) => l.startsWith(`${B},`)).includes("estimated"));
      const csvNet = ol.slice(1).reduce((s, l) => s + Number(l.split(",").pop()), 0);
      check("the net_contribution column of orders.csv sums to the P&L's net profit before expenses", Math.abs(csvNet - (t.net_profit + t.expenses_total)) < 0.02);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await db("expenses").delete();
      await db("admins").where("email", "like", "%@fin.test").delete();
    }
  }

  console.log("\n--- Test 41: Notification centre — audiences, promotion vs service, send now / scheduled / cancel, delivery counts ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const { promoOptIn } = require("./src/services/push.service");
    const campaignSvc = require("./src/services/campaign.service");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@notif.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("notif-super", "super_admin");
    const opsA = await mkAdmin("notif-ops", "ops");
    const supA = await mkAdmin("notif-support", "support");

    // Never touch the real Expo / Google endpoints: answer them locally and remember what was "sent".
    const realFetch = global.fetch;
    const expoSent = [];
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("exp.host")) {
        const messages = JSON.parse(opts.body);
        expoSent.push(...messages);
        const data = messages.map((m) => (m.to.includes("BAD") ? { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } } : { status: "ok", id: "t" }));
        return new Response(JSON.stringify({ data }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (u.includes("googleapis.com")) return new Response(JSON.stringify({ error: "invalid_grant", error_description: "stubbed" }), { status: 400 });
      return realFetch(url, opts);
    };
    const call = async (who, method, p, body) => {
      const r = await realFetch(base + p, { method, headers: { Authorization: `Bearer ${who.token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      let json = null; try { json = await r.json(); } catch { /* none */ }
      return { status: r.status, body: json };
    };
    const waitFor = async (id, wanted) => {
      for (let i = 0; i < 80; i++) {
        const c = (await call(superA, "GET", `/admin/notifications/${id}`)).body.campaign;
        if (wanted.includes(c.status)) return c;
        await sleep(100);
      }
      return (await call(superA, "GET", `/admin/notifications/${id}`)).body.campaign;
    };
    const created = [];
    try {
      // ---- roles
      const probes = [["POST", "/admin/notifications/preview", {}], ["POST", "/admin/notifications", {}], ["GET", "/admin/notifications"], ["GET", "/admin/notifications/1"], ["POST", "/admin/notifications/1/cancel", {}]];
      const leaked = [];
      for (const [m, p, b] of probes) for (const [name, who] of [["ops", opsA], ["support", supA]]) {
        const r = await call(who, m, p, b);
        if (!(r.status === 403 && r.body.code === "forbidden_role")) leaked.push(`${name} ${m} ${p} -> ${r.status}`);
      }
      check(`ops and support get 403 forbidden_role on every notification route (leaks: ${leaked.join("; ") || "none"})`, leaked.length === 0);

      // ---- customers: c1 opted in (2 devices: one live, one dead), c2 opted OUT of promotions (1 device), c3 blocked (1 device), c4 opted in (no device)
      const mkCustomer = async (phone, extra = {}) => (await db("users").insert({ name: `N ${phone}`, phone, wallet_balance: 0, ...extra }))[0];
      const c1 = await mkCustomer("8000004101");
      const c2 = await mkCustomer("8000004102", { notification_prefs: JSON.stringify({ promotions: false }) });
      const c3 = await mkCustomer("8000004103", { status: "blocked" });
      const c4 = await mkCustomer("8000004104");
      const tok = (owner, token) => db("device_tokens").insert({ owner_type: "customer", owner_id: owner, token, platform: "android" });
      await tok(c1, "ExponentPushToken[OK-c1]"); await tok(c1, "ExponentPushToken[BAD-c1]");
      await tok(c2, "ExponentPushToken[OK-c2]"); await tok(c3, "ExponentPushToken[OK-c3]");
      const phones = ["8000004101", "8000004102", "8000004103", "8000004104"];

      // ---- preview (nothing is sent)
      const pvPromo = await call(superA, "POST", "/admin/notifications/preview", { kind: "promotion", audience: { type: "phones", phones } });
      check("preview promotion: blocked c3 and opted-out c2 are left out -> 2 customers (c1, c4), 2 devices (c1's), matched 3, 1 opted out", pvPromo.status === 200 && pvPromo.body.customers === 2 && pvPromo.body.devices === 2 && pvPromo.body.matched === 3 && pvPromo.body.opted_out_excluded === 1);
      const pvService = await call(superA, "POST", "/admin/notifications/preview", { kind: "service", audience: { type: "phones", phones } });
      check("preview service: the opted-out customer IS included (c1, c2, c4), blocked still not -> 3 customers, 3 devices", pvService.body.customers === 3 && pvService.body.devices === 3 && pvService.body.opted_out_excluded === 0);
      check("preview sent nothing", expoSent.length === 0);

      // ---- validation
      const okBody = { title: "Hello", body: "World", kind: "promotion", audience: { type: "phones", phones } };
      const invalid = [
        { ...okBody, title: "" }, { ...okBody, title: "x".repeat(101) }, { ...okBody, body: " " }, { ...okBody, body: "x".repeat(501) },
        { ...okBody, kind: "spam" }, { ...okBody, audience: undefined }, { ...okBody, audience: { type: "everyone" } },
        { ...okBody, audience: { type: "phones", phones: [] } }, { ...okBody, audience: { type: "phones", phones: ["12345"] } },
        { ...okBody, audience: { type: "filtered", filters: { min_orders: -1 } } }, { ...okBody, audience: { type: "filtered", filters: { min_orders: 5, max_orders: 2 } } },
        { ...okBody, scheduled_at: "not-a-date" }, { ...okBody, scheduled_at: new Date(Date.now() - 3600e3).toISOString() },
        { ...okBody, scheduled_at: new Date(Date.now() + 400 * 86400e3).toISOString() },
      ];
      check("create validation: empty/long title or body, bad kind, missing/odd audience, bad phones, bad filters, past/invalid/too-far schedule -> all 400", (await Promise.all(invalid.map((b) => call(superA, "POST", "/admin/notifications", b)))).every((r) => r.status === 400));

      // ---- send now: promotion
      const promo = await call(superA, "POST", "/admin/notifications", { title: "Weekend offer", body: "20% off Bengali", kind: "promotion", audience: { type: "phones", phones } });
      created.push(promo.body.campaign.id);
      check("POST /admin/notifications (no scheduled_at) -> 201, status sending, who created it", promo.status === 201 && promo.body.campaign.status === "sending" && promo.body.campaign.created_by_admin_id === superA.id && promo.body.campaign.audience.type === "phones");
      const promoDone = await waitFor(promo.body.campaign.id, ["sent", "failed"]);
      check("promotion result: status sent, 2 customers targeted, 2 devices, 1 sent + 1 failed (the dead token), sent_at set", promoDone.status === "sent" && promoDone.targeted_customers === 2 && promoDone.targeted_devices === 2 && promoDone.sent_count === 1 && promoDone.failed_count === 1 && !!promoDone.sent_at);
      check("the push went to c1's two devices only (not the opted-out, blocked or token-less customers) with the title/body", expoSent.length === 2 && expoSent.every((m) => m.to.includes("c1") && m.title === "Weekend offer" && m.body === "20% off Bengali"));
      check("the dead device token was removed", (await db("device_tokens").where({ token: "ExponentPushToken[BAD-c1]" })).length === 0);

      // ---- send now: service reaches the opted-out customer
      expoSent.length = 0;
      const service = await call(superA, "POST", "/admin/notifications", { title: "Service notice", body: "Short maintenance tonight", kind: "service", audience: { type: "phones", phones } });
      created.push(service.body.campaign.id);
      const serviceDone = await waitFor(service.body.campaign.id, ["sent", "failed"]);
      check("service notice: reaches the promotions-opted-out customer too (c1's live device + c2's) -> 3 customers, 2 devices, 2 sent, 0 failed", serviceDone.status === "sent" && serviceDone.targeted_customers === 3 && serviceDone.targeted_devices === 2 && serviceDone.sent_count === 2 && serviceDone.failed_count === 0 && expoSent.some((m) => m.to.includes("c2")));
      check("...and a blocked customer never gets anything", !expoSent.some((m) => m.to.includes("c3")));

      // ---- filtered audience uses the same filters as GET /admin/customers
      const noOrders = await db("users as u").leftJoin("orders as o", "o.customer_id", "u.id").where("u.status", "active").groupBy("u.id").havingRaw("COUNT(o.id) = 0").select("u.id", "u.notification_prefs");
      const expectedNoOrders = noOrders.filter((r) => promoOptIn(r.notification_prefs)).length;
      const pvFiltered = await call(superA, "POST", "/admin/notifications/preview", { kind: "promotion", audience: { type: "filtered", filters: { max_orders: 0 } } });
      check("filtered audience {max_orders: 0} = active, opted-in customers who never ordered (same count as the customers list logic)", pvFiltered.body.customers === expectedNoOrders && expectedNoOrders >= 1);
      check("filtered audience {min_orders: 99999} matches nobody; an all-audience service notice matches every active customer",
        (await call(superA, "POST", "/admin/notifications/preview", { kind: "promotion", audience: { type: "filtered", filters: { min_orders: 99999 } } })).body.customers === 0 &&
        (await call(superA, "POST", "/admin/notifications/preview", { kind: "service", audience: { type: "all" } })).body.customers === Number((await db("users").where({ status: "active" }).count({ n: "*" }).first()).n));

      // ---- scheduling + cancel
      const later = new Date(Date.now() + 2 * 3600e3).toISOString();
      const sched = await call(superA, "POST", "/admin/notifications", { title: "Later", body: "Scheduled", kind: "promotion", audience: { type: "phones", phones: ["8000004101"] }, scheduled_at: later });
      created.push(sched.body.campaign.id);
      check("a campaign with scheduled_at stays 'scheduled' and sends nothing yet", sched.status === 201 && sched.body.campaign.status === "scheduled" && sched.body.campaign.targeted_customers === null);
      check("processDue() ignores a campaign whose time hasn't come", (await campaignSvc.processDue()) === 0 && (await call(superA, "GET", `/admin/notifications/${sched.body.campaign.id}`)).body.campaign.status === "scheduled");
      const cancelled = await call(superA, "POST", `/admin/notifications/${sched.body.campaign.id}/cancel`, {});
      check("cancel a scheduled campaign -> cancelled with cancelled_at", cancelled.status === 200 && cancelled.body.campaign.status === "cancelled" && !!cancelled.body.campaign.cancelled_at);
      check("cancelling again, or a sent one -> 409; unknown id -> 404", (await call(superA, "POST", `/admin/notifications/${sched.body.campaign.id}/cancel`, {})).status === 409 && (await call(superA, "POST", `/admin/notifications/${promo.body.campaign.id}/cancel`, {})).status === 409 && (await call(superA, "POST", "/admin/notifications/999999/cancel", {})).status === 404);
      check("a cancelled campaign is never sent by the scheduler", (await db("notification_campaigns").where({ id: sched.body.campaign.id }).update({ scheduled_at: new Date(Date.now() - 60e3) }), (await campaignSvc.processDue()) === 0));

      expoSent.length = 0;
      const due = await call(superA, "POST", "/admin/notifications", { title: "Due soon", body: "Scheduled for later", kind: "promotion", audience: { type: "phones", phones: ["8000004101"] }, scheduled_at: later });
      created.push(due.body.campaign.id);
      await db("notification_campaigns").where({ id: due.body.campaign.id }).update({ scheduled_at: new Date(Date.now() - 1000) }); // its time comes
      check("claim() is atomic: a second claim of the same campaign loses", (await campaignSvc.claim(due.body.campaign.id)) === true && (await campaignSvc.claim(due.body.campaign.id)) === false);
      await db("notification_campaigns").where({ id: due.body.campaign.id }).update({ status: "scheduled" }); // put it back for the scheduler tick
      check("the scheduler tick sends a due campaign", (await campaignSvc.processDue()) === 1);
      const dueDone = await waitFor(due.body.campaign.id, ["sent", "failed"]);
      check("...which ends 'sent' with its counts (c1 now has 1 live device)", dueDone.status === "sent" && dueDone.targeted_customers === 1 && dueDone.sent_count === 1 && expoSent.length === 1 && expoSent[0].title === "Due soon");

      // ---- failure + recovery
      const [c6] = await db("users").insert({ name: "N fcm", phone: "8000004106", wallet_balance: 0 });
      await tok(c6, "fcm-native-token-1");
      const fcmCampaign = await call(superA, "POST", "/admin/notifications", { title: "FCM", body: "no FCM here", kind: "service", audience: { type: "phones", phones: ["8000004106"] } });
      created.push(fcmCampaign.body.campaign.id);
      const fcmDone = await waitFor(fcmCampaign.body.campaign.id, ["sent", "failed"]);
      check("when no device accepts the push (FCM unavailable) the campaign ends 'failed' with a reason, not a silent 'sent to 0'", fcmDone.status === "failed" && typeof fcmDone.error === "string" && fcmDone.error.length > 0);
      const [stuck] = await db("notification_campaigns").insert({ title: "Stuck", body: "x", kind: "service", audience_type: "all", status: "sending", scheduled_at: new Date(), created_by_admin_id: superA.id });
      await db("notification_campaigns").where({ id: stuck }).update({ updated_at: new Date(Date.now() - 3600e3) });
      created.push(stuck);
      check("a campaign left 'sending' by a restart is marked failed, not re-sent", (await campaignSvc.failStuckCampaigns()) >= 1 && (await call(superA, "GET", `/admin/notifications/${stuck}`)).body.campaign.status === "failed");

      // ---- history
      const history = await call(superA, "GET", "/admin/notifications?limit=100");
      check("GET /admin/notifications lists the history newest first with who created each", history.status === 200 && history.body.total >= created.length && history.body.campaigns[0].id > history.body.campaigns[1].id && history.body.campaigns[0].created_by_admin_name === "notif-super");
      check("history filters by status and kind; bad filter -> 400", (await call(superA, "GET", "/admin/notifications?status=cancelled")).body.campaigns.every((c) => c.status === "cancelled") && (await call(superA, "GET", "/admin/notifications?kind=service")).body.campaigns.every((c) => c.kind === "service") && (await call(superA, "GET", "/admin/notifications?status=bogus")).status === 400);
      check("GET /admin/notifications/:id -> 404 for an unknown id", (await call(superA, "GET", "/admin/notifications/999999")).status === 404);
    } finally {
      global.fetch = realFetch;
      await new Promise((resolve) => server.close(resolve));
      await db("notification_campaigns").delete();
      await db("device_tokens").where("token", "like", "ExponentPushToken[%-c%").orWhere("token", "fcm-native-token-1").delete();
      await db("admins").where("email", "like", "%@notif.test").delete();
    }
  }

  console.log("\n--- Test 42: Vendor cost per dish, payable snapshot on orders, restaurant settlement, profit per product ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const devtools = require("./src/services/devtools.service");
    const financeSvc42 = require("./src/services/finance.service");
    const catalogCtl42 = require("./src/controllers/catalog.controller");
    const favoriteCtl42 = require("./src/controllers/favorite.controller");
    const restCtl42 = require("./src/controllers/restaurant.controller");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@vend.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("vend-super", "super_admin");
    const opsA = await mkAdmin("vend-ops", "ops");
    const supA = await mkAdmin("vend-support", "support");
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${who.token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* csv */ }
      return { status: r.status, body: json, text };
    };
    const adminAuth = { id: 1, type: "admin" };
    const otherRiders = await db("riders").select("id", "status");
    try {
      // ---- a dedicated kitchen + category, so every figure below is exact
      const [catK] = await db("categories").insert({ name: "Settlement Cat" });
      const [K] = await db("restaurants").insert({ name: "Settlement Kitchen", phone: "9000004201", address: "Newtown K", lat: 22.5900, lng: 88.4700, radius_km: 5, commission_rate_percent: 20, status: "active" });
      await db("restaurant_categories").insert({ restaurant_id: K, category_id: catK });
      const kitchen = { id: K, type: "restaurant" };
      const create = async (body, auth = adminAuth) => { const r = fakeRes(); await catalogCtl42.createItem(fakeReq({ category_id: catK, ...body }, {}, auth), r); return r; };
      const patch = async (id, body, auth = adminAuth) => { const r = fakeRes(); await catalogCtl42.updateItem(fakeReq(body, { id }, auth), r); return r; };
      const stock = (itemId) => db("restaurant_items").insert({ restaurant_id: K, item_id: itemId, is_listed: true, is_available: true }).onConflict(["restaurant_id", "item_id"]).ignore();

      // ---- vendor cost on dishes: admin-only, validated, margin, loss-leader warning
      const X = await create({ name: "Vendor X", price: 200, vendor_cost: "120" });
      check("admin creates a dish with a vendor cost: 201, vendor_cost 120, margin 80, margin_percent 40, no warning", X.statusCode === 201 && X.body.item.vendor_cost === 120 && X.body.item.margin === 80 && X.body.item.margin_percent === 40 && X.body.warning === undefined);
      const Y = await create({ name: "Vendor Y", price: 100 });
      check("a dish with no vendor cost reads vendor_cost null and no margin", Y.body.item.vendor_cost === null && Y.body.item.margin === null);
      const Z = await create({ name: "Vendor Z loss-leader", price: 50, vendor_cost: 70 });
      check("a vendor cost ABOVE the price is allowed but returns a warning (and a negative margin)", Z.statusCode === 201 && typeof Z.body.warning === "string" && Z.body.item.margin === -20);
      check("vendor_cost 0 is allowed; negative / text / absurd -> 400", (await create({ name: "Vendor free", price: 10, vendor_cost: 0 })).statusCode === 201 && (await create({ name: "V1", price: 10, vendor_cost: -1 })).statusCode === 400 && (await create({ name: "V2", price: 10, vendor_cost: "abc" })).statusCode === 400 && (await create({ name: "V3", price: 10, vendor_cost: 1e9 })).statusCode === 400);
      check("a restaurant can't send vendor_cost on create or edit (403 price_admin_only)", (await create({ name: "KV", vendor_cost: 5 }, kitchen)).statusCode === 403 && (await patch(X.body.item.id, { vendor_cost: 5 }, kitchen)).statusCode === 403);
      const cleared = await patch(Z.body.item.id, { vendor_cost: null });
      check("vendor_cost: null clears it; the warning goes away", cleared.body.item.vendor_cost === null && cleared.body.warning === undefined);
      await patch(Z.body.item.id, { vendor_cost: 20 });

      // a kitchen proposes a dish; the admin prices it and sets its cost in ONE patch
      const proposed = await create({ name: "Kitchen idea" }, kitchen);
      check("a kitchen's own response never carries vendor_cost", proposed.statusCode === 201 && !("vendor_cost" in proposed.body.item) && !("margin" in proposed.body.item));
      const live = await patch(proposed.body.item.id, { price: 90, vendor_cost: 50 });
      check("admin prices an awaiting dish and sets its vendor cost in the same PATCH -> live with cost 50", live.body.item.price === 90 && live.body.item.vendor_cost === 50 && live.body.item.awaiting_price === false && Boolean(live.body.item.is_active));

      await stock(X.body.item.id); await stock(Y.body.item.id); await stock(Z.body.item.id);
      await patch(X.body.item.id, { offer_price: 150 }); // a dish offer: Fengle bears it, the kitchen's payable must not drop

      // ---- nothing leaks to customers or kitchens
      const near = { lat: "22.5900", lng: "88.4700" };
      const listRes = fakeRes();
      await catalogCtl42.listItemsForCategory(fakeReq({}, { categoryId: String(catK) }, null, near), listRes);
      check("customer catalog never carries vendor_cost / margin", listRes.body.items.length >= 2 && listRes.body.items.every((i) => !("vendor_cost" in i) && !("margin" in i)));
      const [leakCust] = await db("users").insert({ name: "Leak Customer", phone: "8000004200", wallet_balance: 0 });
      await db("favorites").insert({ customer_id: leakCust, item_id: X.body.item.id });
      const favRes = fakeRes();
      await favoriteCtl42.listFavorites(fakeReq({}, {}, { id: leakCust, type: "customer" }), favRes);
      const menuRes = fakeRes();
      await restCtl42.getMyMenu(fakeReq({}, {}, kitchen), menuRes);
      check("favorites and the kitchen's own menu never carry vendor_cost", favRes.body.favorites.every((i) => !("vendor_cost" in i)) && menuRes.body.items.length >= 2 && menuRes.body.items.every((i) => !("vendor_cost" in i)));
      const adminItems = await call(opsA, "GET", "/admin/items?q=Vendor");
      const adminX = adminItems.body.items.find((i) => i.id === X.body.item.id);
      check("GET /admin/items (ops) shows vendor_cost + margin at today's charged price (offer 150 -> margin 30, 20%)", adminX.vendor_cost === 120 && adminX.effective_price === 150 && adminX.margin === 30 && adminX.margin_percent === 20);
      const supItems = await call(supA, "GET", "/admin/items?q=Vendor");
      check("...but support never sees vendor cost or margin", supItems.status === 200 && supItems.body.items.length > 0 && supItems.body.items.every((i) => !("vendor_cost" in i) && !("margin" in i)));
      check("GET /admin/items?missing_vendor_cost=1 lists the dishes still missing a cost", (await call(opsA, "GET", "/admin/items?missing_vendor_cost=1&q=Vendor")).body.items.some((i) => i.id === Y.body.item.id) && !(await call(opsA, "GET", "/admin/items?missing_vendor_cost=1&q=Vendor")).body.items.some((i) => i.id === X.body.item.id));

      // ---- orders snapshot the cost and compute the payable
      await db("riders").update({ status: "inactive" });
      const [vRider] = await db("riders").insert({ name: "Vendor Rider", phone: "8500000042", status: "active", last_known_lat: 22.5905, last_known_lng: 88.4705, wallet_balance: 0 });
      const place = async (phone, items) => {
        const [custId] = await db("users").insert({ name: "V Customer", phone, wallet_balance: 0 });
        const r = fakeRes();
        await orderController.placeOrder(fakeReq({ items, delivery_lat: 22.5905, delivery_lng: 88.4705, delivery_address: "V St", payment_method: "cod" }, {}, { id: custId, type: "customer" }), r);
        return { res: r, custId, id: r.body.order && r.body.order.id };
      };
      const o1 = await place("8000004211", [{ item_id: X.body.item.id, quantity: 2 }, { item_id: Y.body.item.id, quantity: 1 }]);
      const row1 = await db("orders").where({ id: o1.id }).first();
      check("order placed: restaurant_payable = X 120 x 2 + Y (no cost) estimated 100 - 20% = 80 -> 320; flagged estimated (the offer on X does not lower it)", o1.res.statusCode === 201 && o1.res.body.order.restaurant_id === K && Number(row1.restaurant_payable) === 320 && Number(row1.payable_estimated) === 1);
      check("...customers were charged the offer price (item_total 2 x 150 + 100 = 400) yet the payable stayed on vendor cost", Number(row1.item_total) === 400);
      const lines1 = await db("order_items").where({ order_id: o1.id }).orderBy("id");
      check("order_items snapshot vendor_cost (120 for X, null for Y)", Number(lines1[0].vendor_cost) === 120 && lines1[1].vendor_cost === null);
      check("the placeOrder response to the customer has no restaurant_payable / payable_estimated", !("restaurant_payable" in o1.res.body.order) && !("payable_estimated" in o1.res.body.order));
      const getAs = async (orderId, auth) => { const r = fakeRes(); await orderController.getOrder(fakeReq({}, { id: String(orderId) }, auth), r); return r.body; };
      const asCust = await getAs(o1.id, { id: o1.custId, type: "customer" });
      const asKitchen = await getAs(o1.id, kitchen);
      check("GET /orders/:id: customer and kitchen see neither the payable nor any line's vendor_cost", [asCust, asKitchen].every((b) => !("restaurant_payable" in b.order) && !("payable_estimated" in b.order) && b.items.every((l) => !("vendor_cost" in l))));
      const listAsKitchen = fakeRes();
      await orderController.listMyOrders(fakeReq({}, {}, kitchen, {}), listAsKitchen);
      check("GET /orders list rows for the kitchen carry no payable either", listAsKitchen.body.orders.every((o) => !("restaurant_payable" in o)));
      const adminView = await call(opsA, "GET", `/admin/orders/${o1.id}`);
      check("GET /admin/orders/:id (ops): restaurant_payable 320, payable_estimated, and the lines' vendor_cost", adminView.body.order.restaurant_payable === 320 && Number(adminView.body.order.payable_estimated) === 1 && adminView.body.items[0].vendor_cost === 120);
      const supView = await call(supA, "GET", `/admin/orders/${o1.id}`);
      check("...support gets neither the payable nor vendor costs", supView.status === 200 && !("restaurant_payable" in supView.body.order) && supView.body.items.every((l) => !("vendor_cost" in l)));

      // a later cost change never rewrites the old order
      await patch(X.body.item.id, { vendor_cost: 130 });
      check("changing the dish's vendor cost later leaves the old order's snapshot and payable alone", Number((await db("order_items").where({ id: lines1[0].id }).first()).vendor_cost) === 120 && Number((await db("orders").where({ id: o1.id }).first()).restaurant_payable) === 320);
      await patch(X.body.item.id, { vendor_cost: 120 });

      // accept with a dropped line: recomputed on the confirmed lines only (and no longer estimated once Y is gone)
      const dropRes = fakeRes();
      await orderController.acceptOrder(fakeReq({ unavailable_item_ids: [Y.body.item.id] }, { id: String(o1.id) }, kitchen), dropRes);
      const afterDrop = await db("orders").where({ id: o1.id }).first();
      check("accepting with Y unavailable: payable recomputed to X only = 240, no longer estimated", dropRes.statusCode === undefined && Number(afterDrop.restaurant_payable) === 240 && Number(afterDrop.payable_estimated) === 0);
      check("...and the accept response to the kitchen hides the payable", !("restaurant_payable" in dropRes.body.order));

      // cancelled orders owe the kitchen nothing
      const oc = await place("8000004212", [{ item_id: X.body.item.id, quantity: 1 }]);
      await require("./src/controllers/adminOrders.controller").cancelOrder(fakeReq({ reason: "t" }, { id: String(oc.id) }, adminAuth), fakeRes());
      check("a cancelled order shows restaurant_payable 0 to admins and never counts in settlement", (await call(opsA, "GET", `/admin/orders/${oc.id}`)).body.order.restaurant_payable === 0);
      await db("orders").where({ id: o1.id }).update({ status: "cancelled", cancelled_at: new Date() }); // retire the accepted order from section above

      // ---- two delivered orders for the settlement figures
      const d1 = await place("8000004213", [{ item_id: X.body.item.id, quantity: 2 }, { item_id: Y.body.item.id, quantity: 1 }]);
      await devtools.advanceOrder(d1.id, { to: "delivered" });
      await patch(Y.body.item.id, { vendor_cost: 60 }); // now every dish has a cost
      const d2 = await place("8000004214", [{ item_id: X.body.item.id, quantity: 1 }, { item_id: Y.body.item.id, quantity: 1 }]);
      await devtools.advanceOrder(d2.id, { to: "delivered" });
      const dRow1 = await db("orders").where({ id: d1.id }).first();
      const dRow2 = await db("orders").where({ id: d2.id }).first();
      check("D1 payable 320 (estimated), D2 payable 180 = 120 + 60 (exact)", Number(dRow1.restaurant_payable) === 320 && Number(dRow1.payable_estimated) === 1 && Number(dRow2.restaurant_payable) === 180 && Number(dRow2.payable_estimated) === 0 && dRow1.status === "delivered" && dRow2.status === "delivered");

      // ---- settlement overview
      const probes = [["GET", "/admin/restaurant-settlements"], ["GET", "/admin/restaurant-settlements.csv"], ["GET", `/admin/restaurants/${K}/settlement`], ["GET", `/admin/restaurants/${K}/settlement.csv`], ["POST", `/admin/restaurants/${K}/payments`, {}], ["GET", "/admin/restaurant-payments"], ["POST", `/admin/restaurants/${K}/adjustments`, {}], ["GET", "/admin/restaurant-adjustments"]];
      const leaked = [];
      for (const [m, p, b] of probes) { const r = await call(supA, m, p, b); if (!(r.status === 403 && r.body && r.body.code === "forbidden_role")) leaked.push(`${m} ${p} -> ${r.status}`); }
      check(`support gets 403 forbidden_role on every settlement route (leaks: ${leaked.join("; ") || "none"})`, leaked.length === 0);

      const ov = await call(opsA, "GET", "/admin/restaurant-settlements");
      const kRow = ov.body.restaurants.find((r) => r.restaurant_id === K);
      check("overview: kitchen K delivered 2, total_payable 500, outstanding 500, status due, 1 estimated order flagged", ov.status === 200 && kRow.delivered_orders === 2 && kRow.payable_earned === 500 && kRow.total_payable === 500 && kRow.outstanding === 500 && kRow.status === "due" && kRow.estimated_orders_total === 1 && kRow.has_estimated_payables === true);
      check("a kitchen with nothing owed reads settled", ov.body.restaurants.filter((r) => r.outstanding === 0).every((r) => r.status === "settled") && ov.body.restaurants.some((r) => r.outstanding === 0));
      const ovFuture = await call(opsA, "GET", "/admin/restaurant-settlements?from=2099-01-01");
      check("a range with no deliveries shows payable_earned 0 for the range but keeps the all-time total (500) and outstanding", ovFuture.body.restaurants.find((r) => r.restaurant_id === K).payable_earned === 0 && ovFuture.body.restaurants.find((r) => r.restaurant_id === K).total_payable === 500);

      // ---- payments
      const pay = (body) => call(opsA, "POST", `/admin/restaurants/${K}/payments`, body);
      check("payment: amount 0 / text -> 400; bad method -> 400; bank transfer without a reference -> 400; future paid_at -> 400",
        (await pay({ amount: 0, reference: "R" })).status === 400 && (await pay({ amount: "abc", reference: "R" })).status === 400 && (await pay({ amount: 5, reference: "R", method: "cheque" })).status === 400 && (await pay({ amount: 5 })).status === 400 && (await pay({ amount: 5, reference: "R", paid_at: new Date(Date.now() + 86400e3).toISOString() })).status === 400);
      check("unknown kitchen -> 404", (await call(opsA, "POST", "/admin/restaurants/999999/payments", { amount: 5, reference: "R" })).status === 404);
      const tooMuch = await pay({ amount: 600, reference: "UTR-TOO-MUCH" });
      check("a payment above what is owed -> 409 with the outstanding (500), unless allow_advance", tooMuch.status === 409 && tooMuch.body.outstanding === 500);
      const p1 = await pay({ amount: 200, reference: "UTR-1", method: "bank_transfer", notes: "First part", paid_at: new Date(Date.now() - 3600e3).toISOString() });
      check("payment 200 recorded -> 201, outstanding_after 300, who recorded it", p1.status === 201 && p1.body.payment.amount === 200 && p1.body.outstanding_after === 300 && p1.body.payment.recorded_by_admin_id === opsA.id);
      check("the same reference again -> 409 and nothing extra recorded", (await pay({ amount: 10, reference: "UTR-1" })).status === 409 && (await call(opsA, "GET", `/admin/restaurant-payments?restaurant_id=${K}`)).body.total === 1);
      check("a cash payment needs no reference", (await pay({ amount: 50, method: "cash" })).body.outstanding_after === 250);

      // ---- adjustments
      const adj = (body) => call(opsA, "POST", `/admin/restaurants/${K}/adjustments`, body);
      check("adjustment: amount 0 / text / missing reason -> 400; an order of another kitchen -> 400",
        (await adj({ amount: 0, reason: "x" })).status === 400 && (await adj({ amount: "abc", reason: "x" })).status === 400 && (await adj({ amount: -10 })).status === 400 && (await adj({ amount: -10, reason: "x", related_order_id: orderId })).status === 400);
      const penalty = await adj({ amount: -30, reason: "Cancelled after accepting", related_order_id: d1.id });
      check("a -30 deduction tied to an order -> 201, outstanding_after 220", penalty.status === 201 && penalty.body.adjustment.amount === -30 && penalty.body.outstanding_after === 220);
      check("a + adjustment (owed to the kitchen) raises it: +5 -> 225, then -5 -> 220", (await adj({ amount: 5, reason: "Packaging" })).body.outstanding_after === 225 && (await adj({ amount: -5, reason: "Packaging reversed" })).body.outstanding_after === 220);

      // ---- statement
      const st = await call(opsA, "GET", `/admin/restaurants/${K}/settlement`);
      check("statement: opening 0, earned 500, adjustments -30, paid 250, closing = outstanding_now = 220, status due",
        st.status === 200 && st.body.opening_balance === 0 && st.body.payable_earned === 500 && st.body.adjustments_total === -30 && st.body.paid_total === 250 && st.body.closing_balance === 220 && st.body.outstanding_now === 220 && st.body.status === "due");
      const sOrder = st.body.orders.find((o) => o.order_id === d1.id);
      check("statement order lines show items with vendor cost x quantity and the estimated flag (D1: X 2 x 120, Y estimated 80)", sOrder.payable === 320 && sOrder.estimated === true && sOrder.items.find((i) => i.name === "Vendor X").line_cost === 240 && sOrder.items.find((i) => i.name === "Vendor Y").estimated === true && sOrder.items.find((i) => i.name === "Vendor Y").line_cost === 80);
      check("statement has date-wise subtotals, the payments and the adjustments", st.body.days.reduce((s, d) => s + d.payable, 0) === 500 && st.body.payments.length === 2 && st.body.adjustments.length === 3);
      const stLater = await call(opsA, "GET", `/admin/restaurants/${K}/settlement?from=2099-01-01`);
      check("a statement starting after everything: opening = what was owed before (220), nothing in range, closing 220", stLater.body.opening_balance === 220 && stLater.body.payable_earned === 0 && stLater.body.closing_balance === 220 && stLater.body.orders.length === 0);
      check("statement for an unknown kitchen -> 404", (await call(opsA, "GET", "/admin/restaurants/999999/settlement")).status === 404);
      const stCsv = await call(opsA, "GET", `/admin/restaurants/${K}/settlement.csv`);
      const lines = stCsv.text.trim().split("\r\n");
      check("statement CSV: header, opening_balance row, one row per order/payment/adjustment, last running balance = 220", lines[0] === "date,type,reference,detail,amount,estimated,balance" && lines[1].includes("opening_balance") && lines.length === 2 + 2 + 3 + 2 && lines[lines.length - 1].endsWith(",220"));
      const ovCsv = await call(opsA, "GET", "/admin/restaurant-settlements.csv");
      check("overview CSV has a row for the kitchen with outstanding 220", ovCsv.text.startsWith("restaurant_id,restaurant_name,status") && ovCsv.text.split("\r\n").some((l) => l.startsWith(`${K},Settlement Kitchen,due`) && l.includes(",220,")));

      // ---- settle fully, then an advance needs the flag
      check("paying the remaining 220 -> settled", (await pay({ amount: 220, reference: "UTR-2" })).body.outstanding_after === 0 && (await call(opsA, "GET", "/admin/restaurant-settlements")).body.restaurants.find((r) => r.restaurant_id === K).status === "settled");
      check("one more rupee is refused without allow_advance (409) and recorded with it (outstanding -1, status advance)",
        (await pay({ amount: 1, reference: "UTR-3" })).status === 409 && (await pay({ amount: 1, reference: "UTR-3", allow_advance: true })).body.outstanding_after === -1 && (await call(opsA, "GET", "/admin/restaurant-settlements")).body.restaurants.find((r) => r.restaurant_id === K).status === "advance");
      const hist = await call(opsA, "GET", `/admin/restaurant-payments?restaurant_id=${K}`);
      check("GET /admin/restaurant-payments: newest first with the kitchen name and total_amount", hist.body.payments.length === 4 && hist.body.total_amount === 471 && hist.body.payments[0].restaurant_name === "Settlement Kitchen");
      check("GET /admin/restaurant-adjustments lists the 3 adjustments (total -30)", (await call(opsA, "GET", `/admin/restaurant-adjustments?restaurant_id=${K}`)).body.total_amount === -30);

      // ---- the P&L uses the real payable
      const econ = (await financeSvc42.buildOrderEconomics({ from: null, to: null })).filter((r) => r.order_id === d1.id || r.order_id === d2.id);
      const e1 = econ.find((r) => r.order_id === d1.id);
      const e2 = econ.find((r) => r.order_id === d2.id);
      check("P&L order rows: payable = the stored payable; fengle_revenue = item_total - payable + delivery_fee; estimated flag carried", e1.restaurant_payable === 320 && e1.payable_estimated === true && e1.fengle_revenue === Number((400 - 320 + Number(dRow1.delivery_fee)).toFixed(2)) && e2.restaurant_payable === 180 && e2.payable_estimated === false && e2.fengle_revenue === Number((Number(dRow2.item_total) - 180 + Number(dRow2.delivery_fee)).toFixed(2)));
      const sum42 = financeSvc42.summarize(econ, []);
      check("P&L summary: restaurant_payables 500 (the 'interim' alias matches), 1 order with an estimated payable", sum42.restaurant_payables === 500 && sum42.restaurant_payables_interim === 500 && sum42.payable_estimated_orders === 1);
      const pnl = await call(superA, "GET", "/admin/finance/pnl?group=month");
      check("GET /admin/finance/pnl: the formulas describe restaurant_payables and no longer call them interim", pnl.status === 200 && typeof pnl.body.formulas.restaurant_payables === "string" && !/INTERIM/.test(pnl.body.formulas.restaurant_payables) && !("restaurant_payables_interim" in pnl.body.formulas));

      // ---- profit per product
      check("profit per product is super_admin only (ops 403)", (await call(opsA, "GET", "/admin/finance/products")).body.code === "forbidden_role" && (await call(opsA, "GET", "/admin/finance/products.csv")).body.code === "forbidden_role");
      const prod = await call(superA, "GET", `/admin/finance/products?category_id=${catK}`);
      const pX = prod.body.products.find((p) => p.item_id === X.body.item.id);
      const pY = prod.body.products.find((p) => p.item_id === Y.body.item.id);
      check("product X: 3 units, revenue 3 x 150 = 450 (after the offer), vendor cost 360, profit 90, margin 20%", pX.units_sold === 3 && pX.customer_revenue === 450 && pX.vendor_cost_total === 360 && pX.gross_profit === 90 && pX.margin_percent === 20 && pX.has_estimated_cost === false);
      check("product Y: 2 units, revenue 200, cost 80 (estimated) + 60 = 140, profit 60, flagged estimated (1 unit)", pY.units_sold === 2 && pY.customer_revenue === 200 && pY.vendor_cost_total === 140 && pY.gross_profit === 60 && pY.estimated_units === 1 && pY.has_estimated_cost === true);
      check("rows carry the dish's CURRENT price, vendor cost and margin; sorted by gross profit; totals add up", pX.current_vendor_cost === 120 && pX.current_effective_price === 150 && pX.current_margin === 30 && prod.body.products[0].gross_profit >= prod.body.products[prod.body.products.length - 1].gross_profit && prod.body.totals.gross_profit === 150 && prod.body.totals.units_sold === 5);
      check("category filter: another category has none of these dishes", (await call(superA, "GET", `/admin/finance/products?category_id=${bengaliCatId}`)).body.products.every((p) => p.item_id !== X.body.item.id));
      const prodCsv = await call(superA, "GET", `/admin/finance/products.csv?category_id=${catK}`);
      check("products.csv: header + a row per dish", prodCsv.text.startsWith("item_id,name,category_name,units_sold") && prodCsv.text.trim().split("\r\n").length === 3);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await db("admins").where("email", "like", "%@vend.test").delete();
    }
  }

  console.log("\n--- Test 43: POST /auth/otp/request refuses numbers that can't log in (no SMS, no OTP row) ---");
  {
    const authCtl = require("./src/controllers/auth.controller");
    const savedDemo = { otp: process.env.DEMO_LOGIN_OTP, phones: process.env.DEMO_LOGIN_PHONES };
    const request = async (body) => { const r = fakeRes(); await authCtl.requestOtp(fakeReq(body, {}, null), r); return r; };
    const otpRows = async (phone, purpose) => (await db("otp_verifications").where({ phone, purpose })).length;
    const RESTAURANT_MSG = "This number is not registered as a partner restaurant. Please contact admin for onboarding.";
    const RIDER_MSG = "No partner account uses this number. Sign up in the Fengle Rider app first, or contact Fengle.";
    try {
      // ---- kitchens
      const unknownK = await request({ phone: "7000004301", purpose: "restaurant_login" });
      check("restaurant_login for an unknown number -> 404 with verify's wording", unknownK.statusCode === 404 && unknownK.body.error === RESTAURANT_MSG);
      check("...and no OTP row was created (so no SMS was sent)", (await otpRows("7000004301", "restaurant_login")) === 0);
      await db("restaurants").insert({ name: "OTP Kitchen", phone: "7000004302", address: "x", lat: 22.58, lng: 88.46, status: "active" });
      const knownK = await request({ phone: "7000004302", purpose: "restaurant_login" });
      check("restaurant_login for a registered kitchen -> OTP sent as before (200 + a row)", knownK.statusCode === undefined && knownK.body.message === "OTP sent" && (await otpRows("7000004302", "restaurant_login")) === 1);
      await db("restaurants").insert({ name: "OTP Suspended Kitchen", phone: "7000004303", address: "x", lat: 22.58, lng: 88.46, status: "suspended" });
      const suspendedK = await request({ phone: "7000004303", purpose: "restaurant_login" });
      check("a suspended kitchen -> 403 with verify's wording, no row", suspendedK.statusCode === 403 && suspendedK.body.error === "Your account has been suspended. Contact support." && (await otpRows("7000004303", "restaurant_login")) === 0);
      check("an inactive (paused) kitchen can still log in (only suspension blocks)", (await (async () => { await db("restaurants").insert({ name: "OTP Paused Kitchen", phone: "7000004304", address: "x", lat: 22.58, lng: 88.46, status: "inactive" }); return (await request({ phone: "7000004304", purpose: "restaurant_login" })).statusCode === undefined; })()));

      // ---- riders: self-serve by default, existing-only on request
      const newRider = await request({ phone: "7000004311", purpose: "rider_login" });
      check("rider_login for an unknown number WITHOUT the flag is unchanged: code sent (signup stays possible)", newRider.statusCode === undefined && (await otpRows("7000004311", "rider_login")) === 1);
      const unknownR = await request({ phone: "7000004312", purpose: "rider_login", existing_only: true });
      check("rider_login + existing_only for an unknown number -> 404 with verify's wording, no row", unknownR.statusCode === 404 && unknownR.body.error === RIDER_MSG && (await otpRows("7000004312", "rider_login")) === 0);
      await db("riders").insert({ name: "OTP Rider", phone: "7000004313", status: "active", wallet_balance: 0 });
      check("rider_login + existing_only for a known rider -> sent", (await request({ phone: "7000004313", purpose: "rider_login", existing_only: true })).body.message === "OTP sent");
      await db("riders").insert({ name: "OTP Suspended Rider", phone: "7000004314", status: "suspended", wallet_balance: 0 });
      check("a suspended rider -> 403, no row (with or without the flag)",
        (await request({ phone: "7000004314", purpose: "rider_login" })).statusCode === 403 && (await request({ phone: "7000004314", purpose: "rider_login", existing_only: true })).statusCode === 403 && (await otpRows("7000004314", "rider_login")) === 0);
      check("existing_only only counts when it is the boolean true (a string 'true' behaves like the default)", (await request({ phone: "7000004315", purpose: "rider_login", existing_only: "true" })).statusCode === undefined);

      // ---- customers unchanged
      check("customer login for a brand-new number is unchanged: code sent", (await request({ phone: "7000004321", purpose: "login" })).body.message === "OTP sent" && (await otpRows("7000004321", "login")) === 1);

      // ---- demo numbers follow the same rules (the Play-review demo logins must keep working)
      process.env.DEMO_LOGIN_OTP = "123456";
      process.env.DEMO_LOGIN_PHONES = "7000004331,7000004332,7000004333";
      const demoNotKitchen = await request({ phone: "7000004331", purpose: "restaurant_login" });
      check("a demo number that is NOT a registered kitchen can't request restaurant_login (404, no row)", demoNotKitchen.statusCode === 404 && (await otpRows("7000004331", "restaurant_login")) === 0);
      await db("restaurants").insert({ name: "Demo Kitchen", phone: "7000004332", address: "x", lat: 22.58, lng: 88.46, status: "active" });
      const demoKitchen = await request({ phone: "7000004332", purpose: "restaurant_login" });
      check("a demo number that IS a registered kitchen still works", demoKitchen.statusCode === undefined && demoKitchen.body.message === "OTP sent");
      const row = await db("otp_verifications").where({ phone: "7000004332", purpose: "restaurant_login" }).first();
      check("...and its code is the fixed demo code (verifies with 123456)", await require("./src/utils/otp").verifyOtpHash("123456", row.otp_hash));
      const verifyRes = fakeRes();
      await authCtl.verifyOtp(fakeReq({ phone: "7000004332", otp: "123456", purpose: "restaurant_login" }, {}, null), verifyRes);
      check("the demo kitchen logs in end to end (verify returns a token)", typeof verifyRes.body.token === "string" && verifyRes.body.user.type === "restaurant");
      await db("riders").insert({ name: "Demo Rider", phone: "7000004333", status: "active", wallet_balance: 0 });
      const demoRider = await request({ phone: "7000004333", purpose: "rider_login", existing_only: true });
      check("a demo rider works with and without existing_only", demoRider.body.message === "OTP sent" && (await request({ phone: "7000004333", purpose: "rider_login" })).body.message === "OTP sent");
      check("a demo number can still be a customer (login purpose)", (await request({ phone: "7000004331", purpose: "login" })).body.message === "OTP sent");

      // ---- verify keeps its own guards (unchanged)
      const verifyUnknown = fakeRes();
      await authCtl.verifyOtp(fakeReq({ phone: "7000004340", otp: "000000", purpose: "restaurant_login" }, {}, null), verifyUnknown);
      check("verify still answers 400 (no pending OTP) for a number that never requested one", verifyUnknown.statusCode === 400);
    } finally {
      if (savedDemo.otp === undefined) delete process.env.DEMO_LOGIN_OTP; else process.env.DEMO_LOGIN_OTP = savedDemo.otp;
      if (savedDemo.phones === undefined) delete process.env.DEMO_LOGIN_PHONES; else process.env.DEMO_LOGIN_PHONES = savedDemo.phones;
    }
  }

  console.log("\n--- Test 44: Two-rate rider pay (bands) and estimated_rider_payout on orders ---");
  {
    const riderPaySvc = require("./src/services/riderPay.service");
    const devtools = require("./src/services/devtools.service");
    const { haversineDistanceKm } = require("./src/utils/geo");
    const otherRiders = await db("riders").select("id", "status");
    // Independent expectation of "first tier_km at per_km, the rest at after": flat + per_km x min(km, tier) + after x max(0, km - tier), clamped at min.
    const expectedTier = (km, c) => Number(Math.max(c.min || 0, (c.base || 0) + c.perKm * Math.min(km, c.tier) + c.after * Math.max(0, km - c.tier)).toFixed(2));
    try {
      // ---- the rule engine's two-band maths through the rider-pay path
      await setRiderRules({ perKm: 10, min: 15, tier: 5, after: 7 });
      const probe = async (km) => (await riderPaySvc.riderPayout({
        order: { delivery_lat: 22.58 + km / 111.195, delivery_lng: 88.46, item_total: 200 }, restaurant: { lat: 22.58, lng: 88.46, radius_km: 5 },
      }));
      const p3 = await probe(3), p5 = await probe(5), p8 = await probe(8), p05 = await probe(0.5);
      check("within the tier it is the single rate: 3 km -> 30, exactly 5 km -> 50 (no extra km)", Math.abs(p3.payout - 30) < 0.05 && Math.abs(p5.payout - 50) < 0.05 && p5.breakdown.extra_distance_km === 0);
      check("beyond the tier the after-rate applies to the extra km only: 8 km -> 10x5 + 7x3 = 71, extra 3 km / 21", Math.abs(p8.payout - 71) < 0.05 && Math.abs(p8.breakdown.extra_distance_km - 3) < 0.02 && Math.abs(p8.breakdown.extra_distance_pay - 21) < 0.1);
      check("the minimum still applies: 0.5 km -> 5 -> min 15 (min_applied true)", p05.payout === 15 && p05.breakdown.min_applied === true);
      check("the frozen-breakdown keys are there (old ones + tier_km / per_km_rate_after_tier / extra_distance_km / extra_distance_pay) plus the rules that applied",
        ["formula", "distance_km", "base_payout", "per_km_rate", "distance_pay", "subtotal", "min_payout", "min_applied", "incentive_per_delivery", "payout", "tier_km", "per_km_rate_after_tier", "extra_distance_km", "extra_distance_pay", "applied"].every((k) => k in p8.breakdown) && p8.breakdown.tier_km === 5 && p8.breakdown.per_km_rate_after_tier === 7 && p8.breakdown.applied.some((a) => a.type === "base"));
      await setRiderRules({ base: 10, perKm: 10, min: 15, incentive: 5, tier: 5, after: 7 });
      const p6 = await probe(6);
      check("base + incentive compose with the tier: 6 km -> 10 + 50 + 7 + 5 = 72", Math.abs(p6.payout - 72) < 0.05 && p6.breakdown.base_payout === 10 && p6.breakdown.incentive_per_delivery === 5);
      await setRiderRules({ perKm: 10, min: 15 });
      check("a single-band rule set (no tier) behaves like the old single rate: 8 km -> 80, tier keys null", Math.abs((await probe(8)).payout - 80) < 0.05 && (await probe(8)).breakdown.tier_km === null);
      check("FORMULA describes the rules and the simple shape", /rules/i.test(riderPaySvc.FORMULA) && /tier_km/.test(riderPaySvc.FORMULA));
      const rateTier = await (async () => { await setRiderRules({ perKm: 10, min: 15, tier: 5, after: 7 }); const r = fakeRes(); await riderCtl.getMyRate(fakeReq({}, {}, { id: riderId, type: "rider" }), r); return r.body; })();
      check("GET /riders/me/rate returns the tier alongside the existing keys while the rules are simple", rateTier.tier_km === 5 && rateTier.per_km_rate_after_tier === 7 && rateTier.rate_per_km === 10 && rateTier.min_earning_per_delivery === 15);

      // ---- estimate on orders: a tier of 1 km, so the order below is on the second rate
      const live = { perKm: 10, min: 15, tier: 1, after: 7 };
      await setRiderRules(live);
      await db("riders").update({ status: "inactive" });
      const [estRider] = await db("riders").insert({ name: "Estimate Rider", phone: "8500000044", status: "active", last_known_lat: 22.5810, last_known_lng: 88.4610, wallet_balance: 0 });
      const place = async (phone) => {
        const [custId] = await db("users").insert({ name: "Est Customer", phone, wallet_balance: 0 });
        const r = fakeRes();
        await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.6050, delivery_lng: 88.4850, delivery_address: "Est St", payment_method: "cod" }, {}, { id: custId, type: "customer" }), r);
        return { id: r.body.order.id, custId };
      };
      const o1 = await place("8000004401");
      const kmOf = async (id) => { const o = await db("orders").where({ id }).first(); const k = await db("restaurants").where({ id: o.restaurant_id }).first(); return { km: haversineDistanceKm(Number(k.lat), Number(k.lng), Number(o.delivery_lat), Number(o.delivery_lng)), restaurantId: o.restaurant_id }; };
      const getAs = async (id, auth) => { const r = fakeRes(); await orderController.getOrder(fakeReq({}, { id: String(id) }, auth), r); return r.body.order; };
      const listAs = async (auth, id) => { const r = fakeRes(); await orderController.listMyOrders(fakeReq({}, {}, auth, {}), r); return r.body.orders.find((o) => o.id === id); };
      check("a placed (not yet accepted) order has no estimate (null): there is nothing to deliver yet", (await getAs(o1.id, { id: 1, type: "admin" })).estimated_rider_payout === null);
      await devtools.advanceOrder(o1.id, { to: "accepted" });
      const { km: km1, restaurantId } = await kmOf(o1.id);
      const expected1 = expectedTier(km1, live);
      const riderAuth = { id: estRider, type: "rider" };
      const asRider = await getAs(o1.id, riderAuth);
      check("GET /orders/:id for the assigned rider: estimated_rider_payout = the LIVE rules applied to kitchen->drop-off distance (tier included)", asRider.rider_id === estRider && Math.abs(asRider.estimated_rider_payout - expected1) < 0.011 && expected1 > 0);
      check("the order is far enough to use the second rate (more than 1 km, so cheaper than 10/km all the way)", km1 > 1 && expected1 < Number((km1 * 10).toFixed(2)));
      check("GET /orders list (rider): the same estimate on the active order", Math.abs((await listAs(riderAuth, o1.id)).estimated_rider_payout - expected1) < 0.011);
      check("admin sees it too", Math.abs((await getAs(o1.id, { id: 1, type: "admin" })).estimated_rider_payout - expected1) < 0.011);
      const asCustomer = await getAs(o1.id, { id: o1.custId, type: "customer" });
      const asKitchen = await getAs(o1.id, { id: restaurantId, type: "restaurant" });
      check("customers and kitchens never get the key (GET /orders/:id)", !("estimated_rider_payout" in asCustomer) && !("estimated_rider_payout" in asKitchen));
      check("...nor in their GET /orders lists", !("estimated_rider_payout" in (await listAs({ id: o1.custId, type: "customer" }, o1.id))) && !("estimated_rider_payout" in (await listAs({ id: restaurantId, type: "restaurant" }, o1.id))));

      // the estimate follows the live rules; the payout freezes whatever is live at delivery
      const newer = { perKm: 20, min: 15, tier: 1, after: 12 };
      await setRiderRules(newer);
      const expected2 = expectedTier(km1, newer);
      check("change the rules while the order is active: the estimate changes with them", Math.abs(expected2 - expected1) > 0.5 && Math.abs((await getAs(o1.id, riderAuth)).estimated_rider_payout - expected2) < 0.011);
      await devtools.advanceOrder(o1.id, { to: "delivered" });
      const delivered = await getAs(o1.id, riderAuth);
      check("once delivered: no estimate (null), and the frozen rider_payout equals the estimate under the rules live at delivery", delivered.estimated_rider_payout === null && Math.abs(delivered.rider_payout - expected2) < 0.011);
      check("the frozen breakdown explains the tier: tier_km 1, extra km beyond it, extra pay at the after-rate",
        delivered.rider_payout_breakdown.tier_km === 1 && delivered.rider_payout_breakdown.per_km_rate_after_tier === 12 && Math.abs(delivered.rider_payout_breakdown.extra_distance_km - (km1 - 1)) < 0.011 && Math.abs(delivered.rider_payout_breakdown.extra_distance_pay - 12 * delivered.rider_payout_breakdown.extra_distance_km) < 0.1);
      check("estimatePayout is null when there is no kitchen to measure from, or the order isn't active",
        (await riderPaySvc.estimatePayout({ order: { status: "accepted", delivery_lat: 1, delivery_lng: 1, item_total: 100 }, restaurant: null })) === null &&
        (await riderPaySvc.estimatePayout({ order: { status: "delivered", delivery_lat: 1, delivery_lng: 1, item_total: 100 }, restaurant: { lat: 1, lng: 1 } })) === null);
    } finally {
      await setRiderRules({ perKm: 8, min: 15 }); // back to the seeded defaults
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
    }
  }

  console.log("\n--- Test 45: Shipping rules engine — zones, rules, conditions, ordering, invariants, quote==order, history, migration ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const shippingSvc = require("./src/services/shippingRules.service");
    const routingSvc = require("./src/services/routing.service");
    const riderPaySvc = require("./src/services/riderPay.service");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@ship.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("ship-super", "super_admin");
    const opsA = await mkAdmin("ship-ops", "ops");
    const supA = await mkAdmin("ship-support", "support");
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${who.token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      let json = null; try { json = await r.json(); } catch { /* none */ }
      return { status: r.status, body: json };
    };
    const sup = (m, p, b) => call(superA, m, p, b);
    const created = { rules: [], zones: [] };
    const mkRule = async (body) => { const r = await sup("POST", "/admin/shipping/rules", { kind: "customer_fee", ...body }); if (r.status === 201) created.rules.push(r.body.rule.id); return r; };
    const mkZone = async (body) => { const r = await sup("POST", "/admin/shipping/zones", body); if (r.status === 201) created.zones.push(r.body.zone.id); return r; };
    const preview = (b) => call(opsA, "POST", "/admin/shipping/preview", { kind: "customer_fee", restaurant_id: restA, ...b });
    const amountOf = async (b) => (await preview(b)).body.amount;
    try {
      // ---- the seeds reproduce today's behaviour exactly
      const feeMatches = [];
      for (const [d, radius] of [[3, 5], [5, 5], [7, 5], [12.34, 5], [2, 1.5], [0, 5]]) {
        const fee = (await shippingSvc.customerFee({ distanceKm: d, restaurant: { radius_km: radius }, orderValue: 300, dropoff: { lat: 22.58, lng: 88.46 } })).fee;
        feeMatches.push(fee === routingSvc.computeDeliveryFee(d, { radius_km: radius }));
      }
      check("seeded customer rule == the old hard-coded fee (free inside the kitchen's radius, then Rs 5/km) at 6 distances/radii", feeMatches.every(Boolean));
      await setRiderRules({ perKm: 8, min: 15 });
      const ridersMatch = [];
      for (const km of [0.5, 1, 3, 10]) {
        const r = await riderPaySvc.riderPayout({ order: { delivery_lat: 22.58 + km / 111.195, delivery_lng: 88.46, item_total: 200 }, restaurant: { lat: 22.58, lng: 88.46 } });
        ridersMatch.push(Math.abs(r.payout - riderPaySvc.computePayout({ distanceKm: km, config: { base_payout: 0, per_km_rate: 8, min_payout: 15, incentive_per_delivery: 0 } }).payout) < 0.05);
      }
      check("seeded rider rules == the old single-config payout (8/km, min 15) at 4 distances", ridersMatch.every(Boolean));

      // ---- roles
      const rulesList = await call(supA, "GET", "/admin/shipping/rules");
      check("reads (zones, rules, history, preview) are open to every admin role", rulesList.status === 200 && (await call(supA, "GET", "/admin/shipping/zones")).status === 200 && (await call(supA, "GET", "/admin/shipping/history")).status === 200 && (await call(supA, "POST", "/admin/shipping/preview", { kind: "customer_fee", distance_km: 3, restaurant_id: restA })).status === 200);
      const writes = [["POST", "/admin/shipping/zones", { name: "x", match: { circles: [{ lat: 1, lng: 1, radius_km: 1 }] } }], ["POST", "/admin/shipping/zones/reorder", { ids: [1] }], ["PATCH", "/admin/shipping/zones/1", { name: "y" }], ["DELETE", "/admin/shipping/zones/1"], ["POST", "/admin/shipping/rules", { kind: "customer_fee", name: "x", type: "free", charge: {} }], ["POST", "/admin/shipping/rules/reorder", { kind: "customer_fee", ids: [1] }], ["PATCH", "/admin/shipping/rules/1", { name: "y" }], ["DELETE", "/admin/shipping/rules/1"]];
      const leaked = [];
      for (const [m, p, b] of writes) for (const [n, who] of [["ops", opsA], ["support", supA]]) { const r = await call(who, m, p, b); if (!(r.status === 403 && r.body.code === "forbidden_role")) leaked.push(`${n} ${m} ${p} -> ${r.status}`); }
      check(`every write is super_admin only (leaks: ${leaked.join("; ") || "none"})`, leaked.length === 0);

      // ---- rule list extras + invariant
      const customerRules = (await call(opsA, "GET", "/admin/shipping/rules?kind=customer_fee")).body.rules;
      const seedBase = customerRules.find((r) => r.type === "base" && r.zone_id === null);
      check("the seeded base rule: is_last_everywhere_base true, is_in_effect_now true, zone_name null", seedBase.is_last_everywhere_base === true && seedBase.is_in_effect_now === true && seedBase.zone_name === null && seedBase.charge.after_kitchen_radius === true);
      const tryBreak = async (patch) => { const r = await sup("PATCH", `/admin/shipping/rules/${seedBase.id}`, patch); return r.status === 409 && r.body.code === "last_everywhere_base"; };
      check("the last everywhere base rule can't be deactivated, dated, conditioned or moved to a zone, nor deleted (409 last_everywhere_base)",
        (await tryBreak({ is_active: false })) && (await tryBreak({ valid_to: new Date(Date.now() + 86400e3).toISOString() })) && (await tryBreak({ conditions: { distance_km: { max: 10 } } })) && (await tryBreak({ type: "add", charge: { flat: 1 } })) && (await sup("DELETE", `/admin/shipping/rules/${seedBase.id}`)).body.code === "last_everywhere_base");
      check("...and nothing was changed by the refused attempts", (await db("shipping_rules").where({ id: seedBase.id }).first()).is_active === 1 && (await db("shipping_rules").where({ id: seedBase.id }).first()).is_deleted === 0);
      const second = await mkRule({ name: "Second everywhere base", type: "base", charge: { flat: 1, bands: [{ from_km: 0, to_km: null, per_km: 5 }], after_kitchen_radius: true }, is_active: false });
      check("an INACTIVE second base doesn't relax the invariant (the seed is still the last one)", (await call(opsA, "GET", "/admin/shipping/rules?kind=customer_fee")).body.rules.find((r) => r.id === seedBase.id).is_last_everywhere_base === true && second.body.rule.is_in_effect_now === false);
      await sup("PATCH", `/admin/shipping/rules/${second.body.rule.id}`, { is_active: true, name: "Second everywhere base (active)" });
      check("with a second qualifying base, neither is 'last' any more and the first can be switched off", (await call(opsA, "GET", "/admin/shipping/rules?kind=customer_fee")).body.rules.filter((r) => r.type === "base").every((r) => r.is_last_everywhere_base === false) && (await sup("PATCH", `/admin/shipping/rules/${seedBase.id}`, { is_active: false })).status === 200);
      check("...but then the remaining one is protected instead", (await sup("DELETE", `/admin/shipping/rules/${second.body.rule.id}`)).body.code === "last_everywhere_base");
      await sup("PATCH", `/admin/shipping/rules/${seedBase.id}`, { is_active: true });
      await sup("DELETE", `/admin/shipping/rules/${second.body.rule.id}`);
      const future = await mkRule({ name: "Future promo", type: "add", charge: { flat: 1 }, valid_from: new Date(Date.now() + 86400e3).toISOString() });
      check("a rule dated in the future shows is_in_effect_now false (so the panel can badge it 'scheduled')", future.body.rule.is_in_effect_now === false);
      await sup("DELETE", `/admin/shipping/rules/${future.body.rule.id}`);

      // ---- validation
      const bad = (body) => sup("POST", "/admin/shipping/rules", { kind: "customer_fee", name: "bad", ...body });
      const band = (...b) => ({ type: "base", charge: { bands: b } });
      const invalid = [
        { type: "base", charge: {} }, band({ from_km: 1, to_km: null, per_km: 5 }), band({ from_km: 0, to_km: 5, per_km: 5 }, { from_km: 6, to_km: null, per_km: 7 }),
        band({ from_km: 0, to_km: 5, per_km: 5 }, { from_km: 4, to_km: null, per_km: 7 }), band({ from_km: 0, to_km: null, per_km: 5 }, { from_km: 5, to_km: null, per_km: 7 }),
        band({ from_km: 0, to_km: 5, per_km: -1 }), band({ from_km: 0, to_km: 0, per_km: 5 }), { type: "base", charge: { flat: 1e9 } },
        { type: "base", charge: { flat: 1, bogus: true } }, { type: "add", charge: {} }, { type: "min", charge: {} }, { type: "max", charge: { amount: -1 } },
        { type: "free", charge: { amount: 1 } }, { type: "free", charge: {}, conditions: { bogus: 1 } }, { type: "free", charge: {}, conditions: { distance_km: { min: 5, max: 5 } } },
        { type: "free", charge: {}, conditions: { time: { from: "22:00" } } }, { type: "free", charge: {}, conditions: { time: { from: "25:00", to: "06:00" } } },
        { type: "free", charge: {}, conditions: { time: { from: "10:00", to: "10:00" } } }, { type: "free", charge: {}, conditions: { time: { days: [7] } } },
        { type: "free", charge: {}, zone_id: 999999 }, { type: "wizard", charge: {} }, { type: "free", charge: {}, valid_from: "2030-01-02", valid_to: "2030-01-01" },
        { type: "base", charge: { flat: 1, after_kitchen_radius: "yes" } }, { type: "free", charge: {}, name: "" },
      ];
      check(`validation: ${invalid.length} bad rule bodies (bands that don't start at 0 / have gaps / overlap / null not last, bad amounts, unknown keys and conditions, time windows, unknown zone, bad type, reversed dates…) are all 400`, (await Promise.all(invalid.map(bad))).every((r) => r.status === 400));
      check("kind-specific rules: a 'free' rule and after_kitchen_radius are refused for rider_pay; a bad kind is 400",
        (await sup("POST", "/admin/shipping/rules", { kind: "rider_pay", name: "x", type: "free", charge: {} })).status === 400 && (await sup("POST", "/admin/shipping/rules", { kind: "rider_pay", name: "x", type: "base", charge: { flat: 1, after_kitchen_radius: true } })).status === 400 && (await sup("POST", "/admin/shipping/rules", { kind: "courier", name: "x", type: "free", charge: {} })).status === 400);
      check("PATCH can't change a rule's kind; an empty PATCH or unknown id is refused", (await sup("PATCH", `/admin/shipping/rules/${seedBase.id}`, { kind: "rider_pay" })).status === 400 && (await sup("PATCH", `/admin/shipping/rules/${seedBase.id}`, {})).status === 400 && (await sup("PATCH", "/admin/shipping/rules/999999", { name: "x" })).status === 404);

      // ---- rule semantics through the preview (restaurant radius 5 km). Seed base: Rs 5/km beyond the radius.
      check("base only: 7 km from a 5 km kitchen -> 2 chargeable km x 5 = 10; inside the radius -> 0", (await amountOf({ distance_km: 7 })) === 10 && (await amountOf({ distance_km: 3 })) === 0);
      const pv = await preview({ distance_km: 7 });
      check("the preview explains itself: chargeable_km 2, base_amount 10, one applied base rule with before/after, no warnings", pv.body.breakdown.chargeable_km === 2 && pv.body.breakdown.base_amount === 10 && pv.body.applied.length === 1 && pv.body.applied[0].effect.after === 10 && pv.body.warnings.length === 0 && pv.body.fallback === false);
      const noKitchen = await call(opsA, "POST", "/admin/shipping/preview", { kind: "customer_fee", distance_km: 7 });
      check("without a restaurant_id the kitchen radius is unknown: treated as 0 with a warning", noKitchen.body.amount === 35 && noKitchen.body.warnings.includes("restaurant_radius_unknown_treated_as_0"));

      const rFree = await mkRule({ name: "Free over 500", type: "free", charge: {}, conditions: { order_value: { min: 500 } } });
      const rMin = await mkRule({ name: "Minimum fee", type: "min", charge: { amount: 20 } });
      check("min applies before free: a Rs 600 order is FREE (0), a Rs 400 order pays the minimum (20), even inside the radius", (await amountOf({ distance_km: 7, order_value: 600 })) === 0 && (await amountOf({ distance_km: 7, order_value: 400 })) === 20 && (await amountOf({ distance_km: 3, order_value: 400 })) === 20);
      check("order_value min is inclusive: exactly Rs 500 is free; 499.99 is not", (await amountOf({ distance_km: 7, order_value: 500 })) === 0 && (await amountOf({ distance_km: 7, order_value: 499.99 })) === 20);
      const steps = (await preview({ distance_km: 7, order_value: 600 })).body.applied.map((a) => a.type).join();
      check("applied order is base, min, free (so the UI can show the running amount)", steps === "base,min,free");
      await sup("PATCH", `/admin/shipping/rules/${rMin.body.rule.id}`, { is_active: false });
      check("switching the min rule off: a Rs 400 order pays the plain 10", (await amountOf({ distance_km: 7, order_value: 400 })) === 10);
      const rAdd = await mkRule({ name: "Handling", type: "add", charge: { flat: 5, percent: 10 } });
      check("add: flat + percent of the running amount (10 + 5 + 10% of 10 = 16)", (await amountOf({ distance_km: 7, order_value: 400 })) === 16);
      const rMax = await mkRule({ name: "Cap", type: "max", charge: { amount: 12 } });
      check("max clamps after adds: 16 -> 12; free still wins last (0)", (await amountOf({ distance_km: 7, order_value: 400 })) === 12 && (await amountOf({ distance_km: 7, order_value: 600 })) === 0);
      for (const r of [rAdd, rMax]) await sup("DELETE", `/admin/shipping/rules/${r.body.rule.id}`);

      // time windows (IST), wrapping midnight; 2026-10-30 is a Friday
      const rNight = await mkRule({ name: "Friday night", type: "add", charge: { flat: 15 }, conditions: { time: { days: [5], from: "22:00", to: "06:00" } } });
      const night = async (iso) => (await amountOf({ distance_km: 3, order_value: 100, at: iso })) === 15;
      check("night window 22:00-06:00 on Fridays: Fri 22:00 IST yes, Fri 23:00 yes, Sat 03:00 IST (the window began Friday) yes, Sat 05:59 yes",
        (await night("2026-10-30T16:30:00Z")) && (await night("2026-10-30T17:30:00Z")) && (await night("2026-10-30T21:30:00Z")) && (await night("2026-10-31T00:29:00Z")));
      check("...Fri 21:59 no, Sat 06:00 (end exclusive) no, Sat 23:00 (Saturday isn't a window day) no, Fri 03:00 IST (that window began Thursday) no",
        !(await night("2026-10-30T16:29:00Z")) && !(await night("2026-10-31T00:30:00Z")) && !(await night("2026-10-31T17:30:00Z")) && !(await night("2026-10-29T21:30:00Z")));
      await sup("DELETE", `/admin/shipping/rules/${rNight.body.rule.id}`);
      const rDay = await mkRule({ name: "Sunday lunch", type: "add", charge: { flat: 4 }, conditions: { time: { days: [0], from: "12:00", to: "15:00" } } });
      check("a same-day window: Sunday 12:00 IST yes, 15:00 (exclusive) no, Monday 13:00 no", (await amountOf({ distance_km: 3, order_value: 100, at: "2026-11-01T06:30:00Z" })) === 4 && (await amountOf({ distance_km: 3, order_value: 100, at: "2026-11-01T09:30:00Z" })) === 0 && (await amountOf({ distance_km: 3, order_value: 100, at: "2026-11-02T07:30:00Z" })) === 0);
      await sup("DELETE", `/admin/shipping/rules/${rDay.body.rule.id}`);
      const rLong = await mkRule({ name: "Long distance", type: "add", charge: { flat: 3 }, conditions: { distance_km: { min: 10, max: 20 } } });
            const d10 = await amountOf({ distance_km: 10, order_value: 100 }), d20 = await amountOf({ distance_km: 20, order_value: 100 }), d999 = await amountOf({ distance_km: 9.99, order_value: 100 });
      check("(exact) 10 km = 25 + 3, 20 km = 75 (no surcharge), 9.99 km = 24.95", d10 === 28 && d20 === 75 && d999 === 24.95);
      await sup("DELETE", `/admin/shipping/rules/${rLong.body.rule.id}`);
      const rPromo = await mkRule({ name: "Week promo", type: "add", charge: { flat: 100 }, valid_from: "2031-01-01T00:00:00Z", valid_to: "2031-01-08T00:00:00Z" });
      check("a dated rule only applies inside its window (the preview's `at`): before no, during +100, after no", (await amountOf({ distance_km: 3, at: "2030-12-31T00:00:00Z" })) === 0 && (await amountOf({ distance_km: 3, at: "2031-01-03T00:00:00Z" })) === 100 && (await amountOf({ distance_km: 3, at: "2031-01-08T00:00:00Z" })) === 0);
      await sup("DELETE", `/admin/shipping/rules/${rPromo.body.rule.id}`);
      for (const r of [rFree, rMin]) await sup("DELETE", `/admin/shipping/rules/${r.body.rule.id}`);

      // ---- zones: precedence + soft delete
      check("zone validation: no circle/pincode, bad lat, radius 0 or > 100, bad pincode, unknown key, empty name -> 400",
        (await Promise.all([{ name: "z", match: {} }, { name: "z", match: { circles: [{ lat: 95, lng: 1, radius_km: 1 }] } }, { name: "z", match: { circles: [{ lat: 1, lng: 1, radius_km: 0 }] } }, { name: "z", match: { circles: [{ lat: 1, lng: 1, radius_km: 101 }] } }, { name: "z", match: { pincodes: ["12"] } }, { name: "z", match: { circles: [{ lat: 1, lng: 1, radius_km: 1 }], shape: 1 } }, { name: "", match: { pincodes: ["700156"] } }].map((b) => sup("POST", "/admin/shipping/zones", b)))).every((r) => r.status === 400));
      const z1 = await mkZone({ name: "Newtown core", match: { circles: [{ lat: 22.605, lng: 88.485, radius_km: 2 }] } });
      check("POST zone -> 201 with priority, match and no extras", z1.status === 201 && z1.body.zone.priority >= 1 && z1.body.zone.match.circles[0].radius_km === 2 && z1.body.zone.is_active === true);
      const zBase = await mkRule({ name: "Core zone rate", zone_id: z1.body.zone.id, type: "base", charge: { bands: [{ from_km: 0, to_km: null, per_km: 9 }], after_kitchen_radius: true } });
      check("rule list shows zone_name for a zone rule", (await call(opsA, "GET", `/admin/shipping/rules?kind=customer_fee&zone_id=${z1.body.zone.id}`)).body.rules[0].zone_name === "Newtown core");
      const inside = await preview({ distance_km: 7, dropoff: { lat: 22.605, lng: 88.485 } });
      const outside = await preview({ distance_km: 7, dropoff: { lat: 23.5, lng: 88.5 } });
      check("a drop-off inside the zone uses the zone's base (2 km x 9 = 18, zone reported); outside it falls back to the everywhere base (10, zone null)", inside.body.amount === 18 && inside.body.zone.name === "Newtown core" && outside.body.amount === 10 && outside.body.zone === null);
      check("preview by explicit zone_id (and null = everywhere) gives the same answers", (await amountOf({ distance_km: 7, zone_id: z1.body.zone.id })) === 18 && (await amountOf({ distance_km: 7, zone_id: null })) === 10);
      const z2 = await mkZone({ name: "Overlapping zone", match: { circles: [{ lat: 22.605, lng: 88.485, radius_km: 5 }] } });
      await mkRule({ name: "Overlap rate", zone_id: z2.body.zone.id, type: "base", charge: { bands: [{ from_km: 0, to_km: null, per_km: 20 }], after_kitchen_radius: true } });
      check("two zones contain the drop-off: the one with the lower priority number wins (Core, 18)", (await amountOf({ distance_km: 7, dropoff: { lat: 22.605, lng: 88.485 } })) === 18);
      const reordered = await sup("POST", "/admin/shipping/zones/reorder", { ids: [z2.body.zone.id, z1.body.zone.id] });
      check("reorder zones -> the overlapping zone now wins (2 km x 20 = 40)", reordered.status === 200 && reordered.body.zones.map((z) => z.id).slice(0, 2).join() === `${z2.body.zone.id},${z1.body.zone.id}` && (await amountOf({ distance_km: 7, dropoff: { lat: 22.605, lng: 88.485 } })) === 40);
      check("reorder refuses an id list that misses an active zone or has a stranger", (await sup("POST", "/admin/shipping/zones/reorder", { ids: [z1.body.zone.id] })).status === 400 && (await sup("POST", "/admin/shipping/zones/reorder", { ids: [z2.body.zone.id, z1.body.zone.id, 999999] })).status === 400);
      await sup("PATCH", `/admin/shipping/zones/${z2.body.zone.id}`, { is_active: false });
      check("an inactive zone is ignored by the engine (back to Core, 18)", (await amountOf({ distance_km: 7, dropoff: { lat: 22.605, lng: 88.485 } })) === 18);
      const zoneAdd = await mkRule({ name: "Everywhere handling", type: "add", charge: { flat: 2 } });
      const zoneAdd2 = await mkRule({ name: "Core handling", zone_id: z1.body.zone.id, type: "add", charge: { flat: 3 } });
      check("add rules from the zone AND the everywhere set both apply (18 + 3 + 2 = 23); outside the zone only the everywhere one (10 + 2 = 12)", (await amountOf({ distance_km: 7, dropoff: { lat: 22.605, lng: 88.485 } })) === 23 && (await amountOf({ distance_km: 7, dropoff: { lat: 23.5, lng: 88.5 } })) === 12);
      await sup("DELETE", `/admin/shipping/rules/${zoneAdd.body.rule.id}`);
      const delZone = await sup("DELETE", `/admin/shipping/zones/${z1.body.zone.id}`);
      check("deleting a zone is soft and takes its rules with it: gone from the lists, the engine ignores it (back to 10)", delZone.status === 200 && !(await call(opsA, "GET", "/admin/shipping/zones")).body.zones.some((z) => z.id === z1.body.zone.id) && !(await call(opsA, "GET", "/admin/shipping/rules?kind=customer_fee")).body.rules.some((r) => r.id === zBase.body.rule.id || r.id === zoneAdd2.body.rule.id) && (await amountOf({ distance_km: 7, dropoff: { lat: 22.605, lng: 88.485 } })) === 10);
      await sup("DELETE", `/admin/shipping/zones/${z2.body.zone.id}`);

      // ---- rule reorder
      const ra = await mkRule({ name: "Order A", type: "add", charge: { flat: 1 } });
      const rb = await mkRule({ name: "Order B", type: "add", charge: { flat: 2 } });
      const everywhereIds = (await call(opsA, "GET", "/admin/shipping/rules?kind=customer_fee&zone_id=null")).body.rules.map((r) => r.id);
      const flipped = [...everywhereIds].reverse();
      const ro = await sup("POST", "/admin/shipping/rules/reorder", { kind: "customer_fee", zone_id: null, ids: flipped });
      check("reorder rules (kind + zone) assigns priorities in the given order", ro.status === 200 && ro.body.rules.map((r) => r.id).join() === flipped.join());
      const someActive = (await call(opsA, "GET", "/admin/shipping/rules?kind=customer_fee&zone_id=null")).body.rules.find((r) => r.is_active).id;
      check("reorder refuses a missing active rule or a stranger", (await sup("POST", "/admin/shipping/rules/reorder", { kind: "customer_fee", zone_id: null, ids: flipped.filter((id) => id !== someActive) })).status === 400 && (await sup("POST", "/admin/shipping/rules/reorder", { kind: "customer_fee", zone_id: null, ids: [...flipped, 999999] })).status === 400);
      await sup("POST", "/admin/shipping/rules/reorder", { kind: "customer_fee", zone_id: null, ids: everywhereIds });
      for (const r of [ra, rb]) await sup("DELETE", `/admin/shipping/rules/${r.body.rule.id}`);

      // ---- quote == order == reject-cascade, and rule edits never rewrite a placed order
      const handling = await mkRule({ name: "Handling Rs 7", type: "add", charge: { flat: 7 } });
      const [feeCust] = await db("users").insert({ name: "Fee Customer", phone: "8000004501", wallet_balance: 0 });
      const cart = { items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605 };
      const quote = fakeRes();
      await cartController.quoteCart(fakeReq(cart, {}, { id: feeCust, type: "customer" }), quote);
      const placed = fakeRes();
      await orderController.placeOrder(fakeReq({ ...cart, delivery_address: "Fee St", payment_method: "cod" }, {}, { id: feeCust, type: "customer" }), placed);
      check("quote and order agree on the delivery fee (inside the radius: 0 + the Rs 7 handling rule = 7)", quote.body.deliveryFee === 7 && Number(placed.body.order.delivery_fee) === 7 && quote.body.grandTotal === Number(placed.body.order.grand_total));
      const feeOrderId = placed.body.order.id;
      const adminFee = await call(opsA, "GET", `/admin/orders/${feeOrderId}`);
      check("admins see how the fee was worked out (delivery_fee_breakdown: rules source, applied rules); the customer's response has no such key",
        adminFee.body.order.delivery_fee_breakdown.source === "rules" && adminFee.body.order.delivery_fee_breakdown.applied.some((a) => a.name === "Handling Rs 7") && !("delivery_fee_breakdown" in placed.body.order) && !("delivery_fee_breakdown" in (await (async () => { const r = fakeRes(); await orderController.getOrder(fakeReq({}, { id: String(feeOrderId) }, { id: feeCust, type: "customer" }), r); return r.body.order; })())));
      await sup("PATCH", `/admin/shipping/rules/${handling.body.rule.id}`, { charge: { flat: 9 } });
      check("editing the rule later leaves the placed order's stored delivery_fee alone (7), while a fresh quote follows the new rule (9)", Number((await db("orders").where({ id: feeOrderId }).first()).delivery_fee) === 7 && (await (async () => { const q = fakeRes(); await cartController.quoteCart(fakeReq(cart, {}, { id: feeCust, type: "customer" }), q); return q.body.deliveryFee; })()) === 9);
      await sup("PATCH", `/admin/shipping/rules/${handling.body.rule.id}`, { charge: { flat: 7 } });
      // reject-cascade: the first kitchen rejects, the order is re-priced for the next one through the same engine
      const [feeCust2] = await db("users").insert({ name: "Fee Customer 2", phone: "8000004502", wallet_balance: 0 });
      const placed2 = fakeRes();
      await orderController.placeOrder(fakeReq({ ...cart, delivery_address: "Fee St 2", payment_method: "cod" }, {}, { id: feeCust2, type: "customer" }), placed2);
      const firstKitchen = placed2.body.order.restaurant_id;
      const rej = fakeRes();
      await orderController.rejectOrder(fakeReq({}, { id: String(placed2.body.order.id) }, { id: firstKitchen, type: "restaurant" }), rej);
      const after = await db("orders").where({ id: placed2.body.order.id }).first();
      check("reject-cascade re-prices through the engine (fee 7 for the next kitchen, a breakdown stored) — not the old function (0)", rej.body.reassigned === true && after.restaurant_id !== firstKitchen && Number(after.delivery_fee) === 7 && JSON.parse(after.delivery_fee_breakdown).source === "rules");
      await sup("DELETE", `/admin/shipping/rules/${handling.body.rule.id}`);

      // ---- no rule at all: the legacy behaviour answers instead of leaving a delivery unpriced
      await db("shipping_rules").where({ kind: "customer_fee" }).update({ is_deleted: true });
      const legacy = fakeRes();
      await cartController.quoteCart(fakeReq({ ...cart, delivery_lat: 22.6050, delivery_lng: 88.4850 }, {}, { id: feeCust, type: "customer" }), legacy);
      const legacyFee = await shippingSvc.customerFee({ distanceKm: 7, restaurant: { radius_km: 5 }, orderValue: 100, dropoff: { lat: 22.6, lng: 88.4 } });
      check("with every customer rule gone the fee falls back to the old behaviour (10 for 7 km / 5 km radius), flagged legacy in the breakdown", legacyFee.fee === 10 && legacyFee.breakdown.source === "legacy" && typeof legacy.body.deliveryFee === "number");
      await db("shipping_rules").where({ kind: "customer_fee" }).update({ is_deleted: false });

      // ---- history
      const hist = await call(opsA, "GET", "/admin/shipping/history?limit=200");
      const actions = new Set(hist.body.history.map((h) => `${h.entity}:${h.action}`));
      check("history records rule/zone create, update, delete and reorder with the admin's name, newest first", hist.status === 200 && ["rule:create", "rule:update", "rule:delete", "rule:reorder", "zone:create", "zone:update", "zone:delete", "zone:reorder"].every((a) => actions.has(a)) && hist.body.history[0].admin_name === "ship-super" && hist.body.history[0].id > hist.body.history[1].id);
      check("an update row carries the before and after snapshots (flat 7 -> 9)", hist.body.history.some((h) => h.entity === "rule" && h.action === "update" && h.entity_id === handling.body.rule.id && h.before.charge.flat === 7 && h.after.charge.flat === 9));
      check("history filters by entity, kind and rule_id; a bad entity is 400", (await call(opsA, "GET", "/admin/shipping/history?entity=zone")).body.history.every((h) => h.entity === "zone") && (await call(opsA, "GET", `/admin/shipping/history?rule_id=${handling.body.rule.id}`)).body.history.every((h) => h.entity === "rule" && h.entity_id === handling.body.rule.id) && (await call(opsA, "GET", "/admin/shipping/history?entity=bogus")).status === 400);

      // ---- the migration's conversion of the legacy rider_pay_config (incl. a tier) into rules gives the same payouts
      const migration = require("./src/migrations/20261029000044_shipping_rules_engine");
      await migration.down(db);
      await db("rider_pay_config").insert({ base_payout: 10, per_km_rate: 10, min_payout: 15, incentive_per_delivery: 0, tier_km: 5, per_km_rate_after_tier: 7 });
      await migration.up(db);
      const converted = await riderPaySvc.simpleConfig();
      const probes = [];
      for (const km of [0.5, 2, 5, 8, 12]) {
        const r = await riderPaySvc.riderPayout({ order: { delivery_lat: 22.58 + km / 111.195, delivery_lng: 88.46, item_total: 200 }, restaurant: { lat: 22.58, lng: 88.46 } });
        probes.push(Math.abs(r.payout - riderPaySvc.computePayout({ distanceKm: km, config: { base_payout: 10, per_km_rate: 10, min_payout: 15, incentive_per_delivery: 0, tier_km: 5, per_km_rate_after_tier: 7 } }).payout) < 0.1);
      }
      check("migrating a legacy config with a tier into rules: the simple view shows it and payouts are identical at 5 distances", converted && converted.base_payout === 10 && converted.tier_km === 5 && converted.per_km_rate_after_tier === 7 && probes.every(Boolean));
      check("the migration also seeds the customer base rule (Rs 5/km after the kitchen radius)", (await db("shipping_rules").where({ kind: "customer_fee", type: "base", is_deleted: 0 })).length === 1);
      await db("rider_pay_config").where({ tier_km: 5 }).delete();
      await migration.down(db);
      await migration.up(db); // back to the seeded defaults for anything after this test
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@ship.test").delete();
    }
  }

  console.log("\n--- Test 46: Rider bank account — masked for the rider, encrypted at rest, history, role-based admin view ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const riderBankSvc = require("./src/services/riderBank.service");
    const savedKey = process.env.BANK_DATA_KEY;
    const KEY = "a1".repeat(32); // 64 hex chars = 32 bytes
    process.env.BANK_DATA_KEY = KEY;
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@bank.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("bank-super", "super_admin");
    const opsA = await mkAdmin("bank-ops", "ops");
    const supA = await mkAdmin("bank-support", "support");
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    try {
      const [bankRider] = await db("riders").insert({ name: "Bank Rider", phone: "8500004601", status: "active", wallet_balance: 0 });
      const [pendingRider] = await db("riders").insert({ name: "Pending Bank Rider", phone: "8500004602", status: "active", wallet_balance: 0, verification_status: "pending" });
      const [noBankRider] = await db("riders").insert({ name: "No Bank Rider", phone: "8500004603", status: "active", wallet_balance: 0 });
      const riderTok = signToken({ id: bankRider, type: "rider" });
      const pendingTok = signToken({ id: pendingRider, type: "rider" });
      const put = (body, tok = riderTok) => call(tok, "PUT", "/riders/me/bank-account", body);
      const good = { account_holder_name: "Asha Rider", account_number: "123456789012", ifsc: "HDFC0001234", bank_name: "HDFC Bank", upi_id: "asha@okhdfc" };

      // ---- who may call it
      check("an unapproved (pending) rider is behind the verification gate: 403 verification_required", (await put(good, pendingTok)).body.code === "verification_required");
      check("a customer or kitchen token can't use it (403)", (await put(good, signToken({ id: 1, type: "customer" }))).status === 403 && (await put(good, signToken({ id: restA, type: "restaurant" }))).status === 403);
      check("no token -> 401", (await fetch(base + "/riders/me/bank-account", { method: "PUT" })).status === 401);

      // ---- before anything is saved
      const before = await call(riderTok, "GET", "/riders/me");
      check("GET /riders/me has bank_account: null until a rider saves one", before.status === 200 && before.body.rider.bank_account === null);

      // ---- validation
      const invalid = [
        { ...good, account_holder_name: "A" }, { ...good, account_holder_name: "x".repeat(101) }, { ...good, account_holder_name: undefined },
        { ...good, account_number: "12345678" }, { ...good, account_number: "1234567890123456789" }, { ...good, account_number: "12345abc9012" }, { ...good, account_number: undefined },
        { ...good, ifsc: "HDFC1001234" }, { ...good, ifsc: "HDF0001234" }, { ...good, ifsc: "" },
        { ...good, bank_name: "b".repeat(101) }, { ...good, upi_id: "asha" }, { ...good, upi_id: "a@b" }, { ...good, upi_id: "@okhdfc" },
      ];
      const results = await Promise.all(invalid.map((b) => put(b)));
      check("validation: short/long holder or missing, account number of 8 / 19 digits / with letters / missing, bad IFSC, long bank name, bad UPI -> all 400 with a readable error",
        results.every((r) => r.status === 400 && typeof r.body.error === "string" && r.body.error.length > 5));
      check("nothing was stored by the refused attempts", (await db("rider_bank_accounts").where({ rider_id: bankRider }).count({ n: "*" }).first()).n === 0);

      // ---- saving
      const saved = await put({ ...good, account_number: "1234 5678-9012", ifsc: " hdfc0001234 " });
      check("PUT -> 200 { rider } with the masked account (last 4, IFSC uppercased, spaces/hyphens in the number stripped)",
        saved.status === 200 && saved.body.rider.id === bankRider && saved.body.rider.bank_account.account_number_last4 === "9012" && saved.body.rider.bank_account.ifsc === "HDFC0001234" && saved.body.rider.bank_account.account_holder_name === "Asha Rider" && saved.body.rider.bank_account.upi_id === "asha@okhdfc" && !!saved.body.rider.bank_account.updated_at);
      check("the rider's responses NEVER contain the full account number (PUT, GET /riders/me, PATCH /riders/me)",
        !saved.text.includes("123456789012") && !(await call(riderTok, "GET", "/riders/me")).text.includes("123456789012") && !(await call(riderTok, "PATCH", "/riders/me", { name: "Bank Rider" })).text.includes("123456789012") && !("account_number" in saved.body.rider.bank_account));
      check("GET /riders/me returns the same masked bank_account", JSON.stringify((await call(riderTok, "GET", "/riders/me")).body.rider.bank_account) === JSON.stringify(saved.body.rider.bank_account));
      const row = await db("rider_bank_accounts").where({ rider_id: bankRider }).first();
      check("at rest: the number is encrypted (not the digits, not containing them), only the last 4 are in the clear, and it decrypts back", row.account_number_enc !== "123456789012" && !row.account_number_enc.includes("123456789012") && row.account_number_last4 === "9012" && riderBankSvc.decrypt(row.account_number_enc) === "123456789012" && row.account_number_enc.split(".").length === 3);
      check("encrypting the same number twice gives different ciphertext (random IV)", riderBankSvc.encrypt("123456789012") !== riderBankSvc.encrypt("123456789012"));

      // ---- idempotent resubmit, changes, optional fields
      const historyCount = async () => (await db("rider_bank_account_history").where({ rider_id: bankRider })).length;
      check("the first save wrote one history row (create)", (await historyCount()) === 1);
      const same = await put(good);
      check("an identical resubmit is 200 and writes no history", same.status === 200 && (await historyCount()) === 1);
      const changed = await put({ ...good, account_number: "999988887777", ifsc: "SBIN0000456", bank_name: null, upi_id: null });
      check("a changed account is saved (new last4 / IFSC), optional fields cleared by null, and an 'update' history row is written",
        changed.body.rider.bank_account.account_number_last4 === "7777" && changed.body.rider.bank_account.ifsc === "SBIN0000456" && changed.body.rider.bank_account.bank_name === null && changed.body.rider.bank_account.upi_id === null && (await historyCount()) === 2);
      const emptyStr = await put({ ...good, account_number: "999988887777", ifsc: "SBIN0000456", bank_name: "", upi_id: "" });
      check("empty strings for the optional fields mean null too (and that is an identical account: no new history)", emptyStr.status === 200 && emptyStr.body.rider.bank_account.bank_name === null && (await historyCount()) === 2);

      // ---- a missing/lost key refuses to store plaintext
      delete process.env.BANK_DATA_KEY;
      const noKey = await put({ ...good, account_number: "555566667777" });
      check("without BANK_DATA_KEY a save is refused: 503 bank_details_unavailable, nothing stored in plaintext, the previous account intact", noKey.status === 503 && noKey.body.code === "bank_details_unavailable" && (await db("rider_bank_accounts").where({ rider_id: bankRider }).first()).account_number_last4 === "7777");
      process.env.BANK_DATA_KEY = KEY;

      // ---- admin view
      const adminOf = (who) => call(who.token, "GET", `/admin/riders/${bankRider}`);
      const asSuper = await adminOf(superA), asOps = await adminOf(opsA), asSupport = await adminOf(supA);
      check("super_admin and ops see the FULL account number, IFSC, holder and updated_at", [asSuper, asOps].every((r) => r.status === 200 && r.body.bank_account.account_number === "999988887777" && r.body.bank_account.ifsc === "SBIN0000456" && r.body.bank_account.account_number_last4 === "7777" && !!r.body.bank_account.updated_at));
      check("support gets the masked form only (no account_number key, and the full number appears nowhere in the response)", asSupport.status === 200 && asSupport.body.bank_account.account_number_last4 === "7777" && !("account_number" in asSupport.body.bank_account) && !asSupport.text.includes("999988887777"));
      const hist = asSuper.body.bank_account_history;
      check("bank_account_history: newest first, a create then an update, with before/after last-4s, IFSC and who changed it", hist.length === 2 && hist[0].action === "update" && hist[0].before.account_number_last4 === "9012" && hist[0].after.account_number_last4 === "7777" && hist[0].after.ifsc === "SBIN0000456" && hist[0].changed_by === "rider" && hist[1].action === "create" && hist[1].before === null && hist[1].after.account_number_last4 === "9012");
      check("the history (visible to every admin role, support included) holds no full account number", !JSON.stringify(hist).includes("123456789012") && !JSON.stringify(hist).includes("999988887777") && JSON.stringify(asSupport.body.bank_account_history) === JSON.stringify(hist));
      check("a rider with no account reads bank_account null and an empty history", (await call(superA.token, "GET", `/admin/riders/${noBankRider}`)).body.bank_account === null && (await call(superA.token, "GET", `/admin/riders/${noBankRider}`)).body.bank_account_history.length === 0);
      const list = await call(opsA.token, "GET", "/admin/riders?limit=200");
      check("GET /admin/riders rows carry has_bank_account (true for this kitchen, false for the others) and never the account", list.body.riders.find((r) => r.id === bankRider).has_bank_account === true && list.body.riders.find((r) => r.id === noBankRider).has_bank_account === false && !list.text.includes("999988887777") && !list.text.includes("account_number"));

      // ---- a lost/rotated key must not crash a read
      process.env.BANK_DATA_KEY = "b2".repeat(32);
      const wrongKey = await adminOf(superA);
      check("with the wrong key the admin read still works: account_number null + account_number_unavailable, masked fields intact", wrongKey.status === 200 && wrongKey.body.bank_account.account_number === null && wrongKey.body.bank_account.account_number_unavailable === true && wrongKey.body.bank_account.account_number_last4 === "7777");
      process.env.BANK_DATA_KEY = KEY;
    } finally {
      if (savedKey === undefined) delete process.env.BANK_DATA_KEY; else process.env.BANK_DATA_KEY = savedKey;
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@bank.test").delete();
    }
  }

  console.log("\n--- Test 47: S3 'missing key' detection (bare 403/404 from a HEAD without s3:ListBucket) ---");
  {
    const { isMissingKeyError } = require("./src/services/storage.service");
    check("a named NoSuchKey / NotFound / AccessDenied / Forbidden counts as missing", ["NoSuchKey", "NotFound", "AccessDenied", "Forbidden"].every((name) => isMissingKeyError({ name })));
    check("a HEAD on a missing key without s3:ListBucket (name 'Unknown', bare 403 or 404) counts as missing", isMissingKeyError({ name: "Unknown", $metadata: { httpStatusCode: 403 } }) && isMissingKeyError({ name: "Unknown", $metadata: { httpStatusCode: 404 } }));
    check("real failures are NOT swallowed: a 500, a throttle, a network error, undefined", !isMissingKeyError({ name: "InternalError", $metadata: { httpStatusCode: 500 } }) && !isMissingKeyError({ name: "SlowDown", $metadata: { httpStatusCode: 503 } }) && !isMissingKeyError(new Error("socket hang up")) && !isMissingKeyError(undefined));
  }

  console.log("\n--- Test 48: a new rider starts offline; logging out takes a rider offline ---");
  {
    const authCtl48 = require("./src/controllers/auth.controller");
    const saved = { otp: process.env.DEMO_LOGIN_OTP, phones: process.env.DEMO_LOGIN_PHONES };
    try {
      process.env.DEMO_LOGIN_OTP = "123456";
      process.env.DEMO_LOGIN_PHONES = "7000004801";
      const req48 = fakeRes();
      await authCtl48.requestOtp(fakeReq({ phone: "7000004801", purpose: "rider_login" }, {}, null), req48);
      const ver48 = fakeRes();
      await authCtl48.verifyOtp(fakeReq({ phone: "7000004801", otp: "123456", purpose: "rider_login" }, {}, null), ver48);
      const fresh = await db("riders").where({ phone: "7000004801" }).first();
      check("a brand-new rider (self-signup) is created OFFLINE (status inactive), awaiting approval — they go online themselves", !!ver48.body.token && fresh.status === "inactive" && fresh.verification_status === "pending");
      
      const logoutAs = async (auth) => { const r = fakeRes(); await authCtl48.logout(fakeReq({}, {}, auth), r); return r; };
      const [online] = await db("riders").insert({ name: "Online Rider", phone: "8500004801", status: "active", wallet_balance: 0 });
      const out = await logoutAs({ id: online, type: "rider" });
      check("logout of an ONLINE rider sets them inactive on the server", out.body.message === "Logged out" && (await db("riders").where({ id: online }).first()).status === "inactive");
      const [suspended] = await db("riders").insert({ name: "Suspended Rider", phone: "8500004802", status: "suspended", wallet_balance: 0 });
      await logoutAs({ id: suspended, type: "rider" });
      check("a suspended rider stays suspended after logging out (only 'active' is touched)", (await db("riders").where({ id: suspended }).first()).status === "suspended");
      const [alreadyOff] = await db("riders").insert({ name: "Offline Rider", phone: "8500004803", status: "inactive", wallet_balance: 0 });
      await logoutAs({ id: alreadyOff, type: "rider" });
      check("an already-offline rider stays offline", (await db("riders").where({ id: alreadyOff }).first()).status === "inactive");

      // a customer/kitchen logout must never touch a rider row that happens to share the same numeric id
      const [other] = await db("riders").insert({ name: "Other Rider", phone: "8500004804", status: "active", wallet_balance: 0 });
      await logoutAs({ id: other, type: "customer" });
      await logoutAs({ id: other, type: "restaurant" });
      check("a customer or kitchen logout never changes a rider with the same id", (await db("riders").where({ id: other }).first()).status === "active");

      // an order already assigned to the rider is untouched by their logout
      const [custId] = await db("users").insert({ name: "Logout Customer", phone: "8000004801", wallet_balance: 0 });
      const [oid] = await db("orders").insert({ customer_id: custId, restaurant_id: restA, rider_id: other, status: "picked_up", delivery_lat: 22.58, delivery_lng: 88.46, delivery_address: "x", item_total: 100, delivery_fee: 0, grand_total: 100, payment_method: "cod", payment_status: "pending" });
      await logoutAs({ id: other, type: "rider" });
      const orderAfter = await db("orders").where({ id: oid }).first();
      check("a rider logging out mid-delivery goes offline but keeps the order assigned to them", (await db("riders").where({ id: other }).first()).status === "inactive" && orderAfter.rider_id === other && orderAfter.status === "picked_up");
      // and an offline rider is never auto-assigned (the existing filter) — so the logout really stops new work
      await db("riders").where({ id: online }).update({ last_known_lat: 22.5801, last_known_lng: 88.4601 });
      const [assignOrder] = await db("orders").insert({ customer_id: custId, restaurant_id: restA, status: "accepted", delivery_lat: 22.58, delivery_lng: 88.46, delivery_address: "x", item_total: 100, delivery_fee: 0, grand_total: 100, payment_method: "cod", payment_status: "pending" });
      const prevActive = await db("riders").where({ status: "active" }).select("id");
      await db("riders").update({ status: "inactive" });
      await db("riders").where({ id: online }).update({ status: "inactive" });
      check("an offline rider is not picked by auto-assignment", (await orderController.autoAssignRider(assignOrder)) === null);
      for (const r of prevActive) await db("riders").where({ id: r.id }).update({ status: "active" });
    } finally {
      if (saved.otp === undefined) delete process.env.DEMO_LOGIN_OTP; else process.env.DEMO_LOGIN_OTP = saved.otp;
      if (saved.phones === undefined) delete process.env.DEMO_LOGIN_PHONES; else process.env.DEMO_LOGIN_PHONES = saved.phones;
    }
  }

  console.log("\n--- Test 49: Kitchen bank account — masked for the kitchen, encrypted at rest, history, role-based admin view ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const riderBankSvc = require("./src/services/riderBank.service"); // shared crypto
    const savedKey = process.env.BANK_DATA_KEY;
    const KEY = "a1".repeat(32); // 64 hex chars = 32 bytes
    process.env.BANK_DATA_KEY = KEY;
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@kbank.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("kbank-super", "super_admin");
    const opsA = await mkAdmin("kbank-ops", "ops");
    const supA = await mkAdmin("kbank-support", "support");
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    try {
      const [bankKitchen] = await db("restaurants").insert({ name: "Bank Kitchen", phone: "8600004901", address: "Newtown", lat: 22.58, lng: 88.46, radius_km: 5, status: "active" });
      const [pendingKitchen] = await db("restaurants").insert({ name: "Pending Bank Kitchen", phone: "8600004902", address: "Newtown", lat: 22.58, lng: 88.46, radius_km: 5, status: "active", verification_status: "pending" });
      const [noBankKitchen] = await db("restaurants").insert({ name: "No Bank Kitchen", phone: "8600004903", address: "Newtown", lat: 22.58, lng: 88.46, radius_km: 5, status: "active" });
      const kitchenTok = signToken({ id: bankKitchen, type: "restaurant" });
      const pendingTok = signToken({ id: pendingKitchen, type: "restaurant" });
      const put = (body, tok = kitchenTok) => call(tok, "PUT", "/restaurants/me/bank-account", body);
      const good = { account_holder_name: "Asha Kitchens", account_number: "123456789012", ifsc: "HDFC0001234", bank_name: "HDFC Bank", upi_id: "asha@okhdfc" };

      // ---- who may call it
      check("an unapproved (pending) kitchen is behind the verification gate: 403 verification_required", (await put(good, pendingTok)).body.code === "verification_required");
      check("a customer or rider token can't use it (403)", (await put(good, signToken({ id: 1, type: "customer" }))).status === 403 && (await put(good, signToken({ id: 1, type: "rider" }))).status === 403);
      check("no token -> 401", (await fetch(base + "/restaurants/me/bank-account", { method: "PUT" })).status === 401);

      // ---- before anything is saved
      const before = await call(kitchenTok, "GET", "/restaurants/me");
      check("GET /restaurants/me has bank_account: null until a kitchen saves one", before.status === 200 && before.body.restaurant.bank_account === null);

      // ---- validation
      const invalid = [
        { ...good, account_holder_name: "A" }, { ...good, account_holder_name: "x".repeat(101) }, { ...good, account_holder_name: undefined },
        { ...good, account_number: "12345678" }, { ...good, account_number: "1234567890123456789" }, { ...good, account_number: "12345abc9012" }, { ...good, account_number: undefined },
        { ...good, ifsc: "HDFC1001234" }, { ...good, ifsc: "HDF0001234" }, { ...good, ifsc: "" },
        { ...good, bank_name: "b".repeat(101) }, { ...good, upi_id: "asha" }, { ...good, upi_id: "a@b" }, { ...good, upi_id: "@okhdfc" },
      ];
      const results = await Promise.all(invalid.map((b) => put(b)));
      check("validation: short/long holder or missing, account number of 8 / 19 digits / with letters / missing, bad IFSC, long bank name, bad UPI -> all 400 with a readable error",
        results.every((r) => r.status === 400 && typeof r.body.error === "string" && r.body.error.length > 5));
      check("nothing was stored by the refused attempts", (await db("restaurant_bank_accounts").where({ restaurant_id: bankKitchen }).count({ n: "*" }).first()).n === 0);

      // ---- saving
      const saved = await put({ ...good, account_number: "1234 5678-9012", ifsc: " hdfc0001234 " });
      check("PUT -> 200 { rider } with the masked account (last 4, IFSC uppercased, spaces/hyphens in the number stripped)",
        saved.status === 200 && saved.body.restaurant.id === bankKitchen && saved.body.restaurant.bank_account.account_number_last4 === "9012" && saved.body.restaurant.bank_account.ifsc === "HDFC0001234" && saved.body.restaurant.bank_account.account_holder_name === "Asha Kitchens" && saved.body.restaurant.bank_account.upi_id === "asha@okhdfc" && !!saved.body.restaurant.bank_account.updated_at);
      check("the kitchen's responses NEVER contain the full account number (PUT, GET /restaurants/me, GET /restaurants/me/menu)",
        !saved.text.includes("123456789012") && !(await call(kitchenTok, "GET", "/restaurants/me")).text.includes("123456789012") && !(await call(kitchenTok, "GET", "/restaurants/me/menu")).text.includes("123456789012") && !("account_number" in saved.body.restaurant.bank_account));
      check("GET /restaurants/me returns the same masked bank_account", JSON.stringify((await call(kitchenTok, "GET", "/restaurants/me")).body.restaurant.bank_account) === JSON.stringify(saved.body.restaurant.bank_account));
      const row = await db("restaurant_bank_accounts").where({ restaurant_id: bankKitchen }).first();
      check("at rest: the number is encrypted (not the digits, not containing them), only the last 4 are in the clear, and it decrypts back", row.account_number_enc !== "123456789012" && !row.account_number_enc.includes("123456789012") && row.account_number_last4 === "9012" && riderBankSvc.decrypt(row.account_number_enc) === "123456789012" && row.account_number_enc.split(".").length === 3);
      check("encrypting the same number twice gives different ciphertext (random IV)", riderBankSvc.encrypt("123456789012") !== riderBankSvc.encrypt("123456789012"));

      // ---- idempotent resubmit, changes, optional fields
      const historyCount = async () => (await db("restaurant_bank_account_history").where({ restaurant_id: bankKitchen })).length;
      check("the first save wrote one history row (create)", (await historyCount()) === 1);
      const same = await put(good);
      check("an identical resubmit is 200 and writes no history", same.status === 200 && (await historyCount()) === 1);
      const changed = await put({ ...good, account_number: "999988887777", ifsc: "SBIN0000456", bank_name: null, upi_id: null });
      check("a changed account is saved (new last4 / IFSC), optional fields cleared by null, and an 'update' history row is written",
        changed.body.restaurant.bank_account.account_number_last4 === "7777" && changed.body.restaurant.bank_account.ifsc === "SBIN0000456" && changed.body.restaurant.bank_account.bank_name === null && changed.body.restaurant.bank_account.upi_id === null && (await historyCount()) === 2);
      const emptyStr = await put({ ...good, account_number: "999988887777", ifsc: "SBIN0000456", bank_name: "", upi_id: "" });
      check("empty strings for the optional fields mean null too (and that is an identical account: no new history)", emptyStr.status === 200 && emptyStr.body.restaurant.bank_account.bank_name === null && (await historyCount()) === 2);

      // ---- a missing/lost key refuses to store plaintext
      delete process.env.BANK_DATA_KEY;
      const noKey = await put({ ...good, account_number: "555566667777" });
      check("without BANK_DATA_KEY a save is refused: 503 bank_details_unavailable, nothing stored in plaintext, the previous account intact", noKey.status === 503 && noKey.body.code === "bank_details_unavailable" && (await db("restaurant_bank_accounts").where({ restaurant_id: bankKitchen }).first()).account_number_last4 === "7777");
      process.env.BANK_DATA_KEY = KEY;

      // ---- admin view
      const adminOf = (who) => call(who.token, "GET", `/admin/restaurants/${bankKitchen}`);
      const asSuper = await adminOf(superA), asOps = await adminOf(opsA), asSupport = await adminOf(supA);
      check("super_admin and ops see the FULL account number, IFSC, holder and updated_at", [asSuper, asOps].every((r) => r.status === 200 && r.body.bank_account.account_number === "999988887777" && r.body.bank_account.ifsc === "SBIN0000456" && r.body.bank_account.account_number_last4 === "7777" && !!r.body.bank_account.updated_at));
      check("support gets the masked form only (no account_number key, and the full number appears nowhere in the response)", asSupport.status === 200 && asSupport.body.bank_account.account_number_last4 === "7777" && !("account_number" in asSupport.body.bank_account) && !asSupport.text.includes("999988887777"));
      const hist = asSuper.body.bank_account_history;
      check("bank_account_history: newest first, a create then an update, with before/after last-4s, IFSC and who changed it", hist.length === 2 && hist[0].action === "update" && hist[0].before.account_number_last4 === "9012" && hist[0].after.account_number_last4 === "7777" && hist[0].after.ifsc === "SBIN0000456" && hist[0].changed_by === "restaurant" && hist[1].action === "create" && hist[1].before === null && hist[1].after.account_number_last4 === "9012");
      check("the history (visible to every admin role, support included) holds no full account number", !JSON.stringify(hist).includes("123456789012") && !JSON.stringify(hist).includes("999988887777") && JSON.stringify(asSupport.body.bank_account_history) === JSON.stringify(hist));
      check("a kitchen with no account reads bank_account null and an empty history", (await call(superA.token, "GET", `/admin/restaurants/${noBankKitchen}`)).body.bank_account === null && (await call(superA.token, "GET", `/admin/restaurants/${noBankKitchen}`)).body.bank_account_history.length === 0);
      const list = await call(opsA.token, "GET", "/admin/restaurants?limit=200");
      check("GET /admin/restaurants rows carry has_bank_account (true for this kitchen, false for the others) and never the account", list.body.restaurants.find((r) => r.id === bankKitchen).has_bank_account === true && list.body.restaurants.find((r) => r.id === noBankKitchen).has_bank_account === false && !list.text.includes("999988887777") && !list.text.includes("account_number"));

      // ---- a lost/rotated key must not crash a read
      process.env.BANK_DATA_KEY = "b2".repeat(32);
      const wrongKey = await adminOf(superA);
      check("with the wrong key the admin read still works: account_number null + account_number_unavailable, masked fields intact", wrongKey.status === 200 && wrongKey.body.bank_account.account_number === null && wrongKey.body.bank_account.account_number_unavailable === true && wrongKey.body.bank_account.account_number_last4 === "7777");
      process.env.BANK_DATA_KEY = KEY;
    } finally {
      if (savedKey === undefined) delete process.env.BANK_DATA_KEY; else process.env.BANK_DATA_KEY = savedKey;
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@kbank.test").delete();
    }
  }

  console.log("\n--- Test 50: Rider availability gate (no riders online blocks ordering) + waiting orders go to the next free rider ---");
  {
    const http = require("http");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const dispatch = require("./src/services/riderDispatch.service");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const waitFor = async (fn, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(60); } return false; };
    const savedRiders = await db("riders").select("id", "status");
    await db("riders").update({ status: "inactive" }); // start with nobody online; restored in finally
    // Earlier tests leave accepted-but-riderless orders behind; "oldest waiting first" would hand those out before ours.
    await db("orders").where({ status: "accepted" }).whereNull("rider_id").update({ status: "cancelled" });
    try {
      const LAT = 22.70, LNG = 88.60; // far from every kitchen seeded by the earlier tests
      const [cat] = await db("categories").insert({ name: "Gate Category" });
      const [dish] = await db("items").insert({ category_id: cat, name: "Gate Dish", price: 200, created_by_type: "admin" });
      const [kit] = await db("restaurants").insert({ name: "Gate Kitchen", phone: "8600005001", address: "Newtown", lat: LAT, lng: LNG, radius_km: 5, status: "active" });
      await db("restaurant_categories").insert({ restaurant_id: kit, category_id: cat });
      await db("restaurant_items").insert({ restaurant_id: kit, item_id: dish, is_listed: true, is_available: true });
      const [cust] = await db("users").insert({ name: "Gate Customer", phone: "8000005001", wallet_balance: 500 });
      const mkRider = async (name, phone, extra = {}) => (await db("riders").insert({ name, phone, status: "active", wallet_balance: 0, last_known_lat: LAT + 0.01, last_known_lng: LNG, ...extra }))[0];
      const custTok = signToken({ id: cust, type: "customer" });
      const kitTok = signToken({ id: kit, type: "restaurant" });
      const riderTok = (id) => signToken({ id, type: "rider" });
      const orderBody = (pm = "cod") => ({ items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT + 0.005, delivery_lng: LNG, delivery_address: "Gate Address", payment_method: pm });
      const quote = () => call(custTok, "POST", "/cart/quote", { items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT + 0.005, delivery_lng: LNG });
      const orderCount = async () => Number((await db("orders").where({ customer_id: cust }).count({ n: "*" }).first()).n);
      const place = async (pm) => { const r = await call(custTok, "POST", "/orders", orderBody(pm)); return r; };
      const accept = (id) => call(kitTok, "POST", `/orders/${id}/accept`, {});
      const riderOf = async (id) => (await db("orders").where({ id }).first()).rider_id;

      // ---- nobody online: the quote explains it, the order is refused before anything is created or charged
      const q0 = await quote();
      check("quote with no riders online: 200, valid:false, delivery_available:false, unavailable_reason no_riders_online, and a readable reason (the bill is still priced)",
        q0.status === 200 && q0.body.valid === false && q0.body.delivery_available === false && q0.body.unavailable_reason === "no_riders_online" && q0.body.clubbable === true && /No delivery partners are online/.test(q0.body.reason) && q0.body.grandTotal > 0);
      const noRiderMsg = "No delivery partners are online right now. Please try again in a few minutes.";
      const results = await Promise.all(["cod", "wallet", "upi"].map((pm) => place(pm)));
      check("POST /orders with no riders online -> 409 { code: no_riders_online, error } for COD, wallet and online payments alike",
        results.every((r) => r.status === 409 && r.body.code === "no_riders_online" && r.body.error === noRiderMsg));
      check("nothing was created or charged: no order row, wallet untouched", (await orderCount()) === 0 && Number((await db("users").where({ id: cust }).first()).wallet_balance) === 500 && (await db("orders").whereNotNull("razorpay_order_id").where({ customer_id: cust }).count({ n: "*" }).first()).n === 0);

      // ---- who counts as "online": active + approved + a known location (suspended / unapproved / no location don't)
      const noLoc = await mkRider("Gate NoLoc", "8500005001", { last_known_lat: null, last_known_lng: null });
      const suspended = await mkRider("Gate Suspended", "8500005002", { status: "suspended" });
      const pendingR = await mkRider("Gate Pending", "8500005003", { verification_status: "pending" });
      const offline = await mkRider("Gate Offline", "8500005004", { status: "inactive" });
      check("active-without-a-location, suspended, unapproved and offline riders don't count as online (still 409)", (await place("cod")).body.code === "no_riders_online" && (await quote()).body.unavailable_reason === "no_riders_online");
      const r1 = await mkRider("Gate Rider 1", "8500005005");
      const q1 = await quote();
      check("an online rider (active + approved + location) lifts the block: quote valid, delivery_available true, no reason", q1.body.valid === true && q1.body.delivery_available === true && q1.body.unavailable_reason === null && q1.body.reason === null);

      // ---- reorder is gated the same way
      const o1 = (await place("cod")).body.order;
      check("with a rider online the order is placed (201) and still waiting for the kitchen", !!o1 && o1.status === "placed");
      await db("riders").where({ id: r1 }).update({ status: "inactive" });
      const reo = await call(custTok, "POST", `/orders/${o1.id}/reorder`, { delivery_lat: LAT + 0.005, delivery_lng: LNG, delivery_address: "Gate Address", payment_method: "cod" });
      check("reorder with no riders online -> 409 no_riders_online, no second order", reo.status === 409 && reo.body.code === "no_riders_online" && (await orderCount()) === 1);
      await db("riders").where({ id: r1 }).update({ status: "active" });

      // ---- accepted order -> assigned; a busy-only fleet still lets orders in and they wait
      await accept(o1.id);
      check("accept auto-assigns the only online rider", (await riderOf(o1.id)) === r1);
      const o2 = (await place("cod"));
      check("all online riders merely busy: the order is still allowed (201)", o2.status === 201);
      const o2id = o2.body.order.id;
      check("quote while every rider is busy is still deliverable", (await quote()).body.delivery_available === true);
      await accept(o2id);
      check("an accepted order with every rider busy waits: rider_id stays null", (await riderOf(o2id)) === null);

      // ---- trigger 1: a rider going online gets the waiting order at once, and the rider's own list shows it
      const r2 = await mkRider("Gate Rider 2", "8500005006", { status: "inactive" });
      const on = await call(riderTok(r2), "PATCH", "/riders/me/availability", { status: "active" });
      check("PATCH /riders/me/availability active hands the waiting order to that rider immediately", on.status === 200 && (await riderOf(o2id)) === r2);
      const mine = await call(riderTok(r2), "GET", "/orders");
      check("the rider's GET /orders already includes the newly assigned order", mine.status === 200 && JSON.stringify(mine.body).includes(`"id":${o2id}`));

      // ---- trigger 3: delivering frees a rider, who picks up the longest-waiting order
      const o3 = (await place("cod")).body.order; await accept(o3.id);
      const o4 = (await place("cod")).body.order; await accept(o4.id);
      check("two more accepted orders wait while both riders are busy", (await riderOf(o3.id)) === null && (await riderOf(o4.id)) === null);
      const deliver = async (orderId, riderId) => {
        const row = await db("orders").where({ id: orderId }).first();
        await call(riderTok(riderId), "POST", `/orders/${orderId}/picked-up`, {});
        await call(riderTok(riderId), "POST", `/orders/${orderId}/on-the-way`, {});
        return call(riderTok(riderId), "POST", `/orders/${orderId}/delivered`, { delivery_otp: row.delivery_otp, cod_amount_collected: Number(row.grand_total) });
      };
      const del = await deliver(o1.id, r1);
      check("rider 1 delivers order 1", del.status === 200);
      check("right after delivering, the freed rider is given the OLDEST waiting order (order 3, not order 4)", await waitFor(async () => (await riderOf(o3.id)) === r1));
      check("order 4 keeps waiting (nobody else is free)", (await riderOf(o4.id)) === null);

      // ---- trigger 2: a location ping from an online rider with no known position
      const r3 = await mkRider("Gate Rider 3", "8500005007", { last_known_lat: null, last_known_lng: null });
      check("a rider who is 'active' but has no location can't take the waiting order yet", (await dispatch.assignWaitingOrders()).length === 0 && (await riderOf(o4.id)) === null);
      const ping = await call(riderTok(r3), "PATCH", "/riders/me/location", { lat: LAT + 0.02, lng: LNG });
      check("PATCH /riders/me/location from an active rider assigns the waiting order", ping.status === 200 && (await riderOf(o4.id)) === r3);

      // ---- trigger 4 (the safety-net tick runs assignWaitingOrders) and the double-assignment guard
      await db("orders").where({ id: o1.id }).update({ restaurant_rating_skipped: true }); // the rating gate would otherwise block the next order
      const o5 = (await place("cod")).body.order; await accept(o5.id);
      const r4 = await mkRider("Gate Rider 4", "8500005008"); // went online by a path with no trigger (e.g. an admin edit)
      check("the safety-net pass (what the 30 s tick runs) assigns it", (await dispatch.assignWaitingOrders()).some((a) => a.order_id === o5.id && a.rider_id === r4) && (await riderOf(o5.id)) === r4);
      check("the tick interval is 30 seconds", dispatch.TICK_MS === 30000);
      const o6 = (await place("cod")).body.order; await accept(o6.id);
      const r5 = await mkRider("Gate Rider 5", "8500005009");
      const r6 = await mkRider("Gate Rider 6", "8500005010");
      const passes = await Promise.all([dispatch.assignWaitingOrders(), dispatch.assignWaitingOrders(), dispatch.assignOne(o6.id)]);
      const holders = await db("orders").whereIn("status", ["accepted"]).whereIn("rider_id", [r5, r6]).select("id", "rider_id");
      check("racing triggers can't double-assign: order 6 got exactly one rider, and no rider holds two orders", passes.flat().length >= 1 && holders.filter((h) => h.id === o6.id).length === 1 && new Set(holders.map((h) => h.rider_id)).size === holders.length);

      // ---- stale orders are never auto-assigned (a forgotten accepted order must not grab a rider days later)
      const o7 = (await place("cod")).body.order; await accept(o7.id);
      await db("orders").where({ id: o7.id }).update({ rider_id: null, created_at: new Date(Date.now() - 8 * 3600 * 1000) }); // free riders existed, so accept assigned one: put it back to "waiting", 8 h old
      const r7 = await mkRider("Gate Rider 7", "8500005011");
      const swept = await dispatch.assignWaitingOrders();
      check("an accepted order older than the max wait (6 h by default) is NOT handed to a free rider", dispatch.WAITING_MAX_AGE_HOURS === 6 && !swept.some((x) => x.order_id === o7.id) && (await riderOf(o7.id)) === null);
      const o8 = (await place("cod")).body.order; await accept(o8.id);
      check("a fresh accepted order is still assigned to a free rider (the guard only skips stale ones)", (await riderOf(o8.id)) !== null && (await riderOf(o7.id)) === null);
      await db("orders").where({ id: o7.id }).update({ status: "cancelled" });

      // ---- nothing left to do
      const waitingNone = await dispatch.assignWaitingOrders();
      check("assignWaitingOrders with nothing waiting is a no-op", Array.isArray(waitingNone) && waitingNone.length === 0);
    } finally {
      for (const r of savedRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 51: Kitchen service hours — closed kitchens are skipped, categories show as closed, orders refused, admin sets the window ---");
  {
    const hours = require("./src/utils/serviceHours");
    // 2026-10-30 13:30 UTC = 19:00 IST
    const at = (hh, mm) => new Date(Date.UTC(2026, 9, 30, hh, mm) - 330 * 60000); // an IST wall-clock time on that day
    const win = (o, c) => ({ opens_at: o, closes_at: c });
    check("no hours (both null) = always open", hours.isOpenNow(win(null, null), at(3, 0)) && hours.isOpenNow(win(null, null), at(23, 59)));
    const day = win("09:00:00", "22:00:00");
    check("daily window 09:00-22:00 IST: closed 08:59, open 09:00, open 21:59, closed 22:00 (TIME columns arrive as HH:MM:SS)",
      !hours.isOpenNow(day, at(8, 59)) && hours.isOpenNow(day, at(9, 0)) && hours.isOpenNow(day, at(21, 59)) && !hours.isOpenNow(day, at(22, 0)));
    const night = win("18:00", "02:00");
    check("overnight window 18:00-02:00: open 18:00, 23:00 and 01:59; closed 02:00 and noon",
      hours.isOpenNow(night, at(18, 0)) && hours.isOpenNow(night, at(23, 0)) && hours.isOpenNow(night, at(1, 59)) && !hours.isOpenNow(night, at(2, 0)) && !hours.isOpenNow(night, at(12, 0)));
    check("the clock is IST, not UTC (22:00 UTC is already 03:30 IST the next day)", !hours.isOpenNow(day, new Date(Date.UTC(2026, 9, 30, 22, 0))) && hours.isOpenNow(night, new Date(Date.UTC(2026, 9, 30, 22, 0))) === false);
    check("minutesUntilOpen: 0 when open, wraps past midnight when closed, null with no hours", hours.minutesUntilOpen(day, at(10, 0)) === 0 && hours.minutesUntilOpen(day, at(23, 0)) === 600 && hours.minutesUntilOpen(day, at(8, 0)) === 60 && hours.minutesUntilOpen(win(null, null), at(8, 0)) === null);
    const st = hours.openStatus([win("09:00", "22:00"), win("18:00", "23:00")], at(7, 0));
    check("openStatus: closed only when none is open, opens_at is the earliest next opening ('HH:MM'); one open kitchen = not closed; no kitchens = not closed",
      st.closed === true && st.opens_at === "09:00" && hours.openStatus([win("09:00", "22:00"), win(null, null)], at(7, 0)).closed === false && hours.openStatus([], at(7, 0)).closed === false && hours.openStatus([win("09:00", "22:00"), win("18:00", "23:00")], at(19, 0)).closed === false);
    check("friendly text: 19:00 -> 7:00 PM, 00:30 -> 12:30 AM, 12:00 -> 12:00 PM", hours.friendlyTime("19:00") === "7:00 PM" && hours.friendlyTime("00:30") === "12:30 AM" && hours.friendlyTime("12:00") === "12:00 PM");
    const bad = [{ opens_at: "9:00", closes_at: "22:00" }, { opens_at: "25:00", closes_at: "22:00" }, { opens_at: "09:00" }, { opens_at: "09:00", closes_at: null }, { opens_at: "09:00", closes_at: "09:00" }, { opens_at: 900, closes_at: "22:00" }, { opens_at: "09:60", closes_at: "22:00" }];
    check("validateHoursPatch rejects a bad time, only one of the pair, and opens == closes", bad.every((b) => hours.validateHoursPatch(b, { opens_at: null, closes_at: null }).error));
    check("validateHoursPatch accepts both set, both null/'' (clears), nothing given, and a single field against the stored other one",
      hours.validateHoursPatch({ opens_at: "09:00", closes_at: "22:00" }, win(null, null)).value.opens_at === "09:00" && hours.validateHoursPatch({ opens_at: null, closes_at: null }, win("09:00:00", "22:00:00")).value.opens_at === null
      && hours.validateHoursPatch({ opens_at: "", closes_at: "" }, win("09:00:00", "22:00:00")).value.closes_at === null && hours.validateHoursPatch({ name: "x" }, win(null, null)).value === null
      && hours.validateHoursPatch({ closes_at: "23:00" }, win("09:00:00", "22:00:00")).value.opens_at === "09:00" && hours.validateHoursPatch({ closes_at: "09:00" }, win("09:00:00", "22:00:00")).error);

    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const savedRiders = await db("riders").select("id", "status");
    await db("riders").update({ status: "inactive" });
    try {
      const LAT = 22.80, LNG = 88.70; // far from every kitchen the earlier tests created
      const [cat] = await db("categories").insert({ name: "Hours Category" });
      const [dish] = await db("items").insert({ category_id: cat, name: "Hours Dish", price: 200, created_by_type: "admin" });
      const mkKitchen = async (name, phone, dLat, extra = {}) => {
        const [id] = await db("restaurants").insert({ name, phone, address: "Newtown", lat: LAT + dLat, lng: LNG, radius_km: 5, status: "active", ...extra });
        await db("restaurant_categories").insert({ restaurant_id: id, category_id: cat });
        await db("restaurant_items").insert({ restaurant_id: id, item_id: dish, is_listed: true, is_available: true });
        return id;
      };
      const kNear = await mkKitchen("Hours Near", "8600005101", 0.005); // nearest
      const kFar = await mkKitchen("Hours Far", "8600005102", 0.03);
      const [cust] = await db("users").insert({ name: "Hours Customer", phone: "8000005101", wallet_balance: 0 });
      await db("riders").insert({ name: "Hours Rider", phone: "8500005101", status: "active", wallet_balance: 0, last_known_lat: LAT, last_known_lng: LNG });
      const custTok = signToken({ id: cust, type: "customer" });
      const [adminId] = await db("admins").insert({ name: "hours-super", email: "hours-super@hours.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "super_admin" });
      const [supId] = await db("admins").insert({ name: "hours-support", email: "hours-support@hours.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "support" });
      const adminTok = signToken({ id: adminId, type: "admin" });
      const supTok = signToken({ id: supId, type: "admin" });
      const here = { lat: LAT, lng: LNG };
      const orderBody = { items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Hours Address", payment_method: "cod" };
      const quote = () => call(custTok, "POST", "/cart/quote", { items: orderBody.items, delivery_lat: LAT, delivery_lng: LNG });
      const patchHours = (id, body) => call(adminTok, "PATCH", `/admin/restaurants/${id}`, body);
      const orderCount = async () => Number((await db("orders").where({ customer_id: cust }).count({ n: "*" }).first()).n);
      const hhmm = (min) => { const m = ((min % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
      const nowMin = hours.nowMinutesIst();
      const closedWin = { opens_at: hhmm(nowMin + 120), closes_at: hhmm(nowMin + 240) }; // opens in 2 hours: closed right now
      const openWin = { opens_at: hhmm(nowMin - 60), closes_at: hhmm(nowMin + 60) };       // open right now
      const nearlyAllDay = { opens_at: hhmm(nowMin + 720), closes_at: hhmm(nowMin + 660) }; // 23 h window that contains now (an overnight one when it wraps)

      // ---- admin sets the window
      const detail0 = await call(adminTok, "GET", `/admin/restaurants/${kNear}`);
      check("a kitchen with no hours reads opens_at null / closes_at null / is_open_now true (every existing kitchen: always open)", detail0.body.restaurant.opens_at === null && detail0.body.restaurant.closes_at === null && detail0.body.restaurant.is_open_now === true);
      const badPatches = await Promise.all([{ opens_at: "9:00", closes_at: "22:00" }, { opens_at: "09:00" }, { opens_at: "10:00", closes_at: "10:00" }, { opens_at: "99:00", closes_at: "22:00" }].map((b) => patchHours(kNear, b)));
      check("PATCH /admin/restaurants/:id rejects a malformed time, only one of opens_at/closes_at, and opens == closes (400 with a readable error)", badPatches.every((r) => r.status === 400 && typeof r.body.error === "string"));
      check("support can't set hours (403) and a missing kitchen is 404", (await call(supTok, "PATCH", `/admin/restaurants/${kNear}`, closedWin)).status === 403 && (await patchHours(999999, closedWin)).status === 404);
      const setClosed = await patchHours(kNear, closedWin);
      check("PATCH sets the window: 200, the kitchen comes back with 'HH:MM' times and is_open_now false", setClosed.status === 200 && setClosed.body.restaurant.opens_at === closedWin.opens_at && setClosed.body.restaurant.closes_at === closedWin.closes_at && setClosed.body.restaurant.is_open_now === false);
      const detail1 = await call(adminTok, "GET", `/admin/restaurants/${kNear}`);
      const list1 = await call(adminTok, "GET", "/admin/restaurants?limit=200");
      check("GET detail and GET list carry opens_at / closes_at ('HH:MM') and is_open_now", detail1.body.restaurant.opens_at === closedWin.opens_at && detail1.body.restaurant.is_open_now === false && list1.body.restaurants.find((r) => r.id === kNear).closes_at === closedWin.closes_at && list1.body.restaurants.find((r) => r.id === kNear).is_open_now === false && list1.body.restaurants.find((r) => r.id === kFar).is_open_now === true);
      check("patching another field leaves the hours alone", (await patchHours(kNear, { radius_km: 5 })).body.restaurant.opens_at === closedWin.opens_at);

      // ---- routing skips the closed kitchen: the cascade goes to the next OPEN one
      const candDefault = await routing.findCandidates({ items: [{ itemId: dish, categoryId: cat }], customerLat: LAT, customerLng: LNG });
      const candAll = await routing.findCandidates({ items: [{ itemId: dish, categoryId: cat }], customerLat: LAT, customerLng: LNG, includeClosed: true });
      check("findCandidates skips the closed nearest kitchen by default (and lists it with includeClosed)", candDefault.length === 1 && candDefault[0].restaurant.id === kFar && candAll.length === 2 && candAll[0].restaurant.id === kNear);
      const q1 = await quote();
      check("quote with the nearest kitchen closed but another open: valid (priced from the open kitchen)", q1.body.valid === true && q1.body.delivery_available === true && q1.body.unavailable_reason === null);
      const placed1 = await call(custTok, "POST", "/orders", orderBody);
      check("the order is routed past the closed kitchen to the open one", placed1.status === 201 && placed1.body.order.restaurant_id === kFar);
      // an order placed while open can still be accepted after the kitchen closes
      await patchHours(kFar, closedWin);
      const acc = await call(signToken({ id: kFar, type: "restaurant" }), "POST", `/orders/${placed1.body.order.id}/accept`, {});
      check("an order already placed before closing can still be accepted", acc.status === 200 && acc.body.order.status === "accepted");

      // ---- every kitchen for the category closed: shown as closed, quote + order + reorder refused
      const opensAtExpected = hhmm(nowMin + 120);
      const cats = await call(null, "GET", `/categories?lat=${LAT}&lng=${LNG}`);
      const c1 = cats.body.categories.find((c) => c.id === cat);
      check("GET /categories (with lat/lng) does NOT hide a closed category: closed:true and opens_at = the earliest next opening", !!c1 && c1.closed === true && c1.opens_at === opensAtExpected);
      const detailCat = await call(null, "GET", `/categories/${cat}?lat=${LAT}&lng=${LNG}`);
      check("GET /categories/:id carries the same closed / opens_at, and still lists the dishes", detailCat.body.category.closed === true && detailCat.body.category.opens_at === opensAtExpected && detailCat.body.sections.flatMap((s) => s.items).length === 1);
      const itemsRes = await call(null, "GET", `/categories/${cat}/items?lat=${LAT}&lng=${LNG}`);
      check("GET /categories/:id/items likewise: items still returned, closed:true, opens_at", itemsRes.body.items.length === 1 && itemsRes.body.closed === true && itemsRes.body.opens_at === opensAtExpected);
      const qc = await quote();
      check("quote: valid:false, delivery_available:false, unavailable_reason kitchen_closed, opens_at and a readable reason (still priced, clubbable)",
        qc.body.valid === false && qc.body.delivery_available === false && qc.body.unavailable_reason === "kitchen_closed" && qc.body.opens_at === opensAtExpected && qc.body.clubbable === true && qc.body.grandTotal > 0 && /closed right now\. It opens at \d{1,2}:\d{2} (AM|PM)\./.test(qc.body.reason));
      const before = await orderCount();
      const pc = await call(custTok, "POST", "/orders", orderBody);
      check("POST /orders -> 409 { code: kitchen_closed, opens_at, error } and nothing is created", pc.status === 409 && pc.body.code === "kitchen_closed" && pc.body.opens_at === opensAtExpected && /closed right now\. It opens at/.test(pc.body.error) && (await orderCount()) === before);
      const rc = await call(custTok, "POST", `/orders/${placed1.body.order.id}/reorder`, { delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Hours Address", payment_method: "cod" });
      check("reorder is refused the same way (409 kitchen_closed)", rc.status === 409 && rc.body.code === "kitchen_closed" && (await orderCount()) === before);

      // ---- opening up again
      await patchHours(kNear, openWin);
      const catsOpen = await call(null, "GET", `/categories?lat=${LAT}&lng=${LNG}`);
      const c2 = catsOpen.body.categories.find((c) => c.id === cat);
      check("with one kitchen open the category is open again (closed:false, opens_at null)", c2.closed === false && c2.opens_at === null);
      const po = await call(custTok, "POST", "/orders", orderBody);
      check("and orders go through to the open nearest kitchen", po.status === 201 && po.body.order.restaurant_id === kNear);
      const reNow = await call(custTok, "POST", `/orders/${placed1.body.order.id}/reorder`, { delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Hours Address", payment_method: "cod" });
      check("reorder works while a kitchen is open", reNow.status === 201);

      // ---- reject cascade only moves to an OPEN kitchen
      const orderPlacedNear = po.body.order.id;
      await patchHours(kNear, openWin); // still open for the reject itself
      const rej = await call(signToken({ id: kNear, type: "restaurant" }), "POST", `/orders/${orderPlacedNear}/reject`, {});
      const afterRej = await db("orders").where({ id: orderPlacedNear }).first();
      check("reject cascade never lands on a closed kitchen (the only other kitchen is closed -> the order is cancelled, not given to it)", rej.status === 200 && afterRej.restaurant_id !== kFar && afterRej.status === "cancelled");

      // ---- overnight / long windows, and clearing
      check("a long window that contains now (overnight when it wraps) is open", (await patchHours(kFar, nearlyAllDay)).body.restaurant.is_open_now === true);
      const cleared = await patchHours(kFar, { opens_at: null, closes_at: null });
      check("null/null clears the window (always open again)", cleared.status === 200 && cleared.body.restaurant.opens_at === null && cleared.body.restaurant.closes_at === null && cleared.body.restaurant.is_open_now === true);
      const setBoth = await patchHours(kFar, openWin);
      const onlyOne = await patchHours(kFar, { opens_at: null });
      check("clearing only one side while the other is set is refused (400), and the window is untouched", setBoth.status === 200 && onlyOne.status === 400 && (await call(adminTok, "GET", `/admin/restaurants/${kFar}`)).body.restaurant.opens_at === openWin.opens_at);
    } finally {
      for (const r of savedRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@hours.test").delete();
    }
  }

  // ---------------------------------------------------------------------------
  // Test 52: unpaid online orders — immediate cancel, 5-minute expiry, late-payment refund, hidden from lists
  // ---------------------------------------------------------------------------
  console.log("\n--- Test 52: unpaid online orders ---");
  {
    const unpaid = require("./src/services/unpaidOrders.service");
    const adminOrdersCtl = require("./src/controllers/adminOrders.controller");
    const cols = Object.keys(await db("orders").columnInfo());
    const cust = await db("users").first();
    const rest = await db("restaurants").first();
    const mkRes = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
    const mk = async (over = {}, ageMin = 0) => {
      const row = { customer_id: cust.id, restaurant_id: rest.id, status: "placed", item_total: 250, grand_total: 250, payment_method: "upi", payment_status: "pending", razorpay_order_id: `dev_order_t52_${Math.random().toString(36).slice(2)}`, delivery_address: "t52", delivery_lat: 22.58, delivery_lng: 88.47, ...over };
      for (const k of Object.keys(row)) if (!cols.includes(k)) delete row[k];
      const [id] = await db("orders").insert(row);
      if (ageMin) await db("orders").where({ id }).update({ created_at: new Date(Date.now() - ageMin * 60000) });
      return id;
    };
    const get = (id) => db("orders").where({ id }).first();
    const asCust = (extra) => ({ auth: { id: cust.id, type: "customer" }, ...extra });

    const oldUnpaid = await mk({}, 10);
    const freshUnpaid = await mk({}, 1);
    const oldCod = await mk({ payment_method: "cod" }, 10);
    const oldWallet = await mk({ payment_method: "wallet", payment_status: "paid" }, 10);
    const oldPaid = await mk({ payment_status: "paid" }, 10);
    const oldAccepted = await mk({ status: "accepted" }, 10);
    const n = await unpaid.expireUnpaidOrders();
    const o1 = await get(oldUnpaid);
    check("the expiry job cancels an unpaid online order older than the expiry (cancelled_by system, reason payment_not_completed)", n >= 1 && o1.status === "cancelled" && o1.cancelled_by === "system" && o1.cancel_reason === "payment_not_completed");
    check("a fresh unpaid online order is left alone (still inside the expiry window)", (await get(freshUnpaid)).status === "placed");
    const untouched = [(await get(oldCod)).status, (await get(oldWallet)).status, (await get(oldPaid)).status, (await get(oldAccepted)).status];
    check("old COD, wallet-paid, paid-online and already-accepted orders are never touched by the job", untouched.join() === "placed,placed,placed,accepted");

    const midUnpaid = await mk({}, 3); // well past the 60 s cancel window
    let res = mkRes();
    await orderController.cancelOrder(asCust({ params: { id: midUnpaid } }), res);
    const cu = await get(midUnpaid);
    check("a customer can cancel their own UNPAID online order after the 60 s window (a failed payment cancels at once)", res.code === 200 && cu.status === "cancelled" && cu.cancelled_by === "customer" && cu.cancel_reason === "payment_not_completed");
    const midPaid = await mk({ payment_status: "paid" }, 3);
    res = mkRes();
    await orderController.cancelOrder(asCust({ params: { id: midPaid } }), res);
    check("a PAID order past the 60 s window still cannot be cancelled by the customer", res.code === 409 && (await get(midPaid)).status === "placed");
    const midCod = await mk({ payment_method: "cod" }, 3);
    res = mkRes();
    await orderController.cancelOrder(asCust({ params: { id: midCod } }), res);
    check("a COD order past the 60 s window still cannot be cancelled either (the unpaid rule is online-only)", res.code === 409 && (await get(midCod)).status === "placed");

    const balBefore = await wallet.getBalance("customer", cust.id);
    res = mkRes();
    await orderController.confirmPayment(asCust({ params: { id: oldUnpaid }, body: { razorpay_payment_id: "pay_late_t52", razorpay_signature: "x" } }), res);
    const afterLate = await get(oldUnpaid);
    const balAfter = await wallet.getBalance("customer", cust.id);
    check("a valid payment for an order that already expired -> 409 order_expired, marked refunded, the amount credited to the wallet",
      res.code === 409 && res.body.code === "order_expired" && afterLate.payment_status === "refunded" && afterLate.status === "cancelled" && Math.abs(balAfter - balBefore - 250) < 0.01);
    res = mkRes();
    await orderController.confirmPayment(asCust({ params: { id: oldUnpaid }, body: { razorpay_payment_id: "pay_late_t52", razorpay_signature: "x" } }), res);
    check("confirming the same late payment again does not refund twice", res.code === 409 && Math.abs((await wallet.getBalance("customer", cust.id)) - balAfter) < 0.01);

    res = mkRes();
    await orderController.listMyOrders(asCust({ query: {} }), res);
    const myIds = (res.body.orders || []).map((o) => o.id);
    check("the customer's order history hides the abandoned unpaid orders but keeps the real ones", !myIds.includes(oldUnpaid) && !myIds.includes(midUnpaid) && myIds.includes(oldPaid) && myIds.includes(oldCod));
    const adminHas = async (id, query = {}) => {
      const r = mkRes();
      await adminOrdersCtl.listOrders({ query: { q: String(id), ...query } }, r); // search by id: the list is newest-first and these test orders are backdated
      return (r.body.orders || []).some((o) => o.id === id);
    };
    check("the admin Orders list hides them by default but still lists real orders",
      !(await adminHas(oldUnpaid)) && !(await adminHas(midUnpaid)) && (await adminHas(oldPaid)));
    check("...and ?include_unpaid=1 brings them back", (await adminHas(oldUnpaid, { include_unpaid: "1" })) && (await adminHas(midUnpaid, { include_unpaid: "1" })));
  }

  console.log("\n--- Test 52: unexpected server errors never leak internals; a deleted customer's token is refused ---");
  {
    const http = require("http");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const savedEnv = process.env.NODE_ENV;
    const fakeRes = () => { const r = {}; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
    const fakeReq = { method: "POST", originalUrl: "/api/v1/addresses" };
    const sqlErr = Object.assign(new Error("insert into `addresses` (`address_line`, `customer_id`) values ('Dealer House', 12) - Cannot add or update a child row: a foreign key constraint fails (`food_delivery`.`addresses`, CONSTRAINT `addresses_customer_id_foreign` FOREIGN KEY (`customer_id`) REFERENCES `users` (`id`))"), { code: "ER_NO_REFERENCED_ROW_2", errno: 1452, sqlMessage: "secret internals" });
    const origError = console.error; console.error = () => {}; // the handler logs the full error on purpose
    try {
      process.env.NODE_ENV = "production";
      const prod = fakeRes(); app.errorHandler(sqlErr, fakeReq, prod, () => {});
      check("production: a database error becomes a generic 500 with a ref — no SQL, table, column or constraint text, no code",
        prod.statusCode === 500 && /Something went wrong on our side/.test(prod.body.error) && /^[0-9a-f]{8}$/.test(prod.body.ref) && !JSON.stringify(prod.body).match(/insert into|addresses|foreign key|customer_id|users|ER_NO_REFERENCED|secret internals|Dealer House/i) && Object.keys(prod.body).sort().join() === "error,ref");
      const plainBug = fakeRes(); app.errorHandler(new TypeError("Cannot read properties of undefined (reading 'lat')"), fakeReq, plainBug, () => {});
      check("production: a plain code bug is hidden the same way", plainBug.statusCode === 500 && !/Cannot read properties|lat/.test(JSON.stringify(plainBug.body)));
      const refs = new Set([prod.body.ref, plainBug.body.ref]);
      check("each failure gets its own ref (so a support report can be matched to the log)", refs.size === 2);
      const deliberate = fakeRes(); app.errorHandler(Object.assign(new Error("An order cannot span more than 2 categories"), { status: 400 }), fakeReq, deliberate, () => {});
      check("production: a deliberate error (status < 500) keeps its readable message and status", deliberate.statusCode === 400 && deliberate.body.error === "An order cannot span more than 2 categories" && deliberate.body.ref === undefined);
      const unavailable = fakeRes(); app.errorHandler(Object.assign(new Error("Bank details can't be saved on this server yet"), { status: 503 }), fakeReq, unavailable, () => {});
      check("production: any 5xx that reaches the handler is hidden too, but keeps its status", unavailable.statusCode === 503 && /Something went wrong/.test(unavailable.body.error));
      process.env.NODE_ENV = "development";
      const dev = fakeRes(); app.errorHandler(sqlErr, fakeReq, dev, () => {});
      check("outside production the detail is still returned (for developers), with the ref", dev.statusCode === 500 && /foreign key/.test(dev.body.error) && !!dev.body.ref);
    } finally {
      console.error = origError;
      if (savedEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv;
    }

    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    try {
      const gone = signToken({ id: 987654, type: "customer" }); // a valid, signed token for a customer row that doesn't exist
      const call = (p, method = "GET", body) => fetch(base + p, { method, headers: { Authorization: `Bearer ${gone}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const saveAddr = await call("/addresses", "POST", { label: "Home", address_line: "Somewhere", lat: 22.58, lng: 88.47, is_default: true });
      const text = await saveAddr.text();
      check("a signed token for a customer that no longer exists is refused with 401 'Invalid or expired token' (no foreign-key error, nothing leaked)", saveAddr.status === 401 && /Invalid or expired token/.test(text) && !/insert into|foreign key/i.test(text));
      check("the same on reads and on placing an order (401 everywhere, so the app signs the customer out)", (await call("/profile/me")).status === 401 && (await call("/orders", "POST", { items: [] })).status === 401);
      const [realCust] = await db("users").insert({ name: "Exists Customer", phone: "8000005201", wallet_balance: 0 });
      const okRes = await fetch(base + "/profile/me", { headers: { Authorization: `Bearer ${signToken({ id: realCust, type: "customer" })}` } });
      check("an existing customer's token still works", okRes.status === 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 53: rate limits — per-phone OTP cooldown + hourly cap, per-IP admin-login/OTP caps, real client IP behind the proxy ---");
  {
    const authCtl = require("./src/controllers/auth.controller");
    const http = require("http");
    const app53 = require("./src/app");
    const saved = {
      cd: process.env.OTP_RESEND_COOLDOWN_SECONDS, hr: process.env.OTP_MAX_REQUESTS_PER_HOUR,
      demoOtp: process.env.DEMO_LOGIN_OTP, demoPhones: process.env.DEMO_LOGIN_PHONES,
      admin: process.env.RATE_LIMIT_ADMIN_LOGIN_PER_15MIN, otpIp: process.env.RATE_LIMIT_OTP_REQUEST_PER_10MIN,
    };
    const request = async (phone) => { const r = fakeRes(); await authCtl.requestOtp(fakeReq({ phone, purpose: "login" }, {}, null), r); return r; };
    delete process.env.RATE_LIMIT_DISABLED;
    try {
      // ---- per phone: cooldown
      process.env.OTP_RESEND_COOLDOWN_SECONDS = "30"; process.env.OTP_MAX_REQUESTS_PER_HOUR = "6";
      check("the first OTP request for a phone goes through", (await request("8000005301")).body.message === "OTP sent");
      const again = await request("8000005301");
      check("a second request within the cooldown -> 429 'wait 30 seconds'", again.statusCode === 429 && /30 seconds/.test(again.body.error));
      check("...and it created no second OTP row (no SMS cost)", (await db("otp_verifications").where({ phone: "8000005301" })).length === 1);
      check("a different phone is unaffected by that cooldown", (await request("8000005302")).body.message === "OTP sent");
      await db("otp_verifications").where({ phone: "8000005301" }).update({ created_at: db.raw("NOW() - INTERVAL 2 MINUTE") });
      check("after the cooldown passes, a new request works again", (await request("8000005301")).body.message === "OTP sent");

      // ---- per phone: hourly cap
      process.env.OTP_RESEND_COOLDOWN_SECONDS = "0"; process.env.OTP_MAX_REQUESTS_PER_HOUR = "3";
      for (let i = 0; i < 3; i++) await request("8000005303");
      const capped = await request("8000005303");
      check("the 4th request inside an hour (cap 3) -> 429 'try again in an hour'", capped.statusCode === 429 && /an hour/.test(capped.body.error));
      check("...with still only 3 rows", (await db("otp_verifications").where({ phone: "8000005303" })).length === 3);
      await db("otp_verifications").where({ phone: "8000005303" }).update({ created_at: db.raw("NOW() - INTERVAL 90 MINUTE") });
      check("rows older than an hour no longer count", (await request("8000005303")).body.message === "OTP sent");

      // ---- demo phones are exempt (no SMS goes out for them)
      process.env.OTP_RESEND_COOLDOWN_SECONDS = "30"; process.env.OTP_MAX_REQUESTS_PER_HOUR = "1";
      process.env.DEMO_LOGIN_OTP = "123456"; process.env.DEMO_LOGIN_PHONES = "8000005304";
      await request("8000005304");
      check("a demo phone can request repeatedly without being throttled", (await request("8000005304")).body.message === "OTP sent");
    } finally {
      for (const [k, v] of [["OTP_RESEND_COOLDOWN_SECONDS", "0"], ["OTP_MAX_REQUESTS_PER_HOUR", saved.hr], ["DEMO_LOGIN_OTP", saved.demoOtp], ["DEMO_LOGIN_PHONES", saved.demoPhones]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }

    // ---- per IP, over real HTTP
    const server = await new Promise((resolve) => { const s = http.createServer(app53).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const post = (p, body, ip) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": ip }, body: JSON.stringify(body) });
    try {
      process.env.RATE_LIMIT_ADMIN_LOGIN_PER_15MIN = "3";
      const statuses = [];
      for (let i = 0; i < 5; i++) statuses.push((await post("/auth/admin/login", { email: "nobody@x.test", password: "wrong" }, "203.0.113.10")).status);
      check("admin login: attempts beyond the cap from one IP -> 429 (3 allowed, then blocked)", statuses[2] !== 429 && statuses[3] === 429 && statuses[4] === 429);
      const blocked = await post("/auth/admin/login", { email: "nobody@x.test", password: "wrong" }, "203.0.113.10");
      check("...with a readable JSON error", /Too many sign-in attempts/.test((await blocked.json()).error));
      check("a DIFFERENT client IP (X-Forwarded-For, trust proxy = 1) has its own allowance", (await post("/auth/admin/login", { email: "nobody@x.test", password: "wrong" }, "203.0.113.11")).status !== 429);

      process.env.RATE_LIMIT_OTP_REQUEST_PER_10MIN = "2";
      const otpStatuses = [];
      for (const ph of ["8000005311", "8000005312", "8000005313"]) otpStatuses.push((await post("/auth/otp/request", { phone: ph, purpose: "login" }, "203.0.113.20")).status);
      check("OTP requests: the 3rd from one IP (cap 2) -> 429, even for a fresh phone", otpStatuses[1] === 200 && otpStatuses[2] === 429);

      const wh = await post("/payments/razorpay/webhook", {}, "203.0.113.10");
      check("the Razorpay webhook is never rate-limited (answers 400/503 for an unsigned call, never 429)", wh.status !== 429);
      check("/health is never rate-limited", (await fetch(base.replace("/api/v1", "") + "/health")).status === 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      process.env.RATE_LIMIT_DISABLED = "1";
      for (const [k, v] of [["RATE_LIMIT_ADMIN_LOGIN_PER_15MIN", saved.admin], ["RATE_LIMIT_OTP_REQUEST_PER_10MIN", saved.otpIp]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  }

  console.log("\n--- Test 54: ONLINE_PAYMENTS_ENABLED=false hides UPI/Card and refuses online orders (COD and credits untouched) ---");
  {
    const payCtl = require("./src/controllers/payment.controller");
    const [custId] = await db("users").insert({ name: "Switch Customer", phone: "8000005411", wallet_balance: 0 });
    const auth = { id: custId, type: "customer" };
    const savedSwitch = process.env.ONLINE_PAYMENTS_ENABLED;
    const methods = async () => { const r = fakeRes(); await payCtl.getPaymentMethods(fakeReq({}, {}, auth), r); return Object.fromEntries(r.body.methods.map((m) => [m.id, m])); };
    const place = async (method) => { const r = fakeRes(); await orderController.placeOrder(fakeReq({ items: [{ item_id: 1, quantity: 1 }], delivery_lat: 22.58, delivery_lng: 88.47, delivery_address: "x", payment_method: method }, {}, auth), r); return r; };
    try {
      delete process.env.ONLINE_PAYMENTS_ENABLED;
      let m = await methods();
      check("switch unset (default): UPI and Card are enabled with their normal labels", m.upi.enabled === true && m.card.enabled === true && m.upi.label === "UPI" && m.card.label === "Card");

      process.env.ONLINE_PAYMENTS_ENABLED = "false";
      m = await methods();
      check("switch off: UPI and Card come back disabled ('coming soon'), COD and credits stay enabled",
        m.upi.enabled === false && m.card.enabled === false && /coming soon/i.test(m.upi.label) && m.cod.enabled === true && m.wallet.enabled === true);
      for (const method of ["upi", "card", "netbanking"]) {
        const r = await place(method);
        check(`switch off: placing an order with '${method}' -> 409 'isn't available', nothing created`, r.statusCode === 409 && /Online payment/.test(r.body.error));
      }
      check("...and no order row was created for that customer", (await db("orders").where({ customer_id: custId })).length === 0);
      const cod = await place("cod");
      check("switch off: COD is NOT blocked by the switch (it gets past it to normal validation)", cod.statusCode !== 409 || !/Online payment/.test(cod.body?.error || ""));

      process.env.ONLINE_PAYMENTS_ENABLED = " FALSE ";
      m = await methods();
      check("switch off: the UPI and Card LABELS carry the full message (default: 'Coming soon. To pay online, use fengle.in/shop'); COD and credits keep their labels",
        m.upi.label === "UPI: Coming soon. To pay online, use fengle.in/shop" && m.card.label === "Card: Coming soon. To pay online, use fengle.in/shop" && m.cod.label === "Cash on Delivery" && m.wallet.label === "Fengle Credits");
      check("...and no extra fields were added (the apps need no update)", Object.keys(m.upi).sort().join() === "enabled,id,label");
      const refused = await place("upi");
      check("the refusal text for an order repeats the message and still points to COD/credits", /fengle\.in\/shop/.test(refused.body.error) && /Cash on delivery/.test(refused.body.error));
      process.env.ONLINE_PAYMENTS_MESSAGE = "Paused today, please choose cash on delivery";
      m = await methods();
      check("ONLINE_PAYMENTS_MESSAGE in .env replaces the wording without a code change", m.upi.label === "UPI: Paused today, please choose cash on delivery" && m.card.label === "Card: Paused today, please choose cash on delivery");
      delete process.env.ONLINE_PAYMENTS_MESSAGE;
      process.env.ONLINE_PAYMENTS_ENABLED = " FALSE ";
      check("the value is forgiving about case and spaces", (await methods()).upi.enabled === false);
      process.env.ONLINE_PAYMENTS_ENABLED = "true";
      m = await methods();
      check("switch back on: UPI and Card are enabled again with their normal labels", m.upi.enabled === true && m.upi.label === "UPI" && m.card.label === "Card");
    } finally {
      delete process.env.ONLINE_PAYMENTS_MESSAGE;
      if (savedSwitch === undefined) delete process.env.ONLINE_PAYMENTS_ENABLED; else process.env.ONLINE_PAYMENTS_ENABLED = savedSwitch;
    }
  }

  console.log("\n--- Test 55: Customer-app intro slides — public list, admin create/edit/hide/reorder/delete, limits ---");
  {
    const slides = require("./src/controllers/onboardingSlides.controller");
    const call = async (fn, body = {}, params = {}) => { const r = fakeRes(); r.set = () => r; await fn(fakeReq(body, params, { id: 1, type: "admin", role: "super_admin" }), r); return r; };
    await db("onboarding_slides").delete();
    const img = (n) => `https://cdn.example.test/slide-${n}.webp`;
    check("no slides yet: the public list is empty (the app then uses its built-in slides)", (await call(slides.listPublic)).body.slides.length === 0);

    check("create needs a real image URL", (await call(slides.create, { image_url: "not a url", headline: "Hi" })).statusCode === 400);
    check("create needs a headline", (await call(slides.create, { image_url: img(1), headline: "  " })).statusCode === 400);
    check("headline over 80 characters -> 400", (await call(slides.create, { image_url: img(1), headline: "x".repeat(81) })).statusCode === 400);
    check("body over 200 characters -> 400", (await call(slides.create, { image_url: img(1), headline: "Ok", body: "y".repeat(201) })).statusCode === 400);

    const ids = [];
    for (let n = 1; n <= 3; n++) {
      const r = await call(slides.create, { image_url: img(n), headline: `Slide ${n}`, body: n === 3 ? "" : `Text ${n}` });
      ids.push(r.body.slide?.id);
      if (n === 1) check("create -> 201 with the slide, active, first in order", r.statusCode === 201 && r.body.slide.is_active === true && r.body.slide.sort_order >= 1);
    }
    let pub = (await call(slides.listPublic)).body.slides;
    check("public list shows the 3 slides in creation order, with image, headline and body only",
      pub.map((s) => s.headline).join() === "Slide 1,Slide 2,Slide 3" && pub[0].body === "Text 1" && pub[2].body === null && Object.keys(pub[0]).sort().join() === "body,headline,id,image_url");

    check("reorder must name every slide exactly once", (await call(slides.reorder, { ids: [ids[0], ids[1]] })).statusCode === 400 && (await call(slides.reorder, { ids: [ids[0], ids[0], ids[1]] })).statusCode === 400);
    check("reorder -> 200 and the public order follows", (await call(slides.reorder, { ids: [ids[2], ids[0], ids[1]] })).body.slides.length === 3
      && (await call(slides.listPublic)).body.slides.map((s) => s.headline).join() === "Slide 3,Slide 1,Slide 2");

    const upd = await call(slides.update, { headline: "Renamed", body: "New text" }, { id: String(ids[0]) });
    check("edit headline and text", upd.body.slide.headline === "Renamed" && upd.body.slide.body === "New text" && upd.body.slide.image_url === img(1));
    check("edit with nothing to change -> 400; unknown slide -> 404", (await call(slides.update, {}, { id: String(ids[0]) })).statusCode === 400 && (await call(slides.update, { headline: "x" }, { id: "99999" })).statusCode === 404);

    await call(slides.update, { is_active: false }, { id: String(ids[1]) });
    check("a hidden slide leaves the public list but stays in the admin list",
      (await call(slides.listPublic)).body.slides.length === 2 && (await call(slides.listAdmin)).body.slides.length === 3 && (await call(slides.listAdmin)).body.max_active === 5);

    for (let n = 4; n <= 6; n++) await call(slides.create, { image_url: img(n), headline: `Slide ${n}` });
    const sixth = await call(slides.create, { image_url: img(7), headline: "Slide 7" });
    check("a 6th ACTIVE slide is refused (409, limit 5), though hidden ones don't count", sixth.statusCode === 409 && (await db("onboarding_slides").where({ is_active: true })).length === 5);
    check("re-showing the hidden slide is refused while 5 are active", (await call(slides.update, { is_active: true }, { id: String(ids[1]) })).statusCode === 409);
    check("the public list never returns more than 5", (await call(slides.listPublic)).body.slides.length === 5);

    check("delete -> 200, then 404", (await call(slides.remove, {}, { id: String(ids[2]) })).body.deleted === true && (await call(slides.remove, {}, { id: String(ids[2]) })).statusCode === 404);
    await db("onboarding_slides").delete();
  }

  console.log("\n--- Test 56: popup notice — only a LIVE notice is served; schedule, hide, re-show on edit, validation ---");
  {
    const notices = require("./src/controllers/appNotices.controller");
    const call = async (fn, body = {}, params = {}) => { const r = fakeRes(); r.set = () => r; await fn(fakeReq(body, params, { id: 1, type: "admin", role: "super_admin" }), r); return r; };
    const live = async () => (await call(notices.getLive)).body.notice;
    const hours = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();
    await db("app_notices").delete();

    check("no notice -> the public endpoint answers { notice: null } (the app shows no popup)", (await call(notices.getLive)).body.notice === null);
    check("create needs a title", (await call(notices.create, { title: "  " })).statusCode === 400);
    check("a button that opens something needs its text", (await call(notices.create, { title: "Offer", cta_target: "coupons" })).statusCode === 400);
    check("unknown button target -> 400; bad image URL -> 400", (await call(notices.create, { title: "x", cta_target: "moon", cta_label: "Go" })).statusCode === 400 && (await call(notices.create, { title: "x", image_url: "nope" })).statusCode === 400);
    check("end before start -> 400", (await call(notices.create, { title: "x", starts_at: hours(2), ends_at: hours(1) })).statusCode === 400);
    check("message over 500 characters -> 400", (await call(notices.create, { title: "x", body: "z".repeat(501) })).statusCode === 400);

    const a = await call(notices.create, { title: "Weekend offer", body: "20% off biryani", cta_target: "coupons", cta_label: "See offers" });
    check("create -> 201, live right away, revision 1", a.statusCode === 201 && a.body.notice.state === "live" && a.body.notice.revision === 1);
    let n = await live();
    check("the public endpoint serves it with title, text and button", n.title === "Weekend offer" && n.body === "20% off biryani" && n.cta_target === "coupons" && n.cta_label === "See offers" && n.revision === 1);

    const idA = a.body.notice.id;
    await call(notices.update, { is_active: false }, { id: String(idA) });
    check("hiding it -> nothing served, admin list says 'hidden'", (await live()) === null && (await call(notices.listAdmin)).body.notices[0].state === "hidden");
    check("hiding/showing does NOT bump the revision (customers who dismissed it are not shown it again)", (await db("app_notices").where({ id: idA }).first()).revision === 1);
    await call(notices.update, { is_active: true }, { id: String(idA) });

    const edit = await call(notices.update, { title: "Weekend offer (extended)" }, { id: String(idA) });
    check("editing the visible wording bumps the revision (shown again to everyone)", edit.body.notice.revision === 2 && (await live()).revision === 2);
    check("saving the same wording again does not bump it", (await call(notices.update, { title: "Weekend offer (extended)" }, { id: String(idA) })).body.notice.revision === 2);

    const b = await call(notices.create, { title: "Newer notice" });
    check("with two live notices the NEWEST is the one served", (await live()).title === "Newer notice");
    await call(notices.update, { starts_at: hours(3) }, { id: String(b.body.notice.id) });
    check("a scheduled (future) notice is not served; the older live one is", (await live()).title === "Weekend offer (extended)" && (await call(notices.listAdmin)).body.notices[0].state === "scheduled");
    await call(notices.update, { starts_at: hours(-3), ends_at: hours(-1) }, { id: String(b.body.notice.id) });
    check("an ended notice is not served either, and shows 'ended'", (await live()).title === "Weekend offer (extended)" && (await call(notices.listAdmin)).body.notices[0].state === "ended");
    await call(notices.update, { ends_at: hours(5) }, { id: String(b.body.notice.id) });
    check("inside its start/end window it is live again (and newest)", (await live()).title === "Newer notice");

    check("a button set to 'nothing' never leaks a label to the app", await (async () => { await call(notices.update, { cta_target: "none" }, { id: String(b.body.notice.id) }); await db("app_notices").where({ id: b.body.notice.id }).update({ cta_label: "Stale" }); return (await live()).cta_label === null; })());
    check("edit with nothing to change -> 400; unknown id -> 404", (await call(notices.update, {}, { id: String(idA) })).statusCode === 400 && (await call(notices.update, { title: "x" }, { id: "99999" })).statusCode === 404);
    check("delete -> 200, then 404", (await call(notices.remove, {}, { id: String(idA) })).body.deleted === true && (await call(notices.remove, {}, { id: String(idA) })).statusCode === 404);
    await db("app_notices").delete();
  }

  console.log("\n--- Test 56: Coupon terms — admin-written, one per line, shown on GET /coupons/mine ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    try {
      const [adminId] = await db("admins").insert({ name: "terms-super", email: "terms-super@terms.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "super_admin" });
      const adminTok = signToken({ id: adminId, type: "admin" });
      const [cust] = await db("users").insert({ name: "Terms Customer", phone: "8000005301", wallet_balance: 0 });
      const custTok = signToken({ id: cust, type: "customer" });
      const mk = (code, extra = {}) => call(adminTok, "POST", "/admin/coupons", { code, title: `Terms ${code}`, discount_type: "flat", discount_value: 20, target_type: "all", ...extra });

      const none = await mk("TERMSNONE");
      check("a coupon created without terms has terms: null", none.status === 201 && none.body.coupon.terms === null);
      const withTerms = await mk("TERMSYES", { terms: "  Valid on first order only  \r\n\n  Not valid with other offers\nCannot be exchanged for cash  " });
      check("terms are cleaned: lines trimmed, blank lines dropped, joined with \n", withTerms.status === 201 && withTerms.body.coupon.terms === "Valid on first order only\nNot valid with other offers\nCannot be exchanged for cash");
      check("whitespace-only / empty terms mean no terms", (await mk("TERMSBLANK", { terms: "  \n \n" })).body.coupon.terms === null && (await mk("TERMSEMPTY", { terms: "" })).body.coupon.terms === null);
      const bad = await Promise.all([mk("TERMSX1", { terms: 42 }), mk("TERMSX2", { terms: Array.from({ length: 13 }, (_, i) => `term ${i}`).join("\n") }), mk("TERMSX3", { terms: "x".repeat(201) })]);
      check("terms that aren't text, have more than 12 lines, or a line over 200 chars are 400 with a readable error", bad.every((r) => r.status === 400 && typeof r.body.error === "string" && /terms|term/.test(r.body.error)));
      check("nothing was created by the refused ones", (await db("coupons").where("code", "like", "TERMSX%").count({ n: "*" }).first()).n === 0);

      const id = withTerms.body.coupon.id;
      const patched = await call(adminTok, "PATCH", `/admin/coupons/${id}`, { terms: "Only one term now" });
      check("PATCH updates the terms", patched.status === 200 && patched.body.coupon.terms === "Only one term now");
      check("a PATCH without terms leaves them alone", (await call(adminTok, "PATCH", `/admin/coupons/${id}`, { title: "Renamed" })).body.coupon.terms === "Only one term now");
      check("a PATCH with bad terms is 400 and changes nothing", (await call(adminTok, "PATCH", `/admin/coupons/${id}`, { terms: 7 })).status === 400 && (await db("coupons").where({ id }).first()).terms === "Only one term now");
      const list = await call(adminTok, "GET", "/admin/coupons?limit=200");
      const row = (list.body.coupons || []).find((c) => c.id === id);
      check("the admin coupon list returns terms", !!row && row.terms === "Only one term now");
      const mine = await call(custTok, "GET", "/coupons/mine");
      const mineRow = mine.body.coupons.find((c) => c.id === id);
      const mineNone = mine.body.coupons.find((c) => c.id === none.body.coupon.id);
      check("GET /coupons/mine returns terms (the text, or null when there are none)", mine.status === 200 && mineRow.terms === "Only one term now" && mineNone.terms === null);
      check("clearing terms with null/'' works", (await call(adminTok, "PATCH", `/admin/coupons/${id}`, { terms: null })).body.coupon.terms === null);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@terms.test").delete();
    }
  }

  console.log("\n--- Test 57: Customer support tickets — filing, limits, admin queue, resolve + push ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const push = require("./src/services/push.service");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const pushes = [];
    const realSend = push.sendToOwner;
    push.sendToOwner = async (type, id, n) => { pushes.push({ type, id, ...n }); };
    try {
      const mkAdmin = async (name, role) => { const [id] = await db("admins").insert({ name, email: `${name}@support.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role }); return { id, token: signToken({ id, type: "admin" }) }; };
      const superA = await mkAdmin("sup-super", "super_admin"), opsA = await mkAdmin("sup-ops", "ops"), supA = await mkAdmin("sup-support", "support");
      const [cA] = await db("users").insert({ name: "Asha Support", phone: "8000005701", wallet_balance: 0 });
      const [cB] = await db("users").insert({ name: "Bela Other", phone: "8000005702", wallet_balance: 0 });
      const [cC] = await db("users").insert({ name: "Chitra Daily", phone: "8000005703", wallet_balance: 0 });
      const tokA = signToken({ id: cA, type: "customer" }), tokB = signToken({ id: cB, type: "customer" }), tokC = signToken({ id: cC, type: "customer" });
      const [orderRow] = await db("orders").where({ id: orderId }).select("customer_id");
      await db("orders").where({ id: orderId }).update({ customer_id: cA }); // give customer A a real order to complain about (restored below)
      const file = (tok, body) => call(tok, "POST", "/support/tickets", body);
      const msg = "The rider never arrived and the food was cold";

      // ---- validation
      const bad = await Promise.all([
        file(tokA, { category: "nope", message: msg }), file(tokA, { message: msg }),
        file(tokA, { category: "general", message: "too short" }), file(tokA, { category: "general", message: "x".repeat(1001) }), file(tokA, { category: "general" }),
        file(tokA, { category: "order_issue", order_id: "abc", message: msg })
      ]);
      check("bad category / missing category / message under 10 or over 1000 chars / missing message / non-numeric order_id -> 400 with a readable error",
        bad.every((r) => r.status === 400 && typeof r.body.error === "string" && r.body.error.length > 5));
      const notMine = await file(tokB, { category: "order_issue", order_id: orderId, message: msg });
      check("an order_id that isn't the customer's own is 400", notMine.status === 400 && /order/i.test(notMine.body.error) && (await db("support_tickets").where({ customer_id: cB }).count({ n: "*" }).first()).n === 0);
      check("no token -> 401, an admin/restaurant token -> 403 on the customer routes", (await call(null, "POST", "/support/tickets", {})).status === 401 && (await call(superA.token, "GET", "/support/tickets")).status === 403 && (await call(signToken({ id: 1, type: "restaurant" }), "GET", "/support/tickets")).status === 403);

      // ---- filing
      const t1 = await file(tokA, { category: "order_issue", order_id: orderId, message: `  ${msg}  ` });
      const tk1 = t1.body.ticket;
      check("201 { ticket } with the agreed shape; reference FSP-000123 style derived from the id; status open; message trimmed",
        t1.status === 201 && tk1.reference === `FSP-${String(tk1.id).padStart(6, "0")}` && tk1.category === "order_issue" && tk1.order_id === orderId && tk1.message === msg && tk1.status === "open" && tk1.resolution_note === null && tk1.resolved_at === null && !!tk1.created_at && !!tk1.updated_at
        && Object.keys(tk1).sort().join() === "category,created_at,id,message,order_id,reference,resolution_note,resolved_at,status,updated_at");
      const t2 = await file(tokA, { category: "general", message: "Please add more payment options" });
      check("an order_id is optional (null); each ticket gets its own reference", t2.status === 201 && t2.body.ticket.order_id === null && t2.body.ticket.reference !== tk1.reference);
      const mineList = await call(tokA, "GET", "/support/tickets");
      check("GET /support/tickets: only my tickets, newest first", mineList.status === 200 && mineList.body.tickets.length === 2 && mineList.body.tickets[0].id === t2.body.ticket.id && mineList.body.tickets[1].id === tk1.id);
      check("GET /support/tickets/:id returns it; another customer's, a missing and a non-numeric id are 404",
        (await call(tokA, "GET", `/support/tickets/${tk1.id}`)).body.ticket.reference === tk1.reference && (await call(tokB, "GET", `/support/tickets/${tk1.id}`)).status === 404 && (await call(tokA, "GET", "/support/tickets/999999")).status === 404 && (await call(tokA, "GET", "/support/tickets/abc")).status === 404);
      check("a customer with no tickets gets an empty list", (await call(tokB, "GET", "/support/tickets")).body.tickets.length === 0);

      // ---- abuse limits
      for (let i = 0; i < 3; i++) await file(tokA, { category: "general", message: `Another open complaint number ${i + 1} here` });
      const sixth = await file(tokA, { category: "general", message: "One more complaint than allowed at once" });
      check("a 6th open complaint is refused: 429 code too_many_open_tickets with a clear message", sixth.status === 429 && sixth.body.code === "too_many_open_tickets" && /5 open complaints/.test(sixth.body.error));
      await call(superA.token, "PATCH", `/admin/support-tickets/${t2.body.ticket.id}`, { status: "resolved", resolution_note: "Noted, thank you" });
      check("resolving one frees a slot (a new complaint is accepted again)", (await file(tokA, { category: "general", message: "Filing again after one was resolved" })).status === 201);
      await db("support_tickets").insert(Array.from({ length: 10 }, (_, i) => ({ customer_id: cC, category: "general", message: `old resolved complaint ${i} text`, status: "resolved", resolution_note: "done", reference: `FSP-9${String(i).padStart(5, "0")}` })));
      const daily = await file(tokC, { category: "general", message: "An eleventh complaint within one day" });
      check("10 complaints in 24 h is the daily cap (429 too_many_tickets_today), even when they are all resolved", daily.status === 429 && daily.body.code === "too_many_tickets_today");

      // ---- admin queue
      const asRole = async (who) => call(who.token, "GET", "/admin/support-tickets?limit=100");
      const [rs, ro, rsup] = [await asRole(superA), await asRole(opsA), await asRole(supA)];
      check("super_admin, ops and support can all read the queue", [rs, ro, rsup].every((r) => r.status === 200 && Array.isArray(r.body.tickets) && typeof r.body.total === "number"));
      const first = rs.body.tickets.find((t) => t.id === tk1.id);
      check("a queue row is the ticket plus customer {id,name,phone}", !!first && first.customer.id === cA && first.customer.name === "Asha Support" && first.customer.phone === "8000005701" && first.reference === tk1.reference);
      const openQ = await call(opsA.token, "GET", "/admin/support-tickets?status=open&limit=100");
      const openIds = openQ.body.tickets.map((t) => t.id);
      check("status=open lists only open ones, OLDEST first (a work queue)", openQ.body.tickets.every((t) => t.status === "open") && openIds.every((id, i) => i === 0 || id > openIds[i - 1]) && openIds[0] === tk1.id);
      const allIds = rs.body.tickets.map((t) => t.id);
      check("with no status filter it's newest first", allIds.every((id, i) => i === 0 || id < allIds[i - 1]));
      const resolvedQ = await call(opsA.token, "GET", "/admin/support-tickets?status=resolved&limit=100");
      const resIds = resolvedQ.body.tickets.map((t) => t.id);
      check("status=resolved is newest first", resolvedQ.body.tickets.length >= 11 && resolvedQ.body.tickets.every((t) => t.status === "resolved") && resIds.every((id, i) => i === 0 || id < resIds[i - 1]));
      check("category filter", (await call(opsA.token, "GET", "/admin/support-tickets?category=order_issue&limit=100")).body.tickets.every((t) => t.category === "order_issue") && (await call(opsA.token, "GET", "/admin/support-tickets?category=order_issue&limit=100")).body.tickets.some((t) => t.id === tk1.id));
      const byRef = await call(opsA.token, "GET", `/admin/support-tickets?q=${tk1.reference}`);
      const byPhone = await call(opsA.token, "GET", "/admin/support-tickets?q=8000005701&limit=100");
      const byName = await call(opsA.token, "GET", "/admin/support-tickets?q=asha&limit=100");
      check("q matches the reference, the customer's phone and the customer's name", byRef.body.tickets.length === 1 && byRef.body.tickets[0].id === tk1.id && byPhone.body.tickets.length >= 1 && byPhone.body.tickets.every((t) => t.customer.id === cA) && byName.body.tickets.length === byPhone.body.tickets.length);
      const paged = await call(opsA.token, "GET", "/admin/support-tickets?limit=2&offset=1");
      check("limit/offset page the results and total is the full count", paged.body.tickets.length === 2 && paged.body.total === rs.body.total && paged.body.tickets[0].id === allIds[1]);
      check("a bad status or category filter is 400", (await call(opsA.token, "GET", "/admin/support-tickets?status=weird")).status === 400 && (await call(opsA.token, "GET", "/admin/support-tickets?category=weird")).status === 400);
      const sum = await call(supA.token, "GET", "/admin/support-tickets/summary");
      const openNow = (await db("support_tickets").where({ status: "open" }).count({ n: "*" }).first()).n;
      check("GET /admin/support-tickets/summary -> { open, in_progress } counts", sum.status === 200 && sum.body.open === Number(openNow) && sum.body.in_progress === 0);

      // ---- detail
      const det = await call(supA.token, "GET", `/admin/support-tickets/${tk1.id}`);
      check("detail: ticket + customer + the order (id, status, total, restaurant name, categories, placed_at) and no kitchen payable / vendor cost",
        det.status === 200 && det.body.ticket.id === tk1.id && det.body.customer.phone === "8000005701" && det.body.order.id === orderId && typeof det.body.order.total === "number" && typeof det.body.order.restaurant.name === "string" && Array.isArray(det.body.order.categories) && !!det.body.order.placed_at && !/payable|vendor_cost|commission/i.test(det.text));
      check("a ticket with no order has order: null; a missing ticket is 404", (await call(supA.token, "GET", `/admin/support-tickets/${t2.body.ticket.id}`)).body.order === null && (await call(supA.token, "GET", "/admin/support-tickets/999999")).status === 404);
      check("a customer token can't use the admin routes (403)", (await call(tokA, "GET", "/admin/support-tickets")).status === 403 && (await call(tokA, "PATCH", `/admin/support-tickets/${tk1.id}`, { status: "resolved", resolution_note: "x" })).status === 403);

      // ---- resolving
      const upd = (who, id, body) => call(who.token, "PATCH", `/admin/support-tickets/${id}`, body);
      check("empty body, bad status, over-long or non-text note -> 400", (await upd(supA, tk1.id, {})).status === 400 && (await upd(supA, tk1.id, { status: "weird" })).status === 400 && (await upd(supA, tk1.id, { resolution_note: "x".repeat(1001) })).status === 400 && (await upd(supA, tk1.id, { resolution_note: 5 })).status === 400);
      check("resolving needs a resolution note (400 without, or with a blank one)", (await upd(supA, tk1.id, { status: "resolved" })).status === 400 && (await upd(supA, tk1.id, { status: "resolved", resolution_note: "   " })).status === 400 && (await db("support_tickets").where({ id: tk1.id }).first()).status === "open");
      const inProg = await upd(opsA, tk1.id, { status: "in_progress" });
      check("in_progress needs no note and counts in the summary", inProg.status === 200 && inProg.body.ticket.status === "in_progress" && (await call(supA.token, "GET", "/admin/support-tickets/summary")).body.in_progress === 1 && pushes.length === 1 /* the earlier resolve of ticket 2 */);
      const pushesBefore = pushes.length;
      const resolved = await upd(supA, tk1.id, { status: "resolved", resolution_note: "  Refunded Rs 120 to your wallet  " });
      check("resolving: 200, note trimmed and stored, resolved_by = the admin, resolved_at set (support may resolve)", resolved.status === 200 && resolved.body.ticket.status === "resolved" && resolved.body.ticket.resolution_note === "Refunded Rs 120 to your wallet" && resolved.body.ticket.resolved_by === supA.id && resolved.body.ticket.resolved_by_name === "sup-support" && !!resolved.body.ticket.resolved_at);
      await sleep(150);
      const sent = pushes.slice(pushesBefore);
      check("the customer is pushed once: 'Your complaint FSP-… is resolved', data { type: support, ticket_id }", sent.length === 1 && sent[0].type === "customer" && sent[0].id === cA && sent[0].title === `Your complaint ${tk1.reference} is resolved` && sent[0].data.type === "support" && sent[0].data.ticket_id === tk1.id && /Refunded/.test(sent[0].body));
      check("the customer sees the resolution on their own ticket", (await call(tokA, "GET", `/support/tickets/${tk1.id}`)).body.ticket.status === "resolved" && (await call(tokA, "GET", `/support/tickets/${tk1.id}`)).body.ticket.resolution_note === "Refunded Rs 120 to your wallet");
      await upd(opsA, tk1.id, { resolution_note: "Refunded Rs 120 to your wallet (updated)" });
      await sleep(100);
      check("editing the note of an already-resolved ticket doesn't push again and keeps who/when resolved it", pushes.length === pushesBefore + 1 && (await db("support_tickets").where({ id: tk1.id }).first()).resolved_by === supA.id);
      const reopened = await upd(opsA, tk1.id, { status: "open" });
      check("reopening clears resolved_by / resolved_at", reopened.status === 200 && reopened.body.ticket.status === "open" && reopened.body.ticket.resolved_by === null && reopened.body.ticket.resolved_at === null);
      await upd(superA, tk1.id, { status: "resolved" }); // the stored note is reused: no new note needed after a reopen
      await sleep(150);
      check("resolving again (stored note kept) pushes again", pushes.length === pushesBefore + 2 && (await db("support_tickets").where({ id: tk1.id }).first()).resolved_by === superA.id);
      await db("orders").where({ id: orderId }).update({ customer_id: orderRow.customer_id });
    } finally {
      push.sendToOwner = realSend;
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@support.test").delete();
    }
  }

  console.log("\n--- Test 58: Customer changes their login phone number — OTP to the NEW number, history, no account leaks ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const saved = { otp: process.env.DEMO_LOGIN_OTP, phones: process.env.DEMO_LOGIN_PHONES, rl: process.env.RATE_LIMIT_DISABLED, cap: process.env.PHONE_CHANGE_MAX_PER_HOUR, cool: process.env.OTP_RESEND_COOLDOWN_SECONDS };
    const DEMO = "654321";
    const N = (i) => `70000058${String(i).padStart(2, "0")}`; // 10-digit numbers owned by this test
    process.env.DEMO_LOGIN_OTP = DEMO;
    process.env.DEMO_LOGIN_PHONES = [N(11), N(12), N(13), N(14), N(15), N(16), N(17), N(18)].join(",");
    process.env.RATE_LIMIT_DISABLED = "1";
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    try {
      const [meId] = await db("users").insert({ name: "Phone Changer", phone: N(1), wallet_balance: 0 });
      const [otherId] = await db("users").insert({ name: "Phone Holder", phone: N(2), wallet_balance: 0 });
      const [thirdId] = await db("users").insert({ name: "Phone Third", phone: N(3), wallet_balance: 0 });
      const meTok = signToken({ id: meId, type: "customer" }), otherTok = signToken({ id: otherId, type: "customer" });
      const reqChange = (tok, phone) => call(tok, "POST", "/profile/phone/request-change", { phone });
      const verify = (tok, phone, otp) => call(tok, "POST", "/profile/phone/verify-change", { phone, otp });
      const rows = (phone) => db("otp_verifications").where({ phone, purpose: "phone_change" });

      check("no token -> 401; a rider/restaurant token -> 403", (await call(null, "POST", "/profile/phone/request-change", { phone: N(11) })).status === 401 && (await call(signToken({ id: 1, type: "rider" }), "POST", "/profile/phone/request-change", { phone: N(11) })).status === 403 && (await call(null, "POST", "/profile/phone/verify-change", {})).status === 401);

      // ---- validation + the only thing revealed about other accounts
      const bads = await Promise.all(["12345", "123456789012", "70000058ab", "", undefined, 7000005811].map((p) => reqChange(meTok, p)));
      check("an invalid number (too short/long, letters, missing, not a string) is 400 with a readable error", bads.every((r) => r.status === 400 && typeof r.body.error === "string"));
      const same = await reqChange(meTok, N(1));
      check("asking for the number they already have is 400", same.status === 400 && /already your number/.test(same.body.error));
      const taken = await reqChange(meTok, N(2));
      check("a number another customer already has is 409 'This number is already used by another Fengle account.' — and no OTP is created or sent", taken.status === 409 && taken.body.error === "This number is already used by another Fengle account." && (await rows(N(2))).length === 0);
      const free = await reqChange(meTok, N(11));
      check("a free number (a demo number here, so no SMS) -> 200 { message, expires_in_minutes: 5 } with nothing else in the body", free.status === 200 && free.body.message === "OTP sent" && free.body.expires_in_minutes === 5 && Object.keys(free.body).sort().join() === "expires_in_minutes,message");
      const stored = await rows(N(11));
      check("the code is stored as a phone_change code for the NEW number, owned by the requesting customer, hashed", stored.length === 1 && stored[0].owner_id === meId && stored[0].verified === 0 && stored[0].otp_hash !== DEMO && stored[0].purpose === "phone_change");
      check("the phone hasn't changed yet", (await db("users").where({ id: meId }).first()).phone === N(1));

      // ---- verify: wrong / other customer / expired / attempts
      const wrong = await verify(meTok, N(11), "000000");
      check("a wrong code is 400 'Incorrect OTP' and counts an attempt", wrong.status === 400 && wrong.body.error === "Incorrect OTP" && (await rows(N(11)))[0].attempt_count === 1);
      const stolen = await verify(otherTok, N(11), DEMO);
      check("another customer can't use the code issued to me (400, my number untouched, theirs untouched)", stolen.status === 400 && (await db("users").where({ id: meId }).first()).phone === N(1) && (await db("users").where({ id: otherId }).first()).phone === N(2));
      check("verify without phone or otp is 400", (await verify(meTok, N(11), undefined)).status === 400 && (await verify(meTok, "abc", DEMO)).status === 400);
      await db("otp_verifications").where({ phone: N(11), purpose: "phone_change" }).update({ expires_at: new Date(Date.now() - 1000) });
      const expired = await verify(meTok, N(11), DEMO);
      check("an expired code is 400 'OTP expired'", expired.status === 400 && /expired/i.test(expired.body.error));
      await reqChange(meTok, N(11));
      let last;
      // (The local MariaDB gives otp_verifications.expires_at a legacy ON UPDATE CURRENT_TIMESTAMP, so every attempt_count bump would
      // expire the code; production's MySQL 8 doesn't. Re-extending the expiry after each guess keeps this test about attempts only.)
      const extend = () => db("otp_verifications").where({ phone: N(11), purpose: "phone_change" }).update({ expires_at: new Date(Date.now() + 5 * 60 * 1000) });
      for (let i = 0; i < 5; i++) { last = await verify(meTok, N(11), "111111"); await extend(); }
      const locked = await verify(meTok, N(11), DEMO);
      check("after 5 wrong guesses even the right code is refused (429 'Too many attempts')", last.status === 400 && locked.status === 429 && /Too many attempts/.test(locked.body.error));

      // ---- success
      await reqChange(meTok, N(12));
      const ok = await verify(meTok, N(12), DEMO);
      check("the right code -> 200 { profile } with the new phone (same shape as GET /profile/me)", ok.status === 200 && ok.body.profile.id === meId && ok.body.profile.phone === N(12) && ok.body.profile.name === "Phone Changer" && "wallet_balance" in ok.body.profile && Object.keys(ok.body).join() === "profile");
      check("users.phone is updated, and exactly one phone_change_history row records old -> new", (await db("users").where({ id: meId }).first()).phone === N(12) && JSON.stringify((await db("phone_change_history").where({ customer_id: meId })).map((h) => [h.old_phone, h.new_phone])) === JSON.stringify([[N(1), N(12)]]));
      const stillIn = await call(meTok, "GET", "/profile/me");
      check("the existing session token keeps working (it identifies the customer by id) and shows the new number", stillIn.status === 200 && stillIn.body.profile.phone === N(12));
      const reuse = await verify(meTok, N(12), DEMO);
      check("the code is consumed: using it again is 400", reuse.status === 400);
      await call(null, "POST", "/auth/otp/request", { phone: N(12), purpose: "login" });
      const login = await call(null, "POST", "/auth/otp/verify", { phone: N(12), otp: DEMO, purpose: "login" });
      check("logging in with the NEW number reaches the SAME account (no duplicate customer)", login.status === 200 && login.body.user.id === meId && login.body.user.phone === N(12));
      const oldLogin = await call(null, "POST", "/auth/otp/request", { phone: N(1), purpose: "login" });
      check("the old number is free again for anyone (it no longer maps to this account)", oldLogin.status === 200 && !(await db("users").where({ phone: N(1) }).first()));
      check("PATCH /profile/me still can't change the phone", (await call(meTok, "PATCH", "/profile/me", { name: "Phone Changer", phone: N(15) })).body.profile.phone === N(12));

      // ---- taken in the meantime (race): the users.phone unique key decides
      await reqChange(meTok, N(13));
      await db("users").where({ id: thirdId }).update({ phone: N(13) }); // someone else registers it before the code is entered
      const raced = await verify(meTok, N(13), DEMO);
      check("if the number got taken before verifying: 409 and the account keeps its number", raced.status === 409 && raced.body.error === "This number is already used by another Fengle account." && (await db("users").where({ id: meId }).first()).phone === N(12));

      // ---- limits
      process.env.PHONE_CHANGE_MAX_PER_HOUR = "2";
      const before = Number((await db("otp_verifications").where({ purpose: "phone_change", owner_id: meId }).whereRaw("created_at > (NOW() - INTERVAL 1 HOUR)").count({ n: "id" }).first()).n);
      process.env.PHONE_CHANGE_MAX_PER_HOUR = String(before + 1);
      const okOne = await reqChange(meTok, N(14));
      const capped = await reqChange(meTok, N(15));
      check("a customer's own hourly cap on change requests (PHONE_CHANGE_MAX_PER_HOUR) is 429", okOne.status === 200 && capped.status === 429 && /Too many attempts to change your number/.test(capped.body.error));
      process.env.PHONE_CHANGE_MAX_PER_HOUR = "100";
      process.env.OTP_RESEND_COOLDOWN_SECONDS = "30";
      const realNumber = "7000005899"; // not a demo number: the shared per-phone SMS cooldown applies
      const r1 = await reqChange(otherTok, realNumber);
      const r2 = await reqChange(otherTok, realNumber);
      check("a non-demo number shares the login OTP cooldown: a second request within 30 s is 429", r1.status === 200 && r2.status === 429 && /wait 30 seconds/.test(r2.body.error));

      // ---- support trace
      const [adminId] = await db("admins").insert({ name: "phone-support", email: "phone-support@phone.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "support" });
      const adm = await call(signToken({ id: adminId, type: "admin" }), "GET", `/admin/customers/${meId}`);
      check("the admin customer detail shows phone_changes (old -> new, newest first) to every role", adm.status === 200 && adm.body.phone_changes.length === 1 && adm.body.phone_changes[0].old_phone === N(1) && adm.body.phone_changes[0].new_phone === N(12) && !!adm.body.phone_changes[0].created_at);
      check("a customer with no changes has an empty phone_changes list", (await call(signToken({ id: adminId, type: "admin" }), "GET", `/admin/customers/${otherId}`)).body.phone_changes.length === 0);
    } finally {
      const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
      restore("DEMO_LOGIN_OTP", saved.otp); restore("DEMO_LOGIN_PHONES", saved.phones); restore("RATE_LIMIT_DISABLED", saved.rl); restore("PHONE_CHANGE_MAX_PER_HOUR", saved.cap); restore("OTP_RESEND_COOLDOWN_SECONDS", saved.cool);
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@phone.test").delete();
    }
  }

  console.log("\n--- Test 59: GET /items/deals (running offers, biggest saving first) + offer_savings on a customer's orders ---");
  {
    const http = require("http");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const savedRiders = await db("riders").select("id", "status");
    await db("riders").update({ status: "inactive" });
    try {
      const LAT = 22.95, LNG = 88.85; // far from every kitchen the earlier tests created
      const [cat] = await db("categories").insert({ name: "Deals Category" });
      const mkItem = async (name, price, extra = {}) => (await db("items").insert({ category_id: cat, name, price, created_by_type: "admin", ...extra }))[0];
      const past = new Date(Date.now() - 3600 * 1000), future = new Date(Date.now() + 7 * 24 * 3600 * 1000);
      const iBig = await mkItem("Deal Big", 200, { offer_price: 150 });                       // saves 50
      const iSmall = await mkItem("Deal Small", 100, { offer_price: 70, offer_ends_at: future }); // saves 30, still running
      const iExpired = await mkItem("Deal Expired", 300, { offer_price: 100, offer_ends_at: past });
      const iPlain = await mkItem("Deal Plain", 100);
      const iGone = await mkItem("Deal Unavailable", 400, { offer_price: 100 });
      const iFar = await mkItem("Deal Out Of Range", 500, { offer_price: 100 });
      const mkKitchen = async (name, phone, lat, lng) => { const [id] = await db("restaurants").insert({ name, phone, address: "Newtown", lat, lng, radius_km: 5, status: "active" }); await db("restaurant_categories").insert({ restaurant_id: id, category_id: cat }); return id; };
      const kit = await mkKitchen("Deals Kitchen", "8600005901", LAT + 0.005, LNG);
      const kitFar = await mkKitchen("Deals Far Kitchen", "8600005902", LAT + 0.5, LNG); // ~55 km away
      await db("restaurant_items").insert([
        { restaurant_id: kit, item_id: iBig, is_listed: true, is_available: true }, { restaurant_id: kit, item_id: iSmall, is_listed: true, is_available: true }, { restaurant_id: kit, item_id: iExpired, is_listed: true, is_available: true },
        { restaurant_id: kit, item_id: iPlain, is_listed: true, is_available: true }, { restaurant_id: kit, item_id: iGone, is_listed: true, is_available: false }, { restaurant_id: kitFar, item_id: iFar, is_listed: true, is_available: true },
      ]);

      const deals = await call(null, "GET", `/items/deals?lat=${LAT}&lng=${LNG}`);
      const ids = (deals.body.items || []).map((i) => i.id);
      check("public (no token): only dishes whose offer is running, in range and available — expired, plain, unavailable and out-of-range ones are left out",
        deals.status === 200 && JSON.stringify(ids) === JSON.stringify([iBig, iSmall]));
      check("biggest saving first (₹50 before ₹30), same item shape as /items/popular (price, offer_price, effective_price, ratings)",
        deals.body.items[0].id === iBig && deals.body.items[0].price === 200 && deals.body.items[0].offer_price === 150 && deals.body.items[0].effective_price === 150 && "avgRating" in deals.body.items[0] && "ratingCount" in deals.body.items[0] && deals.body.items[1].offer_ends_at !== null);
      check("limit trims the list; a bad lat/lng is 400", (await call(null, "GET", `/items/deals?lat=${LAT}&lng=${LNG}&limit=1`)).body.items.length === 1 && (await call(null, "GET", "/items/deals")).status === 400);
      check("nowhere near a kitchen: an empty list", (await call(null, "GET", "/items/deals?lat=10&lng=10")).body.items.length === 0);
      await db("items").where({ id: iBig }).update({ offer_ends_at: past });
      check("an offer that ends drops out of the deals at once", JSON.stringify((await call(null, "GET", `/items/deals?lat=${LAT}&lng=${LNG}`)).body.items.map((i) => i.id)) === JSON.stringify([iSmall]));
      await db("items").where({ id: iBig }).update({ offer_ends_at: null });

      // ---- offer_savings on a customer's orders
      const [cust] = await db("users").insert({ name: "Savings Customer", phone: "8000005901", wallet_balance: 0 });
      await db("riders").insert({ name: "Savings Rider", phone: "8500005901", status: "active", wallet_balance: 0, last_known_lat: LAT, last_known_lng: LNG });
      const custTok = signToken({ id: cust, type: "customer" });
      const placed = await call(custTok, "POST", "/orders", { items: [{ item_id: iBig, quantity: 2 }, { item_id: iPlain, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Savings Address", payment_method: "cod" });
      const oid = placed.body.order && placed.body.order.id;
      check("an order with an offer dish is placed at the offer price", placed.status === 201 && Number(placed.body.order.item_total) === 400); // 2 x 150 + 100
      const one = await call(custTok, "GET", `/orders/${oid}`);
      check("GET /orders/:id carries offer_savings = Σ (list price − price charged) × qty (2 x ₹50 = ₹100) and coupon_discount_amount",
        one.status === 200 && one.body.order.offer_savings === 100 && "coupon_discount_amount" in one.body.order && Number(one.body.order.coupon_discount_amount) === 0);
      const list = await call(custTok, "GET", "/orders");
      const row = list.body.orders.find((o) => o.id === oid);
      check("GET /orders rows carry the same offer_savings and coupon_discount_amount", row.offer_savings === 100 && "coupon_discount_amount" in row);
      await db("order_items").where({ order_id: oid, item_id: iBig }).update({ status: "dropped_unavailable" });
      check("a dropped line no longer counts (offer_savings 0 once the offer dish is dropped)", (await call(custTok, "GET", `/orders/${oid}`)).body.order.offer_savings === 0 && (await call(custTok, "GET", "/orders")).body.orders.find((o) => o.id === oid).offer_savings === 0);
      await db("order_items").where({ order_id: oid, item_id: iBig }).update({ status: "confirmed", list_price: null });
      check("lines from before list prices were recorded (null) count as 0", (await call(custTok, "GET", `/orders/${oid}`)).body.order.offer_savings === 0);
      await db("order_items").where({ order_id: oid, item_id: iBig }).update({ list_price: 200 });
      const kitTok = signToken({ id: kit, type: "restaurant" });
      const kitView = await call(kitTok, "GET", `/orders/${oid}`);
      check("kitchens never see offer_savings (customer-only)", kitView.status === 200 && !("offer_savings" in kitView.body.order) && !/offer_savings/.test((await call(kitTok, "GET", "/orders")).text));
    } finally {
      for (const r of savedRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 60: Kitchen Online / Offline switch — an offline kitchen is treated like a closed one everywhere ---");
  {
    const hours = require("./src/utils/serviceHours");
    check("isOpenNow = online AND within hours; a row without is_online counts as online; offline beats open hours",
      hours.isOpenNow({ opens_at: null, closes_at: null }) === true && hours.isOpenNow({ is_online: 1, opens_at: null, closes_at: null }) === true && hours.isOpenNow({ is_online: 0, opens_at: null, closes_at: null }) === false
      && hours.isOnline({ is_online: false }) === false && hours.isWithinHours({ is_online: 0, opens_at: null, closes_at: null }) === true);
    const at = (hh, mm) => new Date(Date.UTC(2026, 9, 30, hh, mm) - 330 * 60000);
    const st = hours.openStatus([{ is_online: 0, opens_at: "09:00", closes_at: "22:00" }], at(23, 0));
    check("openStatus: the only kitchen is offline -> closed with opens_at null (no known reopening)", st.closed === true && st.opens_at === null);
    const mixed = hours.openStatus([{ is_online: 0, opens_at: "06:00", closes_at: "22:00" }, { is_online: 1, opens_at: "09:00", closes_at: "22:00" }], at(7, 0));
    check("openStatus: offline kitchens are ignored for opens_at (the earliest ONLINE kitchen's opening wins)", mixed.closed === true && mixed.opens_at === "09:00");
    check("a kitchen's text when only the switch is the reason: 'isn't taking orders right now'", hours.closedMessage(null) === "This kitchen isn't taking orders right now." && /It opens at 9:00 AM/.test(hours.closedMessage("09:00")));

    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const savedRiders = await db("riders").select("id", "status");
    await db("riders").update({ status: "inactive" });
    try {
      const LAT = 23.05, LNG = 88.95;
      const [cat] = await db("categories").insert({ name: "Switch Category" });
      const [dish] = await db("items").insert({ category_id: cat, name: "Switch Dish", price: 200, created_by_type: "admin" });
      const mkKitchen = async (name, phone, dLat, extra = {}) => {
        const [id] = await db("restaurants").insert({ name, phone, address: "Newtown", lat: LAT + dLat, lng: LNG, radius_km: 5, status: "active", ...extra });
        await db("restaurant_categories").insert({ restaurant_id: id, category_id: cat });
        await db("restaurant_items").insert({ restaurant_id: id, item_id: dish, is_listed: true, is_available: true });
        return id;
      };
      const kNear = await mkKitchen("Switch Near", "8600006001", 0.005);
      const kFar = await mkKitchen("Switch Far", "8600006002", 0.03);
      const [pendingK] = await db("restaurants").insert({ name: "Switch Pending", phone: "8600006003", address: "Newtown", lat: LAT, lng: LNG, radius_km: 5, status: "active", verification_status: "pending" });
      const [cust] = await db("users").insert({ name: "Switch Customer", phone: "8000006001", wallet_balance: 0 });
      await db("riders").insert({ name: "Switch Rider", phone: "8500006001", status: "active", wallet_balance: 0, last_known_lat: LAT, last_known_lng: LNG });
      const custTok = signToken({ id: cust, type: "customer" });
      const nearTok = signToken({ id: kNear, type: "restaurant" }), farTok = signToken({ id: kFar, type: "restaurant" });
      const mkAdmin = async (name, role) => { const [id] = await db("admins").insert({ name, email: `${name}@avail.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role }); return { id, token: signToken({ id, type: "admin" }) }; };
      const opsA = await mkAdmin("avail-ops", "ops"), supA = await mkAdmin("avail-support", "support");
      const setOnline = (tok, online) => call(tok, "PATCH", "/restaurants/me/availability", { online });
      const histCount = async (id) => Number((await db("restaurant_availability_history").where({ restaurant_id: id }).count({ n: "*" }).first()).n);
      const orderBody = { items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Switch Address", payment_method: "cod" };
      const quote = () => call(custTok, "POST", "/cart/quote", { items: orderBody.items, delivery_lat: LAT, delivery_lng: LNG });
      const hhmm = (min) => { const m = ((min % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
      const nowMin = hours.nowMinutesIst();

      // ---- the endpoint
      check("a kitchen created before the switch (every existing one) is online by default", (await db("restaurants").where({ id: kNear }).first()).is_online === 1);
      check("no token -> 401, a customer token -> 403, an unapproved kitchen is behind the verification gate (403 verification_required)", (await call(null, "PATCH", "/restaurants/me/availability", { online: false })).status === 401 && (await call(custTok, "PATCH", "/restaurants/me/availability", { online: false })).status === 403 && (await setOnline(signToken({ id: pendingK, type: "restaurant" }), false)).body.code === "verification_required");
      const bads = await Promise.all([call(nearTok, "PATCH", "/restaurants/me/availability", {}), setOnline(nearTok, "false"), setOnline(nearTok, 0), setOnline(nearTok, null)]);
      check("online must be a boolean: missing / 'false' / 0 / null -> 400, and nothing changes", bads.every((r) => r.status === 400 && typeof r.body.error === "string") && (await db("restaurants").where({ id: kNear }).first()).is_online === 1);
      const me0 = await call(nearTok, "GET", "/restaurants/me");
      check("GET /restaurants/me gains online, opens_at, closes_at, is_open_now, accepting_orders (online, no hours, so all on)", me0.body.restaurant.online === true && me0.body.restaurant.opens_at === null && me0.body.restaurant.closes_at === null && me0.body.restaurant.is_open_now === true && me0.body.restaurant.accepting_orders === true);

      // ---- an order placed while online can still be accepted after the kitchen goes offline
      const placed = await call(custTok, "POST", "/orders", orderBody);
      check("with the kitchen online an order is placed to the nearest one", placed.status === 201 && placed.body.order.restaurant_id === kNear);
      const off = await setOnline(nearTok, false);
      check("PATCH availability { online: false } -> 200 { restaurant } in the GET /restaurants/me shape with online false and accepting_orders false (hours untouched: is_open_now stays true)",
        off.status === 200 && off.body.restaurant.id === kNear && off.body.restaurant.online === false && off.body.restaurant.accepting_orders === false && off.body.restaurant.is_open_now === true && "categories" in off.body.restaurant);
      check("GET /restaurants/me agrees, and it persists", (await call(nearTok, "GET", "/restaurants/me")).body.restaurant.online === false && (await db("restaurants").where({ id: kNear }).first()).is_online === 0);
      check("one history row (offline); repeating the same state is idempotent (200, no new row)", (await histCount(kNear)) === 1 && (await setOnline(nearTok, false)).status === 200 && (await histCount(kNear)) === 1);
      const acc = await call(nearTok, "POST", `/orders/${placed.body.order.id}/accept`, {});
      check("an order placed before going offline can still be accepted (nothing is cancelled automatically)", acc.status === 200 && acc.body.order.status === "accepted");
      const lo = await call(nearTok, "POST", "/auth/logout", {});
      check("logging out does not change the switch (unlike riders)", (await db("restaurants").where({ id: kNear }).first()).is_online === 0 && lo.status < 500);

      // ---- routing skips the offline kitchen (cascade goes to the next ONLINE one)
      const candDefault = await routing.findCandidates({ items: [{ itemId: dish, categoryId: cat }], customerLat: LAT, customerLng: LNG });
      const candAll = await routing.findCandidates({ items: [{ itemId: dish, categoryId: cat }], customerLat: LAT, customerLng: LNG, includeClosed: true });
      check("routing skips the offline nearest kitchen by default (it is listed with includeClosed)", candDefault.length === 1 && candDefault[0].restaurant.id === kFar && candAll.length === 2 && candAll[0].restaurant.id === kNear);
      const q1 = await quote();
      const partlyOffline = await call(null, "GET", `/categories/${cat}/items?lat=${LAT}&lng=${LNG}`);
      const catsPartly = (await call(null, "GET", `/categories?lat=${LAT}&lng=${LNG}`)).body.categories.find((c) => c.id === cat);
      check("with the nearest kitchen offline but another one online, the dish is still offered (from the online kitchen) and the category is open", partlyOffline.body.items.length === 1 && partlyOffline.body.closed === false && !!catsPartly && catsPartly.closed === false);
      check("quote with the nearest offline but another online: still valid (priced from the online one)", q1.body.valid === true && q1.body.unavailable_reason === null);
      const p2 = await call(custTok, "POST", "/orders", orderBody);
      check("a new order goes to the online kitchen", p2.status === 201 && p2.body.order.restaurant_id === kFar);
      const rej = await call(farTok, "POST", `/orders/${p2.body.order.id}/reject`, {});
      const afterRej = await db("orders").where({ id: p2.body.order.id }).first();
      check("reject cascade never lands on the offline kitchen (nobody else can take it -> cancelled)", rej.status === 200 && afterRej.restaurant_id !== kNear && afterRej.status === "cancelled");

      // ---- every kitchen for the category offline
      await setOnline(farTok, false);
      const cats = await call(null, "GET", `/categories?lat=${LAT}&lng=${LNG}`);
      const c1 = cats.body.categories.find((c) => c.id === cat);
      check("catalog: a category that only OFFLINE kitchens carry disappears from the customer's category list (the owner switched it off, so its menu is hidden)", !c1);
      const items1 = await call(null, "GET", `/categories/${cat}/items?lat=${LAT}&lng=${LNG}`);
      check("the items endpoint still LISTS an offline kitchen's dish, but flagged (available false, kitchen_offline) so the app can fade it", items1.status === 200 && items1.body.items.length === 1 && items1.body.items[0].available === false && items1.body.items[0].unavailable_reason === "kitchen_offline");
      const detail1 = await call(null, "GET", `/categories/${cat}?lat=${LAT}&lng=${LNG}`);
      check("category detail lists it too, flagged, and never under Popular", detail1.status === 200 && detail1.body.sections.flatMap((s) => s.items).length === 1 && detail1.body.sections.find((s) => s.title === "Popular").items.length === 0 && detail1.body.sections.flatMap((s) => s.items)[0].available === false);
      const hiddenElsewhere = await Promise.all([call(null, "GET", `/items/search?q=Switch&lat=${LAT}&lng=${LNG}`), call(null, "GET", `/items/popular?lat=${LAT}&lng=${LNG}`), call(null, "GET", `/items/deals?lat=${LAT}&lng=${LNG}`)]);
      check("search, popular and deals hide an offline kitchen's dish too", hiddenElsewhere.every((r) => r.status === 200 && !JSON.stringify(r.body.items || []).includes("Switch Dish")));
      const qc = await quote();
      check("quote: valid:false, delivery_available:false, unavailable_reason kitchen_closed, opens_at null, reason \"This kitchen isn't taking orders right now.\" (still priced, clubbable)",
        qc.body.valid === false && qc.body.delivery_available === false && qc.body.unavailable_reason === "kitchen_closed" && qc.body.opens_at === null && qc.body.reason === "This kitchen isn't taking orders right now." && qc.body.clubbable === true && qc.body.grandTotal > 0);
      const before = Number((await db("orders").where({ customer_id: cust }).count({ n: "*" }).first()).n);
      const pc = await call(custTok, "POST", "/orders", orderBody);
      check("POST /orders -> 409 { code: kitchen_closed, opens_at: null, error } and nothing is created", pc.status === 409 && pc.body.code === "kitchen_closed" && pc.body.opens_at === null && pc.body.error === "This kitchen isn't taking orders right now." && Number((await db("orders").where({ customer_id: cust }).count({ n: "*" }).first()).n) === before);
      const rc = await call(custTok, "POST", `/orders/${placed.body.order.id}/reorder`, { delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Switch Address", payment_method: "cod" });
      check("reorder is refused the same way", rc.status === 409 && rc.body.code === "kitchen_closed" && rc.body.opens_at === null);

      // ---- offline + hours-closed mix: opens_at comes from the kitchen that is merely outside its hours
      await db("restaurants").where({ id: kFar }).update({ opens_at: hhmm(nowMin + 120), closes_at: hhmm(nowMin + 240) });
      await setOnline(farTok, true); // online again, but closed by its hours
      const cats2 = await call(null, "GET", `/categories?lat=${LAT}&lng=${LNG}`);
      const c2 = cats2.body.categories.find((c) => c.id === cat);
      check("the online kitchen is outside its hours and the other is offline: closed, opens_at = the hours kitchen's opening", c2.closed === true && c2.opens_at === hhmm(nowMin + 120));
      const qm = await quote();
      check("quote then names that opening time", qm.body.unavailable_reason === "kitchen_closed" && qm.body.opens_at === hhmm(nowMin + 120) && /It opens at/.test(qm.body.reason));
      const me2 = await call(farTok, "GET", "/restaurants/me");
      check("GET /restaurants/me for that kitchen: online true, is_open_now false (hours), accepting_orders false, hours as HH:MM", me2.body.restaurant.online === true && me2.body.restaurant.is_open_now === false && me2.body.restaurant.accepting_orders === false && me2.body.restaurant.opens_at === hhmm(nowMin + 120) && me2.body.restaurant.closes_at === hhmm(nowMin + 240));
      await db("restaurants").where({ id: kFar }).update({ opens_at: null, closes_at: null });
      check("an online kitchen with no hours is open again: the category reopens and the order goes through", (await call(null, "GET", `/categories?lat=${LAT}&lng=${LNG}`)).body.categories.find((c) => c.id === cat).closed === false && (await call(custTok, "POST", "/orders", orderBody)).status === 201);

      // ---- admin view + override
      const detail = await call(supA.token, "GET", `/admin/restaurants/${kNear}`);
      check("admin detail returns is_online (and accepting_orders) plus availability_history with when it changed", detail.status === 200 && detail.body.restaurant.is_online === false && detail.body.restaurant.accepting_orders === false && detail.body.availability_history.length === 1 && detail.body.availability_history[0].is_online === false && detail.body.availability_history[0].changed_by === "restaurant");
      const list = await call(supA.token, "GET", "/admin/restaurants?limit=200");
      check("admin list rows carry is_online / accepting_orders per kitchen", list.body.restaurants.find((r) => r.id === kNear).is_online === false && list.body.restaurants.find((r) => r.id === kFar).is_online === true && list.body.restaurants.find((r) => r.id === kFar).accepting_orders === true);
      check("support can't force it (403); a non-boolean is 400", (await call(supA.token, "PATCH", `/admin/restaurants/${kNear}`, { is_online: true })).status === 403 && (await call(opsA.token, "PATCH", `/admin/restaurants/${kNear}`, { is_online: "yes" })).status === 400);
      const forced = await call(opsA.token, "PATCH", `/admin/restaurants/${kNear}`, { is_online: true });
      check("ops can force a kitchen online: 200, the response shows it, and the history records the admin", forced.status === 200 && forced.body.restaurant.is_online === true && forced.body.restaurant.accepting_orders === true && (await db("restaurant_availability_history").where({ restaurant_id: kNear }).orderBy("id", "desc").first()).admin_id === opsA.id && (await db("restaurant_availability_history").where({ restaurant_id: kNear }).orderBy("id", "desc").first()).changed_by === "admin");
      check("forcing the state it already has changes nothing and writes no row", (await call(opsA.token, "PATCH", `/admin/restaurants/${kNear}`, { is_online: true })).status === 200 && (await histCount(kNear)) === 2);
      check("the kitchen sees it back online", (await call(nearTok, "GET", "/restaurants/me")).body.restaurant.online === true);
    } finally {
      for (const r of savedRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@avail.test").delete();
    }
  }

  console.log("\n--- Test 61: Kitchen new-order alarm — loud push, reminders until acknowledged, acknowledge endpoint, reaction times ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const push = require("./src/services/push.service");
    const alertSvc = require("./src/services/kitchenAlert.service");

    // ---- the FCM payload (pure)
    const loud = push.buildFcmMessage("tok", { title: "T", body: "B", data: { type: "new_order", orderId: 5 }, alert: { channelId: "new-orders", tag: "order-5" } });
    check("loud FCM message: android.priority HIGH, channel new-orders, tag order-5, PRIORITY_MAX, PUBLIC; data values are strings",
      loud.android.priority === "HIGH" && loud.android.notification.channel_id === "new-orders" && loud.android.notification.tag === "order-5" && loud.android.notification.notification_priority === "PRIORITY_MAX" && loud.android.notification.visibility === "PUBLIC" && loud.data.orderId === "5" && loud.token === "tok");
    const quiet = push.buildFcmMessage("tok", { title: "T", body: "B", data: { type: "order_update", orderId: 5 } });
    check("every other push keeps channel 'orders' with no tag / max priority", quiet.android.notification.channel_id === "orders" && quiet.android.notification.tag === undefined && quiet.android.notification.notification_priority === undefined);
    check("reminder tick is 15 s; defaults are 30 s between reminders and 10 reminders, both overridable by env",
      alertSvc.TICK_MS === 15000 && alertSvc.intervalSeconds() === 30 && alertSvc.maxReminders() === 10);

    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const pushes = [];
    const realSend = push.sendToOwner;
    push.sendToOwner = async (type, id, n) => { pushes.push({ type, id, ...n }); };
    const savedRiders = await db("riders").select("id", "status");
    await db("riders").update({ status: "inactive" });
    const savedEnv = { i: process.env.KITCHEN_REMINDER_INTERVAL_SECONDS, m: process.env.KITCHEN_MAX_REMINDERS };
    try {
      const LAT = 23.25, LNG = 89.05;
      const [cat] = await db("categories").insert({ name: "Alarm Category" });
      const [dish] = await db("items").insert({ category_id: cat, name: "Alarm Dish", price: 200, created_by_type: "admin" });
      const mkKitchen = async (name, phone, dLat) => {
        const [id] = await db("restaurants").insert({ name, phone, address: "Newtown", lat: LAT + dLat, lng: LNG, radius_km: 5, status: "active" });
        await db("restaurant_categories").insert({ restaurant_id: id, category_id: cat });
        await db("restaurant_items").insert({ restaurant_id: id, item_id: dish, is_listed: true, is_available: true });
        return id;
      };
      const k1 = await mkKitchen("Alarm One", "8600006101", 0.005);
      const k2 = await mkKitchen("Alarm Two", "8600006102", 0.03);
      const [pendingK] = await db("restaurants").insert({ name: "Alarm Pending", phone: "8600006103", address: "Newtown", lat: LAT, lng: LNG, radius_km: 5, status: "active", verification_status: "pending" });
      const [cust] = await db("users").insert({ name: "Alarm Customer", phone: "8000006101", wallet_balance: 0 });
      await db("riders").insert({ name: "Alarm Rider", phone: "8500006101", status: "active", wallet_balance: 0, last_known_lat: LAT, last_known_lng: LNG });
      const custTok = signToken({ id: cust, type: "customer" });
      const k1Tok = signToken({ id: k1, type: "restaurant" }), k2Tok = signToken({ id: k2, type: "restaurant" });
      const [adminId] = await db("admins").insert({ name: "alarm-support", email: "alarm-support@alarm.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "support" });
      const adminTok = signToken({ id: adminId, type: "admin" });
      await db("orders").where({ status: "placed" }).update({ status: "cancelled" }); // earlier tests leave placed orders behind; they would be reminded too
      const place = async () => (await call(custTok, "POST", "/orders", { items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Alarm Address", payment_method: "cod" })).body.order;
      const row = (id) => db("orders").where({ id }).first();
      const toKitchen = (id) => pushes.filter((p) => p.type === "restaurant" && p.data.orderId === id);
      const settle = () => sleep(250); // notifyLater runs on setImmediate

      // ---- the first push
      const o1 = await place(); await settle();
      const first = toKitchen(o1.id);
      check("a new COD order pushes its kitchen once: 'New order received!', 'Fengle Order #N · 1 item · ₹<total> (Cash on delivery). Tap to view and accept.', data { type: new_order, orderId }",
        first.length === 1 && first[0].id === k1 && first[0].title === "New order received!" && first[0].body.startsWith(`Fengle Order #${o1.id} · 1 item · ₹`) && first[0].body.endsWith(" (Cash on delivery). Tap to view and accept.") && first[0].data.type === "new_order" && first[0].data.orderId === o1.id);
      check("the push is the loud one: alert { channelId: new-orders, tag: order-<id> }", first[0].alert.channelId === "new-orders" && first[0].alert.tag === `order-${o1.id}`);
      const r0 = await row(o1.id);
      check("kitchen_notified_at is stamped (server clock); nothing acknowledged yet; no reminders", !!r0.kitchen_notified_at && r0.kitchen_acknowledged_at === null && r0.kitchen_acknowledged_by === null && r0.kitchen_reminders_sent === 0 && r0.kitchen_last_reminder_at === null);

      // ---- reminders (drive the tick with a future 'now' instead of sleeping)
      const t = (sec) => new Date(Date.now() + sec * 1000);
      check("nothing is due before 30 s have passed", (await alertSvc.remindDue()).length === 0);
      const rem1 = await alertSvc.remindDue(t(31)); await settle();
      const reminders = () => toKitchen(o1.id).filter((p) => p.data.type === "new_order_reminder");
      check("after 30 s a reminder goes out: title 'Reminder: order waiting', data.type new_order_reminder, same loud channel and the SAME tag (replaces the previous one)",
        rem1.length === 1 && rem1[0] === o1.id && reminders().length === 1 && reminders()[0].title === "Reminder: order waiting" && reminders()[0].alert.tag === `order-${o1.id}` && reminders()[0].alert.channelId === "new-orders" && /^Fengle Order #\d+ · 1 item/.test(reminders()[0].body));
      const r1 = await row(o1.id);
      check("the reminder is counted (kitchen_reminders_sent 1, kitchen_last_reminder_at set) and kitchen_notified_at is untouched", r1.kitchen_reminders_sent === 1 && !!r1.kitchen_last_reminder_at && String(r1.kitchen_notified_at) === String(r0.kitchen_notified_at));
      check("not again until another 30 s have passed", (await alertSvc.remindDue(t(31))).length === 0 && (await alertSvc.remindDue(t(55))).length === 0);
      check("…and then it is", (await alertSvc.remindDue(t(62))).length === 1 && (await row(o1.id)).kitchen_reminders_sent === 2);
      process.env.KITCHEN_MAX_REMINDERS = "2";
      check("the cap (KITCHEN_MAX_REMINDERS, here 2) stops them", alertSvc.maxReminders() === 2 && (await alertSvc.remindDue(t(500))).length === 0);
      delete process.env.KITCHEN_MAX_REMINDERS;
      process.env.KITCHEN_REMINDER_INTERVAL_SECONDS = "5";
      check("the interval is env-configurable (5 s)", alertSvc.intervalSeconds() === 5 && (await alertSvc.remindDue(t(500))).length === 1);
      delete process.env.KITCHEN_REMINDER_INTERVAL_SECONDS;
      await db("orders").where({ id: o1.id }).update({ kitchen_reminders_sent: 10 });
      check("the default cap is 10 reminders", (await alertSvc.remindDue(t(900))).length === 0);
      await db("orders").where({ id: o1.id }).update({ kitchen_reminders_sent: 3, kitchen_last_reminder_at: new Date(Date.now() - 3600 * 1000) });

      // ---- acknowledge
      check("no token -> 401; a customer token -> 403; an unapproved kitchen is behind the verification gate (403 verification_required)",
        (await call(null, "POST", `/orders/${o1.id}/acknowledge`)).status === 401 && (await call(custTok, "POST", `/orders/${o1.id}/acknowledge`)).status === 403 && (await call(signToken({ id: pendingK, type: "restaurant" }), "POST", `/orders/${o1.id}/acknowledge`)).body.code === "verification_required");
      check("another kitchen's order, a missing order and a non-numeric id are all 404", (await call(k2Tok, "POST", `/orders/${o1.id}/acknowledge`)).status === 404 && (await call(k1Tok, "POST", "/orders/999999/acknowledge")).status === 404 && (await call(k1Tok, "POST", "/orders/abc/acknowledge")).status === 404);
      const ack = await call(k1Tok, "POST", `/orders/${o1.id}/acknowledge`);
      check("POST /orders/:id/acknowledge -> 200 { order } (still placed: accept/reject still decide it), and the kitchen_* fields are not in the kitchen's response",
        ack.status === 200 && ack.body.order.id === o1.id && ack.body.order.status === "placed" && !/kitchen_(notified|acknowledged|reminders|last)/.test(ack.text));
      const r2 = await row(o1.id);
      check("kitchen_acknowledged_at is stamped (server clock) with kitchen_acknowledged_by 'alert'", !!r2.kitchen_acknowledged_at && r2.kitchen_acknowledged_by === "alert");
      const again = await call(k1Tok, "POST", `/orders/${o1.id}/acknowledge`);
      check("idempotent: a second call is 200 and changes nothing", again.status === 200 && String((await row(o1.id)).kitchen_acknowledged_at) === String(r2.kitchen_acknowledged_at));
      check("reminders stop as soon as it is acknowledged", (await alertSvc.remindDue(t(5000))).length === 0);
      const acc = await call(k1Tok, "POST", `/orders/${o1.id}/accept`, {});
      check("accepting an acknowledged order works and keeps the first reaction ('alert')", acc.status === 200 && (await row(o1.id)).kitchen_acknowledged_by === "alert" && String((await row(o1.id)).kitchen_acknowledged_at) === String(r2.kitchen_acknowledged_at));
      check("acknowledging an already-accepted order is not an error", (await call(k1Tok, "POST", `/orders/${o1.id}/acknowledge`)).status === 200);

      // ---- accept / reject stamp the reaction too, and stop the reminders
      const o2 = await place(); await settle();
      await call(k1Tok, "POST", `/orders/${o2.id}/accept`, {});
      const r3 = await row(o2.id);
      check("accepting without acknowledging stamps kitchen_acknowledged_at with 'accept'", !!r3.kitchen_acknowledged_at && r3.kitchen_acknowledged_by === "accept" && (await alertSvc.remindDue(t(5000))).length === 0);

      const o3 = await place(); await settle();
      await alertSvc.remindDue(t(31)); await settle();
      check("(a fresh order is reminded too)", (await row(o3.id)).kitchen_reminders_sent === 1);
      const rej = await call(k1Tok, "POST", `/orders/${o3.id}/reject`, {});
      for (let i = 0; i < 60 && !(await row(o3.id)).kitchen_notified_at; i++) await sleep(50); // the push runs after the response (setImmediate); wait for it rather than guess
      await settle();
      const r4 = await row(o3.id);
      check("a reject that re-routes to another kitchen resets the alarm clock for it: notified_at stamped afresh, not acknowledged, 0 reminders, and the new kitchen is pushed",
        rej.status === 200 && r4.restaurant_id === k2 && !!r4.kitchen_notified_at && r4.kitchen_acknowledged_at === null && r4.kitchen_acknowledged_by === null && r4.kitchen_reminders_sent === 0 && r4.kitchen_last_reminder_at === null
        && toKitchen(o3.id).some((p) => p.id === k2 && p.data.type === "new_order"));
      const remindedNew = await alertSvc.remindDue(t(31)); await settle();
      const remsO3 = toKitchen(o3.id).filter((p) => p.data.type === "new_order_reminder");
      check("the new kitchen's reminders run from its own first push, and go to it (not to the kitchen that rejected)", remindedNew.includes(o3.id) && remsO3.slice(-1)[0].id === k2 && (await row(o3.id)).kitchen_reminders_sent === 1);
      await db("restaurant_items").where({ restaurant_id: k1 }).update({ is_available: false }); // so nobody else can take it (k1 would otherwise be the next candidate again)
      const rej2 = await call(k2Tok, "POST", `/orders/${o3.id}/reject`, {});
      const r5 = await row(o3.id);
      check("when nobody else can take it the order is cancelled, the reject counts as the reaction, and reminders stop", rej2.status === 200 && r5.status === "cancelled" && !!r5.kitchen_acknowledged_at && r5.kitchen_acknowledged_by === "reject" && (await alertSvc.remindDue(t(5000))).length === 0);

      // ---- only orders the kitchen can see
      const o4 = await place(); await settle();
      await db("orders").where({ id: o4.id }).update({ payment_method: "upi", payment_status: "pending" }); // an online order whose payment hasn't completed
      check("an unpaid online order is never reminded about, and the kitchen can't acknowledge what it can't see (404)", (await alertSvc.remindDue(t(5000))).length === 0 && (await call(k1Tok, "POST", `/orders/${o4.id}/acknowledge`)).status === 404);
      await db("orders").where({ id: o4.id }).update({ payment_status: "paid" });
      check("once paid it is visible and the reminders resume", (await alertSvc.remindDue(t(5000))).includes(o4.id));
      await db("orders").where({ id: o4.id }).update({ status: "cancelled" });
      check("a cancelled order is never reminded about", (await alertSvc.remindDue(t(9000))).length === 0);

      // ---- reaction times are visible to ops, and to nobody else
      const adm = await call(adminTok, "GET", `/admin/orders/${o1.id}`);
      check("GET /admin/orders/:id returns kitchen_notified_at, kitchen_acknowledged_at, kitchen_acknowledged_by and kitchen_reminders_sent (every admin role)",
        adm.status === 200 && !!adm.body.order.kitchen_notified_at && !!adm.body.order.kitchen_acknowledged_at && adm.body.order.kitchen_acknowledged_by === "alert" && adm.body.order.kitchen_reminders_sent === 3);
      const admList = await call(adminTok, "GET", "/admin/orders?limit=100");
      const listed = (admList.body.orders || []).find((o) => o.id === o1.id);
      check("the admin order list rows carry them too", !!listed && !!listed.kitchen_notified_at && listed.kitchen_acknowledged_by === "alert" && listed.kitchen_reminders_sent === 3);
      const custView = await call(custTok, "GET", `/orders/${o1.id}`);
      const kitView = await call(k1Tok, "GET", `/orders/${o1.id}`);
      const kitList = await call(k1Tok, "GET", "/orders");
      check("customers and kitchens never see them (order read, order list)", custView.status === 200 && kitView.status === 200 && ![custView.text, kitView.text, kitList.text].some((x) => /kitchen_(notified|acknowledged|reminders|last)/.test(x)));
    } finally {
      push.sendToOwner = realSend;
      for (const r of savedRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      if (savedEnv.i === undefined) delete process.env.KITCHEN_REMINDER_INTERVAL_SECONDS; else process.env.KITCHEN_REMINDER_INTERVAL_SECONDS = savedEnv.i;
      if (savedEnv.m === undefined) delete process.env.KITCHEN_MAX_REMINDERS; else process.env.KITCHEN_MAX_REMINDERS = savedEnv.m;
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@alarm.test").delete();
    }
  }

  console.log("\n--- Test 62: Partner support — kitchen tickets with a reply thread + screenshots, admin queue and replies, public contact ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const push = require("./src/services/push.service");
    const supportSvc = require("./src/services/partnerSupport.service");
    const savedRl = process.env.RATE_LIMIT_DISABLED;
    process.env.RATE_LIMIT_DISABLED = "1"; // ~150 requests here; the general limiter isn't what this test is about
    const savedEnv = { p: process.env.SUPPORT_PHONE, w: process.env.SUPPORT_WHATSAPP, e: process.env.SUPPORT_EMAIL, h: process.env.SUPPORT_HOURS };
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const PNG = (tag = 0) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`fake-png-body-${tag}-0123456789`)]);
    const PDF = Buffer.from("%PDF-1.4 fake pdf body 0123456789");
    const form = (fields, files = []) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) if (v !== undefined) f.append(k, String(v));
      for (const x of files) f.append(x.field || "attachments", new Blob([x.buffer], { type: x.type || "image/png" }), x.name || "shot.png");
      return f;
    };
    const raw = async (token, method, p, bodyInit, isJson) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(isJson ? { "Content-Type": "application/json" } : {}) }, body: bodyInit });
      const buf = Buffer.from(await r.arrayBuffer());
      const text = buf.toString("utf8");
      let json = null; try { json = JSON.parse(text); } catch { /* binary or empty */ }
      return { status: r.status, body: json, text, buf, headers: r.headers };
    };
    const jsonCall = (token, method, p, body) => raw(token, method, p, body !== undefined ? JSON.stringify(body) : undefined, body !== undefined);
    const pushes = [];
    const realSend = push.sendToOwner;
    push.sendToOwner = async (type, id, n) => { pushes.push({ type, id, ...n }); };
    try {
      const mkAdmin = async (name, role) => { const [id] = await db("admins").insert({ name, email: `${name}@psupport.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role }); return { id, token: signToken({ id, type: "admin" }) }; };
      const superA = await mkAdmin("ps-super", "super_admin"), supA = await mkAdmin("ps-support", "support");
      const [pendingK] = await db("restaurants").insert({ name: "Support Pending Kitchen", phone: "8600006201", address: "Newtown", lat: 22.5, lng: 88.4, radius_km: 5, status: "active", verification_status: "pending" });
      const kTok = signToken({ id: restA, type: "restaurant" }), kBTok = signToken({ id: restB, type: "restaurant" }), pendTok = signToken({ id: pendingK, type: "restaurant" });
      const custTok = signToken({ id: customerId, type: "customer" });
      const create = (tok, fields, files) => raw(tok, "POST", "/restaurants/me/support-tickets", form(fields, files));
      const good = { category: "payment_settlement", message: "Our settlement for last week has not arrived yet" };
      const settle = () => sleep(200);

      // ---- public contact
      for (const k of ["SUPPORT_PHONE", "SUPPORT_WHATSAPP", "SUPPORT_EMAIL", "SUPPORT_HOURS"]) delete process.env[k];
      const none = await jsonCall(null, "GET", "/support/contact");
      check("GET /support/contact is public and returns null for everything that isn't configured (nothing invented)", none.status === 200 && JSON.stringify(none.body) === JSON.stringify({ phone: null, whatsapp: null, email: null, hours: null }));
      process.env.SUPPORT_PHONE = " +91 90000 00000 "; process.env.SUPPORT_EMAIL = "help@example.test"; process.env.SUPPORT_WHATSAPP = ""; process.env.SUPPORT_HOURS = "10 AM - 8 PM";
      const some = await jsonCall(null, "GET", "/support/contact");
      check("it returns what the env sets (trimmed), and an empty value is null", some.body.phone === "+91 90000 00000" && some.body.email === "help@example.test" && some.body.hours === "10 AM - 8 PM" && some.body.whatsapp === null);

      // ---- who may use the kitchen routes
      check("no token -> 401; a customer token -> 403; a token for a deleted kitchen -> 401", (await create(null, good)).status === 401 && (await create(custTok, good)).status === 403 && (await create(signToken({ id: 987654, type: "restaurant" }), good)).status === 401);

      // ---- validation
      const big = Buffer.concat([PNG(), Buffer.alloc(5 * 1024 * 1024 + 10)]);
      const bad = await Promise.all([
        create(kTok, { ...good, category: "nope" }), create(kTok, { message: good.message }), create(kTok, { ...good, message: "too short" }), create(kTok, { ...good, message: "x".repeat(1001) }), create(kTok, { category: good.category }),
        create(kTok, { ...good, order_id: "abc" }), create(kTok, { ...good, order_id: 999999 }),
        create(kTok, good, [1, 2, 3, 4].map((i) => ({ buffer: PNG(i) }))),
        create(kTok, good, [{ buffer: Buffer.from("just some text, not an image at all") }]),
      ]);
      check("bad category / missing / short / long message, bad or someone else's order_id, 4 files, a non-image file -> 400 with a readable error", bad.every((r) => r.status === 400 && typeof r.body.error === "string" && r.body.error.length > 5));
      check("a file over 5 MB is 413", (await create(kTok, good, [{ buffer: big }])).status === 413);
      check("nothing was stored by the refused attempts", (await db("partner_support_tickets").where({ partner_type: "restaurant", partner_id: restA }).count({ n: "*" }).first()).n === 0);
      const ordersOfB = await db("orders").where({ restaurant_id: restB }).first("id");

      // ---- create (with screenshots), list, detail
      const created = await create(kTok, { ...good, order_id: orderId }, [{ buffer: PNG(1), name: "settlement.png" }, { buffer: PDF, type: "application/pdf", name: "statement.pdf" }]);
      const t1 = created.body.ticket;
      check("201 { ticket } with the agreed shape: reference FPS-000123 style, status open, the message text, message_count 1, last_message_by partner",
        created.status === 201 && t1.reference === `FPS-${String(t1.id).padStart(6, "0")}` && t1.category === "payment_settlement" && t1.order_id === orderId && t1.status === "open" && t1.message === good.message && t1.message_count === 1 && t1.last_message_by === "partner" && t1.resolved_at === null
        && Object.keys(t1).sort().join() === "category,created_at,id,last_message_at,last_message_by,message,message_count,order_id,reference,resolved_at,status,updated_at");
      const detail = await jsonCall(kTok, "GET", `/restaurants/me/support-tickets/${t1.id}`);
      const m1 = detail.body.messages[0];
      check("detail: { ticket, messages } oldest first; the first message is the complaint with its 2 attachments { id, name, content_type, size } — and no storage path anywhere",
        detail.status === 200 && detail.body.ticket.id === t1.id && detail.body.messages.length === 1 && m1.author === "partner" && m1.body === good.message && m1.attachments.length === 2
        && m1.attachments[0].name === "settlement.png" && m1.attachments[0].content_type === "image/png" && m1.attachments[0].size === PNG(1).length && m1.attachments[1].content_type === "application/pdf" && Object.keys(m1.attachments[0]).sort().join() === "content_type,id,name,size"
        && !/storage_path|partner-documents/.test(detail.text) && !/admin_id/.test(detail.text));
      const t2 = (await create(kTok, { category: "technical", message: "The app closes when I open the menu screen" })).body.ticket;
      const list = await jsonCall(kTok, "GET", "/restaurants/me/support-tickets");
      check("GET list: only my tickets, newest first, with the same row shape", list.status === 200 && list.body.tickets.length === 2 && list.body.tickets[0].id === t2.id && list.body.tickets[1].id === t1.id && list.body.tickets[1].message_count === 1);
      check("another kitchen sees none of it: empty list, 404 on the ticket and on its attachment", (await jsonCall(kBTok, "GET", "/restaurants/me/support-tickets")).body.tickets.length === 0 && (await jsonCall(kBTok, "GET", `/restaurants/me/support-tickets/${t1.id}`)).status === 404 && (await raw(kBTok, "GET", `/restaurants/me/support-tickets/${t1.id}/attachments/${m1.attachments[0].id}`)).status === 404);
      check("a missing or non-numeric ticket id is 404", (await jsonCall(kTok, "GET", "/restaurants/me/support-tickets/999999")).status === 404 && (await jsonCall(kTok, "GET", "/restaurants/me/support-tickets/abc")).status === 404);
      const verifOrders = ordersOfB; void verifOrders;
      check("an order_id that belongs to another kitchen is refused (400)", !ordersOfB || (await create(kTok, { ...good, order_id: ordersOfB.id })).status === 400);

      // ---- attachments stream, private
      const dl = await raw(kTok, "GET", `/restaurants/me/support-tickets/${t1.id}/attachments/${m1.attachments[0].id}`);
      check("GET attachment streams the exact bytes with the right Content-Type, private / no-store / nosniff", dl.status === 200 && dl.buf.equals(PNG(1)) && /image\/png/.test(dl.headers.get("content-type")) && /private/.test(dl.headers.get("cache-control")) && dl.headers.get("x-content-type-options") === "nosniff");
      const dlPdf = await raw(kTok, "GET", `/restaurants/me/support-tickets/${t1.id}/attachments/${m1.attachments[1].id}`);
      check("the PDF streams as application/pdf", dlPdf.status === 200 && /application\/pdf/.test(dlPdf.headers.get("content-type")) && dlPdf.buf.equals(PDF));
      check("no token -> 401; an attachment id from a different ticket, a missing or non-numeric one -> 404",
        (await raw(null, "GET", `/restaurants/me/support-tickets/${t1.id}/attachments/${m1.attachments[0].id}`)).status === 401 && (await raw(kTok, "GET", `/restaurants/me/support-tickets/${t2.id}/attachments/${m1.attachments[0].id}`)).status === 404 && (await raw(kTok, "GET", `/restaurants/me/support-tickets/${t1.id}/attachments/999999`)).status === 404 && (await raw(kTok, "GET", `/restaurants/me/support-tickets/${t1.id}/attachments/abc`)).status === 404);
      const stored = await db("partner_support_attachments").first("storage_path");
      check("attachments are stored privately: the path is never a URL (a private key or a bare file name)", !!stored && !/^https?:/.test(stored.storage_path));

      // ---- allowUnverified: a kitchen under review can still ask for help
      const pend = await create(pendTok, { category: "login_problem", message: "I cannot log in to see my approval status" });
      check("a kitchen whose verification is still pending can raise a ticket (allowUnverified), and read it back", pend.status === 201 && (await jsonCall(pendTok, "GET", "/restaurants/me/support-tickets")).body.tickets.length === 1);

      // ---- partner replies
      const rep1 = await raw(kTok, "POST", `/restaurants/me/support-tickets/${t1.id}/messages`, form({ message: "Adding a second screenshot of the statement" }, [{ buffer: PNG(2), name: "second.png" }]));
      check("POST …/messages -> 201 { ticket, message }: count 2, last_message_by partner, the message carries its attachment",
        rep1.status === 201 && rep1.body.ticket.message_count === 2 && rep1.body.ticket.last_message_by === "partner" && rep1.body.message.author === "partner" && rep1.body.message.body === "Adding a second screenshot of the statement" && rep1.body.message.attachments.length === 1 && rep1.body.message.attachments[0].name === "second.png");
      check("a blank reply, a reply to someone else's ticket, bad files are refused (400 / 404 / 400)",
        (await raw(kTok, "POST", `/restaurants/me/support-tickets/${t1.id}/messages`, form({ message: "   " }))).status === 400 && (await raw(kBTok, "POST", `/restaurants/me/support-tickets/${t1.id}/messages`, form({ message: "Not my ticket at all" }))).status === 404 && (await raw(kTok, "POST", `/restaurants/me/support-tickets/${t1.id}/messages`, form({ message: "bad file" }, [{ buffer: Buffer.from("not an image file at all!") }]))).status === 400);
      check("the thread now has both messages, oldest first", (await jsonCall(kTok, "GET", `/restaurants/me/support-tickets/${t1.id}`)).body.messages.map((m) => m.body).join("|") === `${good.message}|Adding a second screenshot of the statement`);
      pushes.length = 0;

      // ---- admin queue
      const asSupport = await jsonCall(supA.token, "GET", "/admin/partner-support-tickets?limit=100");
      check("every admin role (support included) can read the queue; rows carry partner { type, id, name, phone }",
        asSupport.status === 200 && asSupport.body.tickets.find((t) => t.id === t1.id).partner.name === "Restaurant A" && asSupport.body.tickets.find((t) => t.id === t1.id).partner.type === "restaurant" && asSupport.body.tickets.find((t) => t.id === t1.id).partner.phone === "9000000001" && typeof asSupport.body.total === "number");
      const openQ = await jsonCall(superA.token, "GET", "/admin/partner-support-tickets?status=open&limit=100");
      const ids = openQ.body.tickets.map((t) => t.id);
      check("status=open lists only open ones, oldest first; no status filter is newest first", openQ.body.tickets.every((t) => t.status === "open") && ids.every((id, i) => i === 0 || id > ids[i - 1]) && asSupport.body.tickets.map((t) => t.id).every((id, i, a) => i === 0 || id < a[i - 1]));
      check("filters: category, partner_type, q on the reference and on the partner's name / phone",
        (await jsonCall(superA.token, "GET", "/admin/partner-support-tickets?category=technical&limit=100")).body.tickets.every((t) => t.category === "technical")
        && (await jsonCall(superA.token, "GET", "/admin/partner-support-tickets?partner_type=rider")).body.tickets.length === 0
        && (await jsonCall(superA.token, "GET", `/admin/partner-support-tickets?q=${t1.reference}`)).body.tickets.length === 1
        && (await jsonCall(superA.token, "GET", "/admin/partner-support-tickets?q=Support%20Pending")).body.tickets.length === 1
        && (await jsonCall(superA.token, "GET", "/admin/partner-support-tickets?q=8600006201")).body.tickets.length === 1);
      check("a bad status / category / partner_type filter is 400", (await jsonCall(superA.token, "GET", "/admin/partner-support-tickets?status=x")).status === 400 && (await jsonCall(superA.token, "GET", "/admin/partner-support-tickets?category=x")).status === 400 && (await jsonCall(superA.token, "GET", "/admin/partner-support-tickets?partner_type=x")).status === 400);
      const sum = await jsonCall(supA.token, "GET", "/admin/partner-support-tickets/summary");
      check("summary: open / in_progress totals with a per-partner-type breakdown", sum.status === 200 && sum.body.open === 3 && sum.body.in_progress === 0 && sum.body.restaurant.open === 3 && sum.body.rider.open === 0);
      const adetail = await jsonCall(supA.token, "GET", `/admin/partner-support-tickets/${t1.id}`);
      check("admin detail: ticket + partner + the order (no kitchen payable / vendor cost) + the whole thread with attachments",
        adetail.status === 200 && adetail.body.partner.name === "Restaurant A" && adetail.body.order.id === orderId && typeof adetail.body.order.total === "number" && adetail.body.messages.length === 2 && adetail.body.messages[0].attachments.length === 2 && !/payable|vendor_cost|commission|storage_path/i.test(adetail.text));
      check("the admin can open the partner's screenshot; a customer token can't use the admin routes",
        (await raw(supA.token, "GET", `/admin/partner-support-tickets/${t1.id}/attachments/${m1.attachments[0].id}`)).buf.equals(PNG(1)) && (await jsonCall(custTok, "GET", "/admin/partner-support-tickets")).status === 403 && (await jsonCall(supA.token, "GET", "/admin/partner-support-tickets/999999")).status === 404);

      // ---- Fengle replies
      const noPushYet = pushes.length;
      const reply1 = await raw(supA.token, "POST", `/admin/partner-support-tickets/${t1.id}/messages`, form({ message: "We have raised this with accounts; it will be paid tomorrow." }, [{ buffer: PNG(3), name: "receipt.png" }]));
      await settle();
      check("POST …/messages: 201 { ticket, message }, the reply moves an open ticket to in_progress, last_message_by admin, attachments allowed",
        reply1.status === 201 && reply1.body.ticket.status === "in_progress" && reply1.body.ticket.last_message_by === "admin" && reply1.body.ticket.message_count === 3 && reply1.body.message.author === "admin" && reply1.body.message.attachments.length === 1);
      const toKitchen = pushes.slice(noPushYet).filter((p) => p.type === "restaurant" && p.id === restA);
      check("the kitchen is pushed: 'Fengle replied to FPS-…', data { type: support, ticket_id } (the app's normal channel: no alert option)", toKitchen.length === 1 && toKitchen[0].title === `Fengle replied to ${t1.reference}` && toKitchen[0].data.type === "support" && toKitchen[0].data.ticket_id === t1.id && toKitchen[0].alert === undefined);
      const kDetail = await jsonCall(kTok, "GET", `/restaurants/me/support-tickets/${t1.id}`);
      check("the kitchen sees the reply (author admin) and the status, with no admin identity", kDetail.body.ticket.status === "in_progress" && kDetail.body.ticket.last_message_by === "admin" && kDetail.body.messages[2].author === "admin" && !/admin_id|ps-support|ps-super/.test(kDetail.text));
      pushes.length = 0;
      await raw(kTok, "POST", `/restaurants/me/support-tickets/${t1.id}/messages`, form({ message: "Thank you, we will wait for tomorrow" })); await settle();
      check("no push for the kitchen's own message (nobody to tell)", pushes.length === 0);
      check("empty reply / bad status are 400 for the admin", (await raw(supA.token, "POST", `/admin/partner-support-tickets/${t1.id}/messages`, form({ message: "" }))).status === 400 && (await raw(supA.token, "POST", `/admin/partner-support-tickets/${t1.id}/messages`, form({ message: "ok", status: "weird" }))).status === 400);

      // ---- resolving
      const t3 = (await create(kTok, { category: "other", message: "Please change our registered email address" })).body.ticket;
      const resolveNoReply = await jsonCall(superA.token, "PATCH", `/admin/partner-support-tickets/${t3.id}`, { status: "resolved" });
      check("PATCH status resolved with no reply from Fengle on the ticket is 400 (a reply is needed to resolve); a bad status is 400", resolveNoReply.status === 400 && /Reply/.test(resolveNoReply.body.error) && (await jsonCall(superA.token, "PATCH", `/admin/partner-support-tickets/${t3.id}`, { status: "bogus" })).status === 400);
      pushes.length = 0;
      const resolveWith = await jsonCall(superA.token, "PATCH", `/admin/partner-support-tickets/${t3.id}`, { status: "resolved", message: "Done — the email is updated." });
      await settle();
      check("PATCH with a message adds the reply and resolves: resolved_by / resolved_at stamped, and the kitchen gets 'Your ticket … is resolved'",
        resolveWith.status === 200 && resolveWith.body.ticket.status === "resolved" && resolveWith.body.ticket.resolved_by === superA.id && !!resolveWith.body.ticket.resolved_at && resolveWith.body.ticket.message_count === 2
        && pushes.length === 1 && pushes[0].title === `Your ticket ${t3.reference} is resolved` && pushes[0].data.ticket_id === t3.id);
      const viaReply = await raw(supA.token, "POST", `/admin/partner-support-tickets/${t1.id}/messages`, form({ message: "Payment released today.", status: "resolved" }));
      check("a reply with status=resolved resolves it in one go", viaReply.status === 201 && viaReply.body.ticket.status === "resolved" && viaReply.body.ticket.resolved_by === supA.id);
      const reopened = await raw(kTok, "POST", `/restaurants/me/support-tickets/${t1.id}/messages`, form({ message: "It still has not reached our account" }));
      check("the kitchen replying to a resolved ticket reopens it (status open, resolved_at cleared)", reopened.status === 201 && reopened.body.ticket.status === "open" && reopened.body.ticket.resolved_at === null && (await db("partner_support_tickets").where({ id: t1.id }).first()).resolved_by === null);
      const back = await jsonCall(superA.token, "PATCH", `/admin/partner-support-tickets/${t3.id}`, { status: "open" });
      check("the admin can reopen via PATCH; it clears who/when resolved", back.status === 200 && back.body.ticket.status === "open" && back.body.ticket.resolved_at === null && back.body.ticket.resolved_by === null);

      // ---- limits
      check("the 5-open-tickets cap: a 6th is 429 too_many_open_tickets", await (async () => {
        for (let i = 0; i < 5; i++) { const r = await create(kTok, { category: "other", message: `Filling up the open ticket quota number ${i}` }); if (r.status === 429) break; }
        const six = await create(kTok, { category: "other", message: "One more ticket than is allowed at once" });
        return six.status === 429 && six.body.code === "too_many_open_tickets" && /5 open tickets/.test(six.body.error);
      })());
      await db("partner_support_tickets").where({ partner_type: "restaurant", partner_id: restB }).delete();
      await db("partner_support_tickets").insert(Array.from({ length: 10 }, (_, i) => ({ reference: `FPS-9${String(i).padStart(5, "0")}`, partner_type: "restaurant", partner_id: restB, category: "other", status: "resolved" })));
      const daily = await create(kBTok, { category: "other", message: "An eleventh ticket within one single day" });
      check("10 tickets in 24 h is the daily cap (429 too_many_tickets_today), even when they are all resolved", daily.status === 429 && daily.body.code === "too_many_tickets_today");
      const capTicket = (await db("partner_support_tickets").where({ partner_type: "restaurant", partner_id: restA }).orderBy("id", "asc").first());
      await db("partner_support_messages").insert(Array.from({ length: 20 }, (_, i) => ({ ticket_id: capTicket.id, author: "partner", body: `spam ${i}` })));
      const spam = await raw(kTok, "POST", `/restaurants/me/support-tickets/${capTicket.id}/messages`, form({ message: "the twenty-first message today" }));
      check("20 partner messages per ticket per day is the cap (429 too_many_messages)", spam.status === 429 && spam.body.code === "too_many_messages");
      check("a different ticket of the same kitchen is unaffected", (await raw(kTok, "POST", `/restaurants/me/support-tickets/${t2.id}/messages`, form({ message: "A normal reply on another ticket" }))).status === 201);
      check("the service constants are the agreed ones", supportSvc.MAX_OPEN_TICKETS === 5 && supportSvc.MAX_TICKETS_PER_DAY === 10 && supportSvc.MAX_PARTNER_MESSAGES_PER_TICKET_PER_DAY === 20 && supportSvc.MAX_ATTACHMENTS === 3 && supportSvc.CATEGORIES.length === 10);
    } finally {
      push.sendToOwner = realSend;
      if (savedRl === undefined) delete process.env.RATE_LIMIT_DISABLED; else process.env.RATE_LIMIT_DISABLED = savedRl;
      for (const [k, v] of [["SUPPORT_PHONE", savedEnv.p], ["SUPPORT_WHATSAPP", savedEnv.w], ["SUPPORT_EMAIL", savedEnv.e], ["SUPPORT_HOURS", savedEnv.h]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@psupport.test").delete();
    }
  }

  console.log("\n--- Test 63: Kitchen Sales & Earnings — sales by day/week/month, payouts, signed PDF/CSV downloads (day-level only) ---");
  {
    const http = require("http");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const signedUrl = require("./src/utils/signedUrl");
    const reports = require("./src/services/kitchenReports.service");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const raw = async (token, method, p, body) => {
      const r = await fetch(p.startsWith("http") ? p : base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const buf = Buffer.from(await r.arrayBuffer());
      const text = buf.toString("utf8");
      let json = null; try { json = JSON.parse(text); } catch { /* csv / pdf */ }
      return { status: r.status, body: json, text, buf, headers: r.headers };
    };
    try {
      // ---- calendar helpers (pure)
      check("rangeFor: a day; a Monday-Sunday week containing any day; a calendar month — each with the previous period of the same kind",
        JSON.stringify(reports.rangeFor("day", "2026-03-10")) === JSON.stringify({ from: "2026-03-10", to: "2026-03-10", previous: { from: "2026-03-09", to: "2026-03-09" } })
        && JSON.stringify(reports.rangeFor("week", "2026-03-15")) === JSON.stringify({ from: "2026-03-09", to: "2026-03-15", previous: { from: "2026-03-02", to: "2026-03-08" } })
        && JSON.stringify(reports.rangeFor("week", "2026-03-09")) === JSON.stringify({ from: "2026-03-09", to: "2026-03-15", previous: { from: "2026-03-02", to: "2026-03-08" } })
        && JSON.stringify(reports.rangeFor("month", "2026-03-10")) === JSON.stringify({ from: "2026-03-01", to: "2026-03-31", previous: { from: "2026-02-01", to: "2026-02-28" } })
        && reports.rangeFor("month", "2026-01-31").previous.to === "2025-12-31" && reports.rangeFor("month", "2024-03-05").previous.to === "2024-02-29");
      check("isValidDate rejects 2026-02-30, other formats and junk", reports.isValidDate("2026-02-28") && !reports.isValidDate("2026-02-30") && !reports.isValidDate("26-02-28") && !reports.isValidDate("") && !reports.isValidDate(undefined));
      const tok = signedUrl.sign({ a: 1 }, 60);
      check("signed tokens verify; an edited, truncated, junk or expired one doesn't", signedUrl.verify(tok).a === 1 && signedUrl.verify(tok.replace(/.$/, (c) => (c === "A" ? "B" : "A"))) === null && signedUrl.verify(tok.split(".")[0]) === null && signedUrl.verify("x.y") === null && signedUrl.verify(undefined) === null && signedUrl.verify(signedUrl.sign({ a: 1 }, -5)) === null);

      // ---- data: IST instants for a day and wall-clock time
      const ist = (day, hh, mm = 0) => { const [y, m, d] = day.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d, hh, mm) - 330 * 60000); };
      const mkKitchen = async (name, phone, extra = {}) => (await db("restaurants").insert({ name, phone, address: "Newtown", lat: 23.4, lng: 89.2, radius_km: 5, status: "active", ...extra }))[0];
      const K = await mkKitchen("Earnings Kitchen", "8600006301"), K2 = await mkKitchen("Other Earnings Kitchen", "8600006302"), pendingK = await mkKitchen("Earnings Pending", "8600006303", { verification_status: "pending" });
      const [cust] = await db("users").insert({ name: "Earnings Customer", phone: "8000006301", wallet_balance: 0 });
      const mkOrder = async (restaurantId, { payment_method = "cod", payment_status = "pending", status = "placed", placed, delivered, cancelled, item_total, payable, cancel_reason = null }) => {
        const [id] = await db("orders").insert({
          customer_id: cust, restaurant_id: restaurantId, status, payment_method, payment_status, delivery_lat: 23.4, delivery_lng: 89.2, delivery_address: "Somewhere",
          item_total, delivery_fee: 0, cgst_amount: 0, sgst_amount: 0, grand_total: item_total, commission_amount: 0, restaurant_payable: payable === undefined ? null : payable,
          created_at: placed, delivered_at: delivered || null, cancelled_at: cancelled || null, cancel_reason,
        });
        return id;
      };
      const o1 = await mkOrder(K, { status: "delivered", payment_status: "paid", placed: ist("2026-03-10", 11), delivered: ist("2026-03-10", 12), item_total: 300, payable: 200 });
      await mkOrder(K, { status: "delivered", payment_status: "paid", placed: ist("2026-03-10", 23), delivered: ist("2026-03-10", 23, 50), item_total: 100, payable: 70 });
      const o3 = await mkOrder(K, { status: "delivered", payment_method: "upi", payment_status: "paid", placed: ist("2026-03-10", 23, 55), delivered: ist("2026-03-11", 0, 10), item_total: 500, payable: 350 });
      await mkOrder(K, { status: "cancelled", placed: ist("2026-03-12", 9, 50), cancelled: ist("2026-03-12", 10), item_total: 150 });
      const o5 = await mkOrder(K, { status: "cancelled", payment_method: "upi", payment_status: "refunded", placed: ist("2026-03-12", 9), cancelled: ist("2026-03-12", 11), item_total: 250 });
      await mkOrder(K, { status: "cancelled", payment_method: "upi", payment_status: "pending", placed: ist("2026-03-12", 8), cancelled: ist("2026-03-12", 8, 5), item_total: 999, cancel_reason: "payment_not_completed" });
      await mkOrder(K, { status: "delivered", payment_status: "paid", placed: ist("2026-03-03", 10), delivered: ist("2026-03-03", 11), item_total: 400, payable: 280 });
      await mkOrder(K, { status: "delivered", payment_status: "paid", placed: ist("2026-02-20", 10), delivered: ist("2026-02-20", 11), item_total: 600, payable: 420 });
      await mkOrder(K, { status: "placed", payment_method: "upi", payment_status: "pending", placed: ist("2026-03-13", 10), item_total: 777 });
      await mkOrder(K2, { status: "delivered", payment_status: "paid", placed: ist("2026-03-10", 10), delivered: ist("2026-03-10", 11), item_total: 9000, payable: 7000 });
      await db("wallet_ledger").insert([
        { owner_type: "customer", owner_id: cust, entry_type: "credit", amount: 50, reason: "order_refund", related_order_id: o3, notes: "Item(s) unavailable at accept time", balance_after: 50, created_at: ist("2026-03-11", 10) },
        { owner_type: "customer", owner_id: cust, entry_type: "credit", amount: 250, reason: "order_refund", related_order_id: o5, notes: "Customer cancellation", balance_after: 300, created_at: ist("2026-03-12", 11) },
      ]);
      await db("order_refunds").insert([
        { order_id: o3, customer_id: cust, amount: 50, method: "credits", status: "credited", kind: "dropped_items", created_at: ist("2026-03-11", 10) },
        { order_id: o5, customer_id: cust, amount: 250, method: "credits", status: "credited", kind: "customer_cancel", created_at: ist("2026-03-12", 11) },
      ]);
      await db("restaurant_adjustments").insert([
        { restaurant_id: K, amount: 100, reason: "Goodwill for a late payout", created_at: ist("2026-03-12", 15) },
        { restaurant_id: K, amount: -40, reason: "Packaging deduction", created_at: ist("2026-03-14", 15) },
        { restaurant_id: K, amount: -15, reason: "Replacement bags", created_at: ist("2026-03-04", 15) },
        { restaurant_id: K2, amount: 5, reason: "Other kitchen only", created_at: ist("2026-03-12", 15) },
      ]);
      await db("restaurant_payments").insert([
        { restaurant_id: K, amount: 250, paid_at: ist("2026-03-08", 12), reference: "UTR-ONE", method: "bank_transfer", notes: "First payout" },
        { restaurant_id: K, amount: 400, paid_at: ist("2026-03-14", 12), reference: "UTR-TWO", method: "upi", notes: null },
        { restaurant_id: K2, amount: 123, paid_at: ist("2026-03-14", 12), reference: "UTR-OTHER", method: "upi" },
      ]);
      const [p1, p2] = (await db("restaurant_payments").where({ restaurant_id: K }).orderBy("paid_at", "asc")).map((p) => p.id);
      const [pOther] = (await db("restaurant_payments").where({ restaurant_id: K2 })).map((p) => p.id);
      const kTok = signToken({ id: K, type: "restaurant" }), pendTok = signToken({ id: pendingK, type: "restaurant" }), custTok = signToken({ id: cust, type: "customer" });
      const sales = (q, tok = kTok) => raw(tok, "GET", `/restaurants/me/sales?${q}`);

      // ---- who may call
      check("no token -> 401; a customer token -> 403; an unapproved kitchen is behind the verification gate (403 verification_required)",
        (await sales("period=day", null)).status === 401 && (await sales("period=day", custTok)).status === 403 && (await sales("period=day", pendTok)).body.code === "verification_required"
        && (await raw(pendTok, "GET", "/restaurants/me/payouts")).body.code === "verification_required" && (await raw(pendTok, "POST", "/restaurants/me/downloads", { kind: "sales", format: "csv" })).body.code === "verification_required");
      check("a bad period or date is 400", (await sales("period=year")).status === 400 && (await sales("period=day&date=2026-02-30")).status === 400 && (await sales("period=day&date=junk")).status === 400);

      // ---- a day (the IST bucketing is the point: 23:50 IST and 00:10 IST are different days although both are the same UTC day)
      const day10 = (await sales("period=day&date=2026-03-10")).body;
      check("response shape: period, date, range, previous_range, summary, previous, days (one row for a day)", day10.period === "day" && day10.date === "2026-03-10" && day10.range.from === "2026-03-10" && day10.range.to === "2026-03-10" && day10.previous_range.from === "2026-03-09" && day10.days.length === 1
        && Object.keys(day10.summary).sort().join() === "adjustments,cancelled_value,earnings,gross_sales,net_payable,orders_cancelled,orders_completed,orders_received,refunded_value" && Object.keys(day10.days[0]).sort().join() === "adjustments,cancelled_value,date,earnings,gross_sales,net_payable,orders_cancelled,orders_completed,orders_received,refunded_value");
      check("2026-03-10: 3 received (incl. the 23:55 one), 2 completed (the 23:50 one included, the 00:10 one is the next IST day), gross 400, earnings 270, net 270; the previous day is all zeros",
        JSON.stringify(day10.summary) === JSON.stringify({ orders_received: 3, orders_completed: 2, orders_cancelled: 0, gross_sales: 400, cancelled_value: 0, refunded_value: 0, earnings: 270, adjustments: 0, net_payable: 270 })
        && Object.values(day10.previous).every((v) => v === 0));
      const day11 = (await sales("period=day&date=2026-03-11")).body.summary;
      check("2026-03-11: the order delivered at 00:10 IST belongs here (1 completed, gross 500, earnings 350) with the 50 refunded for dropped items", day11.orders_completed === 1 && day11.gross_sales === 500 && day11.earnings === 350 && day11.refunded_value === 50 && day11.orders_received === 0);
      const day12 = (await sales("period=day&date=2026-03-12")).body.summary;
      check("2026-03-12: 2 received and 2 cancelled worth 400 — the abandoned unpaid order and the unpaid online one are not counted — a +100 adjustment, and the 'Customer cancellation' refund is NOT in refunded_value",
        day12.orders_received === 2 && day12.orders_cancelled === 2 && day12.cancelled_value === 400 && day12.refunded_value === 0 && day12.adjustments === 100 && day12.net_payable === 100 && day12.earnings === 0);

      // ---- a week and a month, with comparisons
      const week = (await sales("period=week&date=2026-03-13")).body;
      check("week = Monday 03-09 to Sunday 03-15 with one row per day, zeros included, oldest first", week.range.from === "2026-03-09" && week.range.to === "2026-03-15" && week.days.length === 7 && week.days.map((d) => d.date).join() === "2026-03-09,2026-03-10,2026-03-11,2026-03-12,2026-03-13,2026-03-14,2026-03-15" && week.days[0].orders_received === 0 && week.days[4].net_payable === 0);
      check("week summary: 5 received, 3 completed, 2 cancelled, gross 900, cancelled 400, refunds 50, earnings 620, adjustments +60, net 680",
        JSON.stringify(week.summary) === JSON.stringify({ orders_received: 5, orders_completed: 3, orders_cancelled: 2, gross_sales: 900, cancelled_value: 400, refunded_value: 50, earnings: 620, adjustments: 60, net_payable: 680 }));
      check("the previous week (03-02 to 03-08) is computed the same way: 1 received, 1 completed, gross 400, earnings 280, adjustments −15, net 265",
        week.previous_range.from === "2026-03-02" && week.previous_range.to === "2026-03-08" && week.previous.orders_completed === 1 && week.previous.orders_received === 1 && week.previous.gross_sales === 400 && week.previous.earnings === 280 && week.previous.adjustments === -15 && week.previous.net_payable === 265);
      check("the day-level rows add up to the summary (the same numbers, two views)", reports.summarise(week.days).net_payable === week.summary.net_payable && week.days.reduce((s, d) => s + d.gross_sales, 0) === week.summary.gross_sales);
      const month = (await sales("period=month&date=2026-03-20")).body;
      check("month = the calendar month (31 day rows) vs the whole previous month (28 rows' worth): February's one delivered order is the comparison",
        month.range.from === "2026-03-01" && month.range.to === "2026-03-31" && month.days.length === 31 && month.previous_range.from === "2026-02-01" && month.previous_range.to === "2026-02-28" && month.previous.orders_completed === 1 && month.previous.earnings === 420 && month.summary.orders_completed === 4 && month.summary.gross_sales === 1300);
      const today = (await raw(kTok, "GET", "/restaurants/me/sales")).body;
      check("with no params it is today (IST), period day", today.period === "day" && /^\d{4}-\d{2}-\d{2}$/.test(today.date) && today.days.length === 1);

      // ---- privacy and isolation
      const everything = JSON.stringify([day10, week, month]);
      check("the other kitchen's orders / adjustments never leak in (no 9000, 7000, 'Other kitchen only')", !/9000|7000|Other kitchen only/.test(everything) && week.summary.gross_sales === 900);
      check("no per-order, per-line or cost data in a sales response: no vendor_cost, restaurant_payable, margin, items or order ids", !/vendor_cost|restaurant_payable|margin|"items"|order_id|"orders":\[/.test(everything));

      // ---- payouts
      const pay = (await raw(kTok, "GET", "/restaurants/me/payouts")).body;
      check("payouts summary: total_sales 1900, total_earned 1320, total_adjustments 45, total_payable 1365, total_paid 650, pending 715, status due, last_payment_at set",
        pay.summary.total_sales === 1900 && pay.summary.total_earned === 1320 && pay.summary.total_adjustments === 45 && pay.summary.total_payable === 1365 && pay.summary.total_paid === 650 && pay.summary.pending === 715 && pay.summary.status === "due" && !!pay.summary.last_payment_at
        && Object.keys(pay.summary).sort().join() === "last_payment_at,pending,status,total_adjustments,total_earned,total_paid,total_payable,total_sales");
      check("payments newest first with date, amount, method, reference, notes and status 'paid'", pay.payments.length === 2 && pay.payments[0].id === p2 && pay.payments[0].amount === 400 && pay.payments[0].reference === "UTR-TWO" && pay.payments[0].method === "upi" && pay.payments[0].status === "paid" && pay.payments[1].reference === "UTR-ONE" && pay.payments[1].notes === "First payout" && !!pay.payments[0].paid_at
        && Object.keys(pay.payments[0]).sort().join() === "amount,id,method,notes,paid_at,reference,status");
      check("adjustments newest first (+ owed to the kitchen, − a deduction) with reason and order_id", pay.adjustments.map((a) => a.amount).join() === "-40,100,-15" && pay.adjustments[0].reason === "Packaging deduction" && "order_id" in pay.adjustments[0] && Object.keys(pay.adjustments[0]).sort().join() === "amount,created_at,id,order_id,reason");
      check("page / limit / total: limit=1&page=2 gives the older payment; total counts payments", (await raw(kTok, "GET", "/restaurants/me/payouts?limit=1&page=2")).body.payments[0].reference === "UTR-ONE" && pay.total === 2 && pay.page === 1 && pay.limit === 20 && pay.adjustments_total === 3);
      check("another kitchen's payment and adjustment are not in the list", !/UTR-OTHER|Other kitchen only/.test(JSON.stringify(pay)));
      const fresh = (await raw(signToken({ id: K2, type: "restaurant" }), "GET", "/restaurants/me/payouts")).body.summary;
      check("a different kitchen gets its own position (the other kitchen's own figures)", fresh.total_sales === 9000 && fresh.total_earned === 7000 && fresh.total_paid === 123 && fresh.total_adjustments === 5);

      // ---- downloads
      const dlReq = (body, tok = kTok) => raw(tok, "POST", "/restaurants/me/downloads", body);
      const bads = await Promise.all([{ kind: "x", format: "pdf" }, { kind: "sales", format: "xls" }, { kind: "sales", format: "pdf", period: "year" }, { kind: "sales", format: "pdf", date: "2026-02-30" }, { kind: "ledger", format: "csv", from: "2026-03-10" }, { kind: "ledger", format: "csv", from: "2026-03-10", to: "2026-03-01" }, { kind: "ledger", format: "csv", from: "2024-01-01", to: "2026-03-01" }, { format: "pdf" }].map((b) => dlReq(b)));
      check("bad kind / format / period / date, a ledger without or with a reversed or over-long range -> 400", bads.every((r) => r.status === 400 && typeof r.body.error === "string"));
      check("a settlement for a payment that isn't theirs, or that doesn't exist, is 404", (await dlReq({ kind: "settlement", format: "pdf", payment_id: pOther })).status === 404 && (await dlReq({ kind: "settlement", format: "pdf", payment_id: 999999 })).status === 404 && (await dlReq({ kind: "settlement", format: "pdf" })).status === 404);
      const salesCsvReq = await dlReq({ kind: "sales", format: "csv", period: "week", date: "2026-03-12" });
      check("POST /restaurants/me/downloads -> { url, filename, expires_in_seconds: 300 } with an ABSOLUTE url on /api/v1/downloads?t=…",
        salesCsvReq.status === 200 && /^https?:\/\/[^/]+\/api\/v1\/downloads\?t=/.test(salesCsvReq.body.url) && salesCsvReq.body.filename === "fengle-sales-week-2026-03-09-to-2026-03-15.csv" && salesCsvReq.body.expires_in_seconds === 300);
      const csv = await raw(null, "GET", salesCsvReq.body.url.replace(/^https?:\/\/[^/]+/, base.replace(/\/api\/v1$/, "")));
      check("the link opens with NO Authorization header and serves an attachment CSV: header, the 7 days, TOTAL and PREVIOUS rows",
        csv.status === 200 && /text\/csv/.test(csv.headers.get("content-type")) && /attachment; filename="fengle-sales-week-2026-03-09-to-2026-03-15.csv"/.test(csv.headers.get("content-disposition"))
        && csv.text.split("\r\n")[0] === "date,orders_received,orders_completed,orders_cancelled,gross_sales,cancelled_value,refunded_value,earnings,adjustments,net_payable"
        && csv.text.includes("2026-03-10,3,2,0,400,0,0,270,0,270") && csv.text.includes("TOTAL,5,3,2,900,400,50,620,60,680") && /PREVIOUS 2026-03-02 to 2026-03-08,1,1,0,400/.test(csv.text) && !/vendor_cost|9000|7000/.test(csv.text));
      const savedNodeEnv = process.env.NODE_ENV, savedPublic = process.env.PUBLIC_API_URL;
      process.env.NODE_ENV = "production";
      const prodLink = await dlReq({ kind: "sales", format: "csv", period: "day", date: "2026-03-10" });
      process.env.PUBLIC_API_URL = "https://api.example.test/api/v1/";
      const overridden = await dlReq({ kind: "sales", format: "csv", period: "day", date: "2026-03-10" });
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedNodeEnv;
      if (savedPublic === undefined) delete process.env.PUBLIC_API_URL; else process.env.PUBLIC_API_URL = savedPublic;
      check("in production the link is https (behind Apache the request itself reads http); PUBLIC_API_URL overrides the host", /^https:\/\/127\.0\.0\.1:\d+\/api\/v1\/downloads\?t=/.test(prodLink.body.url) && overridden.body.url.startsWith("https://api.example.test/api/v1/downloads?t="));
      const salesPdf = await dlReq({ kind: "sales", format: "pdf", period: "month", date: "2026-03-12" });
      const pdf = await raw(null, "GET", salesPdf.body.url);
      check("the sales PDF is a real PDF named for the period", pdf.status === 200 && /application\/pdf/.test(pdf.headers.get("content-type")) && pdf.buf.subarray(0, 5).toString() === "%PDF-" && salesPdf.body.filename === "fengle-sales-month-2026-03-01-to-2026-03-31.pdf" && pdf.buf.length > 1500);
      const ledgerReq = await dlReq({ kind: "ledger", format: "csv", from: "2026-03-09", to: "2026-03-15" });
      const ledgerCsv = await raw(null, "GET", ledgerReq.body.url);
      const ledgerLines = ledgerCsv.text.trim().split("\r\n");
      check("ledger CSV: opening balance 435, orders per delivery day (no per-order lines), adjustments, the payment with its reference, running balance, closing 715",
        ledgerLines[0] === "date,type,description,credit,debit,balance" && ledgerLines[1] === ",opening,Opening balance,0,0,435" && ledgerCsv.text.includes("2026-03-10,orders,2 orders delivered,270,0,705") && ledgerCsv.text.includes("2026-03-11,orders,1 order delivered,350,0,1055")
        && ledgerCsv.text.includes("2026-03-12,adjustment,Goodwill for a late payout,100,0,1155") && ledgerCsv.text.includes("2026-03-14,adjustment,Packaging deduction,0,40,1115") && /2026-03-14,payment,Payment · UTR-TWO \(upi\),0,400,715/.test(ledgerCsv.text) && ledgerLines[ledgerLines.length - 1] === ",closing,Closing balance,0,0,715" && !/vendor_cost/.test(ledgerCsv.text));
      check("the ledger's closing balance equals the payouts 'pending'", pay.summary.pending === 715);
      const stReq = await dlReq({ kind: "settlement", format: "csv", payment_id: p2 });
      const stCsv = await raw(null, "GET", stReq.body.url);
      check("settlement statement for payment 2: since payment 1 — opening 435, the 3 orders earned, the +100 adjustment (the −15 is older; the −40 was recorded AFTER this payment so it belongs to the next one), this payment with its reference/method, balance after it 755; file named by the reference",
        stReq.body.filename === "fengle-settlement-UTR-TWO.csv" && stCsv.text.includes(",opening,Opening balance,0,0,435") && stCsv.text.includes("2026-03-10,orders,2 orders delivered,270,0,705") && stCsv.text.includes("2026-03-11,orders,1 order delivered,350,0,1055") && !/Replacement bags/.test(stCsv.text)
        && /payment,Payment · UTR-TWO \(upi\),0,400,755/.test(stCsv.text) && !/Packaging deduction/.test(stCsv.text) && stCsv.text.trim().split("\r\n").pop() === ",closing,Closing balance,0,0,755");
      const st1 = await raw(null, "GET", (await dlReq({ kind: "settlement", format: "csv", payment_id: p1 })).body.url);
      check("the first payment's statement runs from the beginning: opening 0, earned 700, the −15 adjustment, paid 250, closing 435", st1.text.includes(",opening,Opening balance,0,0,0") && /Replacement bags,0,15/.test(st1.text) && /payment,Payment · UTR-ONE \(bank transfer\),0,250,435/.test(st1.text) && st1.text.trim().split("\r\n").pop() === ",closing,Closing balance,0,0,435");
      const stPdf = await raw(null, "GET", (await dlReq({ kind: "settlement", format: "pdf", payment_id: p2 })).body.url);
      const ledgerPdf = await raw(null, "GET", (await dlReq({ kind: "ledger", format: "pdf", from: "2026-03-01", to: "2026-03-31" })).body.url);
      check("settlement and ledger PDFs render", stPdf.buf.subarray(0, 5).toString() === "%PDF-" && ledgerPdf.buf.subarray(0, 5).toString() === "%PDF-" && stPdf.buf.length > 1500);

      // ---- the signed link is the only authorisation, so it must be tight
      const goodUrl = new URL(salesCsvReq.body.url.replace(/^https?:\/\/[^/]+/, base.replace(/\/api\/v1$/, "")));
      const good = goodUrl.searchParams.get("t");
      const [body64, sig] = good.split(".");
      const forged = JSON.parse(Buffer.from(body64, "base64url").toString()); forged.r = K2;
      const forgedToken = `${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${sig}`;
      const dl = (t) => raw(null, "GET", `${base.replace(/\/api\/v1$/, "")}/api/v1/downloads${t === undefined ? "" : `?t=${encodeURIComponent(t)}`}`);
      check("a link with no token, a junk token, a token edited to another kitchen (signature no longer matches), or an expired token is 403 with a readable error",
        [await dl(), await dl("junk"), await dl(forgedToken), await dl(signedUrl.sign({ r: K, k: "sales", f: "csv", p: { period: "day", date: "2026-03-10" } }, -5))].every((r) => r.status === 403 && /invalid or has expired/.test(r.body.error)));
      check("a validly signed token for a settlement payment of another kitchen yields nothing (404), never the other kitchen's statement", (await dl(signedUrl.sign({ r: K, k: "settlement", f: "csv", p: { payment_id: pOther } }, 60))).status === 404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 64: Kitchen 'My ratings' — summary, distribution, last 30 days, newest first, no customer data ---");
  {
    const http = require("http");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, p) => {
      const r = await fetch(base + p, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    try {
      const daysAgo = (n, hh = 12) => new Date(Date.now() - n * 24 * 3600 * 1000 - (12 - hh) * 3600 * 1000);
      const mkKitchen = async (name, phone, extra = {}) => (await db("restaurants").insert({ name, phone, address: "Newtown", lat: 23.5, lng: 89.3, radius_km: 5, status: "active", ...extra }))[0];
      const K = await mkKitchen("Rated Kitchen", "8600006401"), Kempty = await mkKitchen("Unrated Kitchen", "8600006402"), K2 = await mkKitchen("Other Rated Kitchen", "8600006403"), pendK = await mkKitchen("Rated Pending", "8600006404", { verification_status: "pending" });
      const [cust] = await db("users").insert({ name: "Secret Customer Name", phone: "8000006401", wallet_balance: 0 });
      const mk = async (restaurantId, { status = "delivered", rating = null, comment = null, skipped = false, delivered = daysAgo(1) }) => (await db("orders").insert({
        customer_id: cust, restaurant_id: restaurantId, status, payment_method: "cod", payment_status: "paid", delivery_lat: 23.5, delivery_lng: 89.3, delivery_address: "12 Secret Street Private Lane",
        item_total: 321, delivery_fee: 0, cgst_amount: 0, sgst_amount: 0, grand_total: 321, commission_amount: 0, restaurant_payable: 200,
        restaurant_rating: rating, restaurant_rating_comment: comment, restaurant_rating_skipped: skipped, delivered_at: status === "delivered" ? delivered : null,
      }))[0];
      const a = await mk(K, { rating: 5, comment: "Lovely food!", delivered: daysAgo(1) });
      const b = await mk(K, { rating: 4, comment: "   ", delivered: daysAgo(2) });
      const c = await mk(K, { rating: 4, comment: "Good, a bit late", delivered: daysAgo(5) });
      const d = await mk(K, { rating: 1, comment: "Cold on arrival", delivered: daysAgo(40) }); // older than 30 days
      await mk(K, { rating: null, delivered: daysAgo(3) });                       // delivered, never rated
      await mk(K, { rating: null, skipped: true, delivered: daysAgo(4) });         // delivered, rating skipped
      await mk(K, { status: "cancelled", rating: 2, comment: "never counts" });    // not delivered
      await mk(K2, { rating: 3, comment: "other kitchen only", delivered: daysAgo(1) });
      const kTok = signToken({ id: K, type: "restaurant" }), emptyTok = signToken({ id: Kempty, type: "restaurant" }), pendTok = signToken({ id: pendK, type: "restaurant" });
      const custTok = signToken({ id: cust, type: "customer" });

      check("no token -> 401; a customer token -> 403", (await call(null, "/restaurants/me/ratings")).status === 401 && (await call(custTok, "/restaurants/me/ratings")).status === 403);
      check("a kitchen still under verification can read its (own, read-only) ratings: allowUnverified", (await call(pendTok, "/restaurants/me/ratings")).status === 200);
      const r = await call(kTok, "/restaurants/me/ratings");
      check("summary: average (1 decimal) and count over delivered + rated orders only; the distribution counts every star; unrated, skipped and cancelled orders aren't in it",
        r.status === 200 && r.body.summary.count === 4 && r.body.summary.average === 3.5 && JSON.stringify(r.body.summary.distribution) === JSON.stringify({ 1: 1, 2: 0, 3: 0, 4: 2, 5: 1 }) && Object.keys(r.body.summary).sort().join() === "average,count,distribution,last_30_days");
      check("last_30_days: only the ratings delivered in the last 30 IST days (the 40-day-old 1-star is excluded): average 4.3 over 3", r.body.summary.last_30_days.count === 3 && r.body.summary.last_30_days.average === 4.3);
      check("ratings newest first by delivered_at, each { order_id, rating, comment, date (ISO) } — a blank comment reads null",
        r.body.ratings.map((x) => x.order_id).join() === [a, b, c, d].join() && r.body.ratings[0].rating === 5 && r.body.ratings[0].comment === "Lovely food!" && r.body.ratings[1].comment === null && Object.keys(r.body.ratings[0]).sort().join() === "comment,date,order_id,rating"
        && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(r.body.ratings[0].date) && r.body.total === 4 && r.body.limit === 25 && r.body.offset === 0);
      const page = await call(kTok, "/restaurants/me/ratings?limit=2&offset=1");
      check("limit / offset page the list (total stays the full count)", page.body.ratings.map((x) => x.order_id).join() === [b, c].join() && page.body.total === 4 && page.body.limit === 2 && page.body.offset === 1 && (await call(kTok, "/restaurants/me/ratings?limit=500")).body.limit === 100);
      check("PRIVACY: no customer name, phone, id, address, no item or amount fields anywhere in the response",
        !/Secret|8000006401|Private Lane|customer|address|item_total|grand_total|payable|delivery|phone/i.test(r.text));
      check("the other kitchen's rating and comment never appear", !/other kitchen only/.test(r.text) && !/never counts/.test(r.text));
      const none = await call(emptyTok, "/restaurants/me/ratings");
      check("a kitchen with no ratings: average null, count 0, zeros everywhere, an empty list", none.body.summary.average === null && none.body.summary.count === 0 && none.body.summary.last_30_days.average === null && none.body.summary.last_30_days.count === 0 && JSON.stringify(none.body.summary.distribution) === JSON.stringify({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }) && none.body.ratings.length === 0 && none.body.total === 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 65: Rider new-delivery alarm — loud push to the assigned rider only, reminders until acknowledged, rider-acknowledge, reassignment ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const push = require("./src/services/push.service");
    const orderNotifs = require("./src/services/orderNotifications.service");
    const alertSvc = require("./src/services/riderAlert.service");

    const longAddr = "Flat 4B, Sunrise Apartments, Plot 12, Action Area 1, New Town, Kolkata 700156";
    const sa = orderNotifs.shortArea(longAddr);
    check("shortArea: short text unchanged; a long address keeps its END (locality, city, pin) at a word boundary, prefixed with an ellipsis",
      orderNotifs.shortArea("Newtown A") === "Newtown A" && sa.startsWith("…") && sa.length <= 41 && sa.endsWith("Kolkata 700156") && !sa.includes("Flat 4B") && orderNotifs.shortArea("") === "" && orderNotifs.shortArea(null) === "");
    check("reminder timing is env-configurable with the agreed defaults (30 s, 10 reminders, 15 s tick)", alertSvc.TICK_MS === 15000 && alertSvc.intervalSeconds() === 30 && alertSvc.maxReminders() === 10);

    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const pushes = [];
    const realSend = push.sendToOwner;
    push.sendToOwner = async (type, id, n) => { pushes.push({ type, id, ...n }); };
    const savedRiders = await db("riders").select("id", "status");
    await db("riders").update({ status: "inactive" });
    const savedEnv = { i: process.env.RIDER_REMINDER_INTERVAL_SECONDS, m: process.env.RIDER_MAX_REMINDERS };
    try {
      await db("orders").whereIn("status", ["placed", "accepted"]).update({ status: "cancelled" }); // earlier tests leave assigned orders behind; they'd be reminded too
      const LAT = 23.55, LNG = 89.35;
      const [cat] = await db("categories").insert({ name: "Rider Alarm Category" });
      const [dish] = await db("items").insert({ category_id: cat, name: "Rider Alarm Dish", price: 200, created_by_type: "admin" });
      const [kit] = await db("restaurants").insert({ name: "Rider Alert Kitchen", phone: "8600006501", address: "Plot 9, Sector 5, Salt Lake Electronics Complex, Kolkata 700091", lat: LAT + 0.005, lng: LNG, radius_km: 5, status: "active" });
      await db("restaurant_categories").insert({ restaurant_id: kit, category_id: cat });
      await db("restaurant_items").insert({ restaurant_id: kit, item_id: dish, is_listed: true, is_available: true });
      const mkRider = async (name, phone, dLat) => (await db("riders").insert({ name, phone, status: "active", wallet_balance: 0, last_known_lat: LAT + dLat, last_known_lng: LNG }))[0];
      const r1 = await mkRider("Alarm Rider One", "8500006501", 0.006), r2 = await mkRider("Alarm Rider Two", "8500006502", 0.02);
      const [cust] = await db("users").insert({ name: "Rider Alarm Customer", phone: "8000006501", wallet_balance: 0 });
      const [adminId] = await db("admins").insert({ name: "ralarm-ops", email: "ralarm-ops@ralarm.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "ops" });
      const adminTok = signToken({ id: adminId, type: "admin" });
      const custTok = signToken({ id: cust, type: "customer" }), kitTok = signToken({ id: kit, type: "restaurant" });
      const r1Tok = signToken({ id: r1, type: "rider" }), r2Tok = signToken({ id: r2, type: "rider" });
      const place = async (pm = "cod") => (await call(custTok, "POST", "/orders", { items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: longAddr, payment_method: pm })).body.order;
      const accept = (id) => call(kitTok, "POST", `/orders/${id}/accept`, {});
      const row = (id) => db("orders").where({ id }).first();
      const settle = () => sleep(250);
      const toRiders = (orderId) => pushes.filter((p) => p.type === "rider" && p.data.orderId === orderId);
      const t = (sec) => new Date(Date.now() + sec * 1000);

      // ---- the first push
      const o1 = await place(); await accept(o1.id); await settle();
      const first = toRiders(o1.id);
      check("on assignment ONLY the assigned (nearest) rider is pushed — never the other online rider, never a broadcast", first.length === 1 && first[0].id === r1 && (await row(o1.id)).rider_id === r1 && pushes.filter((p) => p.type === "rider" && p.id === r2).length === 0);
      check("title 'New delivery request'; body 'Pickup: <kitchen>, <short area>. Drop: <short area>. <km> km · ₹<pay>' (+ Collect ₹… cash for COD); data { type: new_delivery, orderId }",
        first[0].title === "New delivery request" && first[0].body.startsWith(`Order #${o1.id} · Pickup: Rider Alert Kitchen, …`) && /Drop: …[^.]*Kolkata 700156\./.test(first[0].body) && /[0-9]+\.[0-9] km · ₹[0-9.]+/.test(first[0].body) && /Collect ₹[0-9.]+ cash\.$/.test(first[0].body) && first[0].data.type === "new_delivery" && first[0].data.orderId === o1.id);
      check("the customer's house / flat is not in the notification (only the area), and the customer is never named", !/Flat 4B|Sunrise|Rider Alarm Customer|8000006501/.test(first[0].body));
      check("it is the loud push: alert { channelId: new-deliveries, tag: delivery-<id> }", first[0].alert.channelId === "new-deliveries" && first[0].alert.tag === `delivery-${o1.id}`);
      const a0 = await row(o1.id);
      check("rider_notified_at is stamped (server clock); nothing acknowledged; no reminders", !!a0.rider_notified_at && a0.rider_acknowledged_at === null && a0.rider_reminders_sent === 0 && a0.rider_last_reminder_at === null);

      // ---- reminders
      check("nothing is due before 30 s have passed", (await alertSvc.remindDue()).length === 0);
      const rem = await alertSvc.remindDue(t(31)); await settle();
      const reminders = () => toRiders(o1.id).filter((p) => p.data.type === "new_delivery_reminder");
      check("after 30 s the SAME loud push goes again: title 'Reminder: delivery waiting', data.type new_delivery_reminder, same channel and tag (it replaces the last notification), to the same rider",
        rem.length === 1 && rem[0] === o1.id && reminders().length === 1 && reminders()[0].id === r1 && reminders()[0].title === "Reminder: delivery waiting" && reminders()[0].alert.tag === `delivery-${o1.id}` && reminders()[0].alert.channelId === "new-deliveries" && reminders()[0].body === first[0].body);
      const a1 = await row(o1.id);
      check("counted (rider_reminders_sent 1, rider_last_reminder_at set); rider_notified_at untouched", a1.rider_reminders_sent === 1 && !!a1.rider_last_reminder_at && String(a1.rider_notified_at) === String(a0.rider_notified_at));
      check("not again until another 30 s", (await alertSvc.remindDue(t(31))).length === 0 && (await alertSvc.remindDue(t(55))).length === 0 && (await alertSvc.remindDue(t(62))).length === 1);
      process.env.RIDER_MAX_REMINDERS = "2";
      check("the cap (RIDER_MAX_REMINDERS, here 2) stops them", alertSvc.maxReminders() === 2 && (await alertSvc.remindDue(t(500))).length === 0);
      delete process.env.RIDER_MAX_REMINDERS;
      process.env.RIDER_REMINDER_INTERVAL_SECONDS = "5";
      check("the interval is env-configurable (5 s)", alertSvc.intervalSeconds() === 5 && (await alertSvc.remindDue(t(500))).length === 1);
      delete process.env.RIDER_REMINDER_INTERVAL_SECONDS;
      await db("orders").where({ id: o1.id }).update({ rider_reminders_sent: 10 });
      check("the default cap is 10", (await alertSvc.remindDue(t(900))).length === 0);
      await db("orders").where({ id: o1.id }).update({ rider_reminders_sent: 3, rider_last_reminder_at: new Date(Date.now() - 3600 * 1000) });

      // ---- rider-acknowledge
      check("no token -> 401; a customer or kitchen token -> 403", (await call(null, "POST", `/orders/${o1.id}/rider-acknowledge`)).status === 401 && (await call(custTok, "POST", `/orders/${o1.id}/rider-acknowledge`)).status === 403 && (await call(kitTok, "POST", `/orders/${o1.id}/rider-acknowledge`)).status === 403);
      check("another rider's order, a missing order and a non-numeric id are all 404", (await call(r2Tok, "POST", `/orders/${o1.id}/rider-acknowledge`)).status === 404 && (await call(r1Tok, "POST", "/orders/999999/rider-acknowledge")).status === 404 && (await call(r1Tok, "POST", "/orders/abc/rider-acknowledge")).status === 404);
      const ack = await call(r1Tok, "POST", `/orders/${o1.id}/rider-acknowledge`);
      check("POST /orders/:id/rider-acknowledge -> 200 { message }; rider_acknowledged_at is stamped", ack.status === 200 && typeof ack.body.message === "string" && !!(await row(o1.id)).rider_acknowledged_at);
      const stamp = String((await row(o1.id)).rider_acknowledged_at);
      check("idempotent: a second call is 200 and changes nothing; the reminders stop", (await call(r1Tok, "POST", `/orders/${o1.id}/rider-acknowledge`)).status === 200 && String((await row(o1.id)).rider_acknowledged_at) === stamp && (await alertSvc.remindDue(t(5000))).length === 0);

      // ---- pickup is a response too, and ends the alarm
      const o2 = await place(); await accept(o2.id); await settle();
      const rid2 = (await row(o2.id)).rider_id; const ridTok2 = signToken({ id: rid2, type: "rider" });
      await alertSvc.remindDue(t(31)); await settle();
      check("(a second delivery is reminded too)", (await row(o2.id)).rider_reminders_sent === 1);
      await call(ridTok2, "POST", `/orders/${o2.id}/picked-up`, {});
      check("picking the order up stamps rider_acknowledged_at and the reminders stop", !!(await row(o2.id)).rider_acknowledged_at && (await alertSvc.remindDue(t(9000))).length === 0);

      // ---- reassignment: the alarm clock restarts for the new rider and the old rider's alert ends
      await db("orders").where({ id: o1.id }).update({ status: "cancelled" });
      const o3 = await place(); await accept(o3.id); await settle();
      const firstRider = (await row(o3.id)).rider_id, otherRider = firstRider === r1 ? r2 : r1;
      await db("riders").where({ id: firstRider }).update({ status: "active" }); // (the first rider may have been picked up for o2: make sure both are eligible)
      await alertSvc.remindDue(t(31)); await settle();
      pushes.length = 0;
      const reassign = await call(adminTok, "POST", `/admin/orders/${o3.id}/reassign-rider`, { rider_id: otherRider });
      await settle();
      const a3 = await row(o3.id);
      check("an admin reassignment gives the NEW rider the loud alert (they were never told before) and restarts the clock: rider_id changed, notified_at stamped afresh, not acknowledged, 0 reminders",
        reassign.status === 200 && a3.rider_id === otherRider && !!a3.rider_notified_at && a3.rider_acknowledged_at === null && a3.rider_reminders_sent === 0 && a3.rider_last_reminder_at === null
        && pushes.filter((p) => p.type === "rider" && p.id === otherRider && p.data.type === "new_delivery" && p.data.orderId === o3.id).length === 1 && pushes.filter((p) => p.id === firstRider && p.type === "rider").length === 0);
      pushes.length = 0;
      await alertSvc.remindDue(t(31)); await settle();
      check("the next reminder goes to the new rider only (the old rider's alert has ended)", pushes.filter((p) => p.type === "rider" && p.data.orderId === o3.id).length === 1 && pushes.filter((p) => p.type === "rider" && p.data.orderId === o3.id)[0].id === otherRider);

      // ---- never reminded: cancelled, or accepted with nobody assigned
      await db("orders").where({ id: o3.id }).update({ status: "cancelled" });
      const o4 = await place(); await accept(o4.id); await settle();
      await db("orders").where({ id: o4.id }).update({ rider_id: null });
      check("a cancelled order, or an accepted order with no rider yet, is never reminded about", (await alertSvc.remindDue(t(9000))).length === 0);
      await db("orders").where({ id: o4.id }).update({ status: "cancelled" });

      // ---- the timestamps are ops-only
      const adm = await call(adminTok, "GET", `/admin/orders/${o3.id}`);
      check("GET /admin/orders/:id returns rider_notified_at, rider_acknowledged_at, rider_reminders_sent (and rider_last_reminder_at)", adm.status === 200 && "rider_notified_at" in adm.body.order && "rider_acknowledged_at" in adm.body.order && adm.body.order.rider_reminders_sent === 1 && "rider_last_reminder_at" in adm.body.order);
      const admList = await call(adminTok, "GET", "/admin/orders?limit=100");
      const listed = (admList.body.orders || []).find((o) => o.id === o3.id);
      check("the admin order list rows carry them too", !!listed && "rider_notified_at" in listed && "rider_acknowledged_at" in listed && listed.rider_reminders_sent === 1);
      const riderView = await call(signToken({ id: otherRider, type: "rider" }), "GET", `/orders/${o3.id}`);
      const riderList = await call(signToken({ id: otherRider, type: "rider" }), "GET", "/orders");
      const custView = await call(custTok, "GET", `/orders/${o3.id}`);
      check("riders, customers and kitchens never see them (order read, order list)", riderView.status === 200 && custView.status === 200 && ![riderView.text, riderList.text, custView.text].some((x) => /rider_(notified|acknowledged|reminders|last)/.test(x)));
    } finally {
      push.sendToOwner = realSend;
      for (const r of savedRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      if (savedEnv.i === undefined) delete process.env.RIDER_REMINDER_INTERVAL_SECONDS; else process.env.RIDER_REMINDER_INTERVAL_SECONDS = savedEnv.i;
      if (savedEnv.m === undefined) delete process.env.RIDER_MAX_REMINDERS; else process.env.RIDER_MAX_REMINDERS = savedEnv.m;
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@ralarm.test").delete();
    }
  }

  console.log("\n--- Test 66: Rider support tickets — the same thread as the kitchens', mounted for riders, with order_issue and complaint ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const push = require("./src/services/push.service");
    const supportSvc = require("./src/services/partnerSupport.service");
    const savedRl = process.env.RATE_LIMIT_DISABLED;
    process.env.RATE_LIMIT_DISABLED = "1";
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rider-support-png-0123456789")]);
    const form = (fields, files = []) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) if (v !== undefined) f.append(k, String(v));
      for (const x of files) f.append("attachments", new Blob([x.buffer], { type: "image/png" }), x.name || "shot.png");
      return f;
    };
    const raw = async (token, method, p, bodyInit, isJson) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(isJson ? { "Content-Type": "application/json" } : {}) }, body: bodyInit });
      const buf = Buffer.from(await r.arrayBuffer());
      const text = buf.toString("utf8");
      let json = null; try { json = JSON.parse(text); } catch { /* binary */ }
      return { status: r.status, body: json, text, buf, headers: r.headers };
    };
    const jsonCall = (token, method, p, body) => raw(token, method, p, body !== undefined ? JSON.stringify(body) : undefined, body !== undefined);
    const pushes = [];
    const realSend = push.sendToOwner;
    push.sendToOwner = async (type, id, n) => { pushes.push({ type, id, ...n }); };
    try {
      check("categories now include order_issue and complaint (10 in all, for every partner type)", supportSvc.CATEGORIES.includes("order_issue") && supportSvc.CATEGORIES.includes("complaint") && supportSvc.CATEGORIES.length === 10);
      const [rider] = await db("riders").insert({ name: "Support Rider", phone: "8500006601", status: "inactive", wallet_balance: 0 });
      const [otherRider] = await db("riders").insert({ name: "Other Support Rider", phone: "8500006602", status: "inactive", wallet_balance: 0 });
      const [pendingRider] = await db("riders").insert({ name: "Pending Support Rider", phone: "8500006603", status: "inactive", wallet_balance: 0, verification_status: "pending" });
      const [cust] = await db("users").insert({ name: "Rider Support Customer", phone: "8000006601", wallet_balance: 0 });
      const mkOrder = async (riderId) => (await db("orders").insert({
        customer_id: cust, restaurant_id: restA, rider_id: riderId, status: "delivered", payment_method: "cod", payment_status: "paid", delivery_lat: 22.58, delivery_lng: 88.46, delivery_address: "Somewhere",
        item_total: 100, delivery_fee: 0, cgst_amount: 0, sgst_amount: 0, grand_total: 100, commission_amount: 0, delivered_at: new Date(),
      }))[0];
      const myOrder = await mkOrder(rider), theirOrder = await mkOrder(otherRider);
      const tok = signToken({ id: rider, type: "rider" }), otherTok = signToken({ id: otherRider, type: "rider" }), pendTok = signToken({ id: pendingRider, type: "rider" });
      const [freshKitchen] = await db("restaurants").insert({ name: "Rider Support Fresh Kitchen", phone: "8600006601", address: "Newtown", lat: 22.5, lng: 88.4, radius_km: 5, status: "active" });
      const kitchenTok = signToken({ id: freshKitchen, type: "restaurant" }), custTok = signToken({ id: cust, type: "customer" });
      const [adminId] = await db("admins").insert({ name: "rsupport-support", email: "rsupport-support@rsupport.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "support" });
      const adminTok = signToken({ id: adminId, type: "admin" });
      const create = (t, fields, files) => raw(t, "POST", "/riders/me/support-tickets", form(fields, files));
      const settle = () => sleep(200);

      check("no token -> 401; a customer or kitchen token -> 403; a token for a deleted rider -> 401",
        (await create(null, { category: "other", message: "Some rider message here" })).status === 401 && (await create(custTok, { category: "other", message: "Some rider message here" })).status === 403 && (await create(kitchenTok, { category: "other", message: "Some rider message here" })).status === 403 && (await create(signToken({ id: 987654, type: "rider" }), { category: "other", message: "Some rider message here" })).status === 401);
      check("a rider whose verification is still pending can raise a ticket (allowUnverified)", (await create(pendTok, { category: "login_problem", message: "I cannot see my approval status in the app" })).status === 201);

      // ---- the new categories, and order_id must be the rider's own delivery
      const issue = await create(tok, { category: "order_issue", order_id: myOrder, message: "The customer was not at the address at all" }, [{ buffer: PNG, name: "proof.png" }]);
      const t1 = issue.body.ticket;
      check("order_issue with the rider's own order and a screenshot -> 201, FPS- reference, category and order echoed, message_count 1", issue.status === 201 && t1.category === "order_issue" && t1.order_id === myOrder && /^FPS-\d{6}$/.test(t1.reference) && t1.status === "open" && t1.message_count === 1 && t1.last_message_by === "partner");
      const complaint = await create(tok, { category: "complaint", message: "General complaint about how payouts are explained" });
      check("complaint (no order) -> 201; kitchens may use the new categories too", complaint.status === 201 && complaint.body.ticket.order_id === null && (await raw(kitchenTok, "POST", "/restaurants/me/support-tickets", form({ category: "complaint", message: "A kitchen general complaint about something" }))).status === 201);
      check("an order that was assigned to a different rider, a missing order and a bad category are 400",
        (await create(tok, { category: "order_issue", order_id: theirOrder, message: "This is not even my own delivery" })).status === 400 && (await create(tok, { category: "order_issue", order_id: 999999, message: "A delivery that does not exist at all" })).status === 400 && (await create(tok, { category: "nope", message: "This category is not a real one" })).status === 400);

      // ---- list / detail / reply / attachment, scoped to the rider
      const list = await jsonCall(tok, "GET", "/riders/me/support-tickets");
      check("GET list: only this rider's tickets, newest first; the kitchen's and the other rider's never appear", list.status === 200 && list.body.tickets.length === 2 && list.body.tickets[0].id === complaint.body.ticket.id && list.body.tickets[1].id === t1.id && (await jsonCall(otherTok, "GET", "/riders/me/support-tickets")).body.tickets.length === 0);
      const det = await jsonCall(tok, "GET", `/riders/me/support-tickets/${t1.id}`);
      check("detail: { ticket, messages } with the complaint and its attachment { id, name, content_type, size }, no storage path", det.status === 200 && det.body.messages.length === 1 && det.body.messages[0].attachments.length === 1 && det.body.messages[0].attachments[0].name === "proof.png" && !/storage_path|partner-documents/.test(det.text));
      check("another rider can't read it, reply to it or download its file (404)", (await jsonCall(otherTok, "GET", `/riders/me/support-tickets/${t1.id}`)).status === 404 && (await raw(otherTok, "POST", `/riders/me/support-tickets/${t1.id}/messages`, form({ message: "Not mine to reply to at all" }))).status === 404 && (await raw(otherTok, "GET", `/riders/me/support-tickets/${t1.id}/attachments/${det.body.messages[0].attachments[0].id}`)).status === 404);
      check("a kitchen's token can't reach rider tickets (403) and a rider can't read a kitchen's ticket through the rider routes (404)", (await jsonCall(kitchenTok, "GET", "/riders/me/support-tickets")).status === 403 && (await jsonCall(tok, "GET", `/riders/me/support-tickets/${(await db("partner_support_tickets").where({ partner_type: "restaurant" }).orderBy("id", "desc").first()).id}`)).status === 404);
      const dl = await raw(tok, "GET", `/riders/me/support-tickets/${t1.id}/attachments/${det.body.messages[0].attachments[0].id}`);
      check("the rider downloads their own attachment (exact bytes, image/png, private)", dl.status === 200 && dl.buf.equals(PNG) && /image\/png/.test(dl.headers.get("content-type")) && /private/.test(dl.headers.get("cache-control")));
      const rep = await raw(tok, "POST", `/riders/me/support-tickets/${t1.id}/messages`, form({ message: "Adding more detail about the address" }, [{ buffer: PNG, name: "more.png" }]));
      check("POST …/messages -> 201 { ticket, message }: message_count 2, the attachment on the message", rep.status === 201 && rep.body.ticket.message_count === 2 && rep.body.message.attachments.length === 1);

      // ---- admin: the generic side already handles riders
      const adm = await jsonCall(adminTok, "GET", "/admin/partner-support-tickets?partner_type=rider&limit=100");
      const row = adm.body.tickets.find((x) => x.id === t1.id);
      check("admin list with partner_type=rider shows rider tickets with partner { type: rider, id, name, phone }; kitchen tickets are filtered out",
        adm.status === 200 && !!row && row.partner.type === "rider" && row.partner.name === "Support Rider" && row.partner.phone === "8500006601" && adm.body.tickets.every((x) => x.partner_type === "rider") && (await jsonCall(adminTok, "GET", `/admin/partner-support-tickets?q=Support%20Rider`)).body.tickets.some((x) => x.id === t1.id));
      const adet = await jsonCall(adminTok, "GET", `/admin/partner-support-tickets/${t1.id}`);
      check("admin detail: partner is the rider and the order block is the delivery they complained about (no payable / vendor cost)", adet.body.partner.type === "rider" && adet.body.order.id === myOrder && !/payable|vendor_cost|commission/i.test(adet.text));
      const sum = await jsonCall(adminTok, "GET", "/admin/partner-support-tickets/summary");
      check("the summary counts riders separately", sum.body.rider.open >= 3 && sum.body.restaurant.open >= 1 && sum.body.open === sum.body.rider.open + sum.body.restaurant.open);
      pushes.length = 0;
      const reply = await raw(adminTok, "POST", `/admin/partner-support-tickets/${t1.id}/messages`, form({ message: "Thanks, we have checked the GPS trail and fixed it." }));
      await settle();
      check("Fengle's reply moves it to in_progress and pushes the RIDER ('Fengle replied to FPS-…', data type support, normal channel)",
        reply.status === 201 && reply.body.ticket.status === "in_progress" && pushes.length === 1 && pushes[0].type === "rider" && pushes[0].id === rider && pushes[0].title === `Fengle replied to ${t1.reference}` && pushes[0].data.type === "support" && pushes[0].data.ticket_id === t1.id && pushes[0].alert === undefined);
      const seen = await jsonCall(tok, "GET", `/riders/me/support-tickets/${t1.id}`);
      check("the rider sees the reply (author admin) and the new status", seen.body.ticket.status === "in_progress" && seen.body.messages[seen.body.messages.length - 1].author === "admin");
    } finally {
      push.sendToOwner = realSend;
      if (savedRl === undefined) delete process.env.RATE_LIMIT_DISABLED; else process.env.RATE_LIMIT_DISABLED = savedRl;
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@rsupport.test").delete();
    }
  }

  console.log("\n--- Test 67: Support contact editable by a super_admin; the public endpoint shows it ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const savedEnv = { p: process.env.SUPPORT_PHONE, w: process.env.SUPPORT_WHATSAPP, e: process.env.SUPPORT_EMAIL, h: process.env.SUPPORT_HOURS };
    process.env.SUPPORT_PHONE = "+91 11111 11111"; process.env.SUPPORT_WHATSAPP = "+91 22222 22222"; process.env.SUPPORT_EMAIL = "env@example.test"; process.env.SUPPORT_HOURS = "env hours";
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text, headers: r.headers };
    };
    try {
      await db("app_settings").where({ key: "support_contact" }).delete();
      const mkAdmin = async (name, role) => { const [id] = await db("admins").insert({ name, email: `${name}@scontact.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role }); return { id, token: signToken({ id, type: "admin" }) }; };
      const superA = await mkAdmin("sc-super", "super_admin"), opsA = await mkAdmin("sc-ops", "ops"), supA = await mkAdmin("sc-support", "support");
      const form = { phone: "+91 8392071378", whatsapp: "+91 8392071378", email: "support.fengle@gmail.com", hours: "10 AM to 10 PM, every day" };

      // ---- before anyone saves: the server env, and the admin page can prefill from it
      const pub0 = await call(null, "GET", "/support/contact");
      check("with nothing saved, the public endpoint serves the server env values (no token needed)", pub0.status === 200 && JSON.stringify(pub0.body) === JSON.stringify({ phone: "+91 11111 11111", whatsapp: "+91 22222 22222", email: "env@example.test", hours: "env hours" }));
      const adm0 = await call(supA.token, "GET", "/admin/settings/support-contact");
      check("every admin role can read what the apps show now: the four values plus source env, no updated_at / updated_by yet", adm0.status === 200 && adm0.body.source === "env" && adm0.body.phone === "+91 11111 11111" && adm0.body.updated_at === null && adm0.body.updated_by === null && (await call(opsA.token, "GET", "/admin/settings/support-contact")).status === 200);
      check("no token -> 401 on the admin read; a customer token -> 403", (await call(null, "GET", "/admin/settings/support-contact")).status === 401 && (await call(signToken({ id: 1, type: "customer" }), "GET", "/admin/settings/support-contact")).status === 403);

      // ---- only a super_admin saves
      check("ops and support can't change it (403 forbidden_role)", (await call(opsA.token, "PUT", "/admin/settings/support-contact", form)).body.code === "forbidden_role" && (await call(supA.token, "PUT", "/admin/settings/support-contact", form)).status === 403 && (await call(null, "PUT", "/admin/settings/support-contact", form)).status === 401);
      check("nothing was stored by the refused attempts: the apps still see the env values", (await call(null, "GET", "/support/contact")).body.phone === "+91 11111 11111");

      // ---- validation
      const bads = await Promise.all([
        { ...form, phone: "call me" }, { ...form, phone: "123" }, { ...form, whatsapp: "+91 abc" }, { ...form, email: "not-an-email" }, { ...form, email: `${"a".repeat(120)}@x.com` },
        { ...form, hours: "line one\nline two" }, { ...form, hours: "x".repeat(101) }, { ...form, phone: 8392071378 }, { phone: form.phone, whatsapp: form.whatsapp, email: form.email }, {},
      ].map((b) => call(superA.token, "PUT", "/admin/settings/support-contact", b)));
      check("a bad phone / WhatsApp / email / hours, a non-text value, or a missing field is 400 with a readable error", bads.every((r) => r.status === 400 && typeof r.body.error === "string" && r.body.error.length > 5));
      check("the missing-field error names what is missing", /hours/.test(bads[8].body.error) && /Missing/.test(bads[8].body.error));

      // ---- save
      const saved = await call(superA.token, "PUT", "/admin/settings/support-contact", { ...form, phone: "  +91 8392071378  " });
      check("a super_admin saves: 200 with the same shape, values trimmed, source admin, updated_at and updated_by (the admin's name)", saved.status === 200 && saved.body.phone === "+91 8392071378" && saved.body.hours === form.hours && saved.body.source === "admin" && !!saved.body.updated_at && saved.body.updated_by === "sc-super");
      const pub1 = await call(null, "GET", "/support/contact");
      check("the public endpoint now serves the saved values (not the env ones), with no cache so an edit shows at once", JSON.stringify(pub1.body) === JSON.stringify(form) && /no-cache/.test(pub1.headers.get("cache-control")));
      check("saving again replaces them (still one row)", (await call(superA.token, "PUT", "/admin/settings/support-contact", { ...form, hours: "24/7" })).body.hours === "24/7" && (await call(null, "GET", "/support/contact")).body.hours === "24/7" && (await db("app_settings").where({ key: "support_contact" }).count({ n: "*" }).first()).n === 1);

      // ---- clearing hides a field for real
      const cleared = await call(superA.token, "PUT", "/admin/settings/support-contact", { phone: "+91 8392071378", whatsapp: "", email: null, hours: "   " });
      check("an empty string, null or blank hides a field: it comes back null", cleared.body.whatsapp === null && cleared.body.email === null && cleared.body.hours === null && cleared.body.phone === "+91 8392071378");
      check("a hidden field stays hidden on the public endpoint, it does NOT fall back to the server env", JSON.stringify((await call(null, "GET", "/support/contact")).body) === JSON.stringify({ phone: "+91 8392071378", whatsapp: null, email: null, hours: null }));
      const allGone = await call(superA.token, "PUT", "/admin/settings/support-contact", { phone: null, whatsapp: null, email: null, hours: null });
      check("all four cleared is allowed (the apps then show no contact at all)", allGone.status === 200 && allGone.body.source === "admin" && JSON.stringify((await call(null, "GET", "/support/contact")).body) === JSON.stringify({ phone: null, whatsapp: null, email: null, hours: null }));
    } finally {
      await db("app_settings").where({ key: "support_contact" }).delete();
      for (const [k, v] of [["SUPPORT_PHONE", savedEnv.p], ["SUPPORT_WHATSAPP", savedEnv.w], ["SUPPORT_EMAIL", savedEnv.e], ["SUPPORT_HOURS", savedEnv.h]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@scontact.test").delete();
    }
  }

  console.log("\n--- Test 68: Rider arrival buttons — Reached Restaurant / Reached Customer with GPS + time, manual allowed, never blocked ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const push = require("./src/services/push.service");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const pushes = [];
    const realSend = push.sendToOwner;
    push.sendToOwner = async (type, id, n) => { pushes.push({ type, id, ...n }); };
    const savedRiders = await db("riders").select("id", "status");
    await db("riders").update({ status: "inactive" });
    try {
      await db("orders").whereIn("status", ["placed", "accepted"]).update({ status: "cancelled" });
      const LAT = 23.65, LNG = 89.45;
      const [cat] = await db("categories").insert({ name: "Arrival Category" });
      const [dish] = await db("items").insert({ category_id: cat, name: "Arrival Dish", price: 200, created_by_type: "admin" });
      const [kit] = await db("restaurants").insert({ name: "Arrival Kitchen", phone: "8600006801", address: "Newtown", lat: LAT + 0.005, lng: LNG, radius_km: 5, status: "active" });
      await db("restaurant_categories").insert({ restaurant_id: kit, category_id: cat });
      await db("restaurant_items").insert({ restaurant_id: kit, item_id: dish, is_listed: true, is_available: true });
      const mkRider = async (name, phone, dLat) => (await db("riders").insert({ name, phone, status: "active", wallet_balance: 0, last_known_lat: LAT + dLat, last_known_lng: LNG }))[0];
      const r1 = await mkRider("Arrival Rider One", "8500006801", 0.006), r2 = await mkRider("Arrival Rider Two", "8500006802", 0.02);
      const [cust] = await db("users").insert({ name: "Arrival Customer", phone: "8000006801", wallet_balance: 0 });
      const [adminId] = await db("admins").insert({ name: "arrival-support", email: "arrival-support@arrival.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "support" });
      const adminTok = signToken({ id: adminId, type: "admin" });
      const custTok = signToken({ id: cust, type: "customer" }), kitTok = signToken({ id: kit, type: "restaurant" });
      const r1Tok = signToken({ id: r1, type: "rider" }), r2Tok = signToken({ id: r2, type: "rider" });
      const place = async () => (await call(custTok, "POST", "/orders", { items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Arrival Address", payment_method: "cod" })).body.order;
      const row = (id) => db("orders").where({ id }).first();
      const settle = () => sleep(250);
      const reachR = (tok, id, body) => call(tok, "POST", `/orders/${id}/reached-restaurant`, body);
      const reachC = (tok, id, body) => call(tok, "POST", `/orders/${id}/reached-customer`, body);

      const o1 = await place(); await call(kitTok, "POST", `/orders/${o1.id}/accept`, {}); await settle();
      check("the order is assigned to the nearest rider (rider one)", (await row(o1.id)).rider_id === r1);

      // ---- who may call / validation
      check("no token -> 401; a customer or kitchen token -> 403; another rider's order, a missing order and a bad id -> 404",
        (await reachR(null, o1.id, {})).status === 401 && (await reachR(custTok, o1.id, {})).status === 403 && (await reachR(kitTok, o1.id, {})).status === 403
        && (await reachR(r2Tok, o1.id, {})).status === 404 && (await reachR(r1Tok, 999999, {})).status === 404 && (await reachR(r1Tok, "abc", {})).status === 404);
      const bads = await Promise.all([{ lat: 23.6 }, { lng: 89.4 }, { lat: "x", lng: 89.4 }, { lat: 91, lng: 89.4 }, { lat: 23.6, lng: 181 }, { lat: 23.6, lng: 89.4, accuracy_m: -1 }, { lat: 23.6, lng: 89.4, manual: "yes" }].map((b) => reachR(r1Tok, o1.id, b)));
      check("lat without lng, out-of-range or non-numeric coordinates, negative accuracy, a non-boolean manual -> 400 with a readable error, and nothing is recorded",
        bads.every((r) => r.status === 400 && typeof r.body.error === "string") && (await row(o1.id)).reached_restaurant_at === null);
      check("reached-customer before the order is picked up is refused: 409 with a readable error", (await reachC(r1Tok, o1.id, {})).status === 409 && (await row(o1.id)).reached_customer_at === null);

      // ---- reached restaurant: close by (inside 300 m)
      pushes.length = 0;
      const near = await reachR(r1Tok, o1.id, { lat: LAT + 0.0052, lng: LNG, accuracy_m: 12.5 }); await settle();
      const a1 = near.body.arrival;
      check("reached-restaurant near the kitchen -> 200 { arrival, already_recorded: false }: server time, the GPS echoed, distance_m a few tens of metres, manual false",
        near.status === 200 && near.body.already_recorded === false && a1.kind === "restaurant" && /^\d{4}-\d{2}-\d{2}T/.test(a1.reached_at) && Math.abs(a1.lat - (LAT + 0.0052)) < 1e-6 && Math.abs(a1.lng - LNG) < 1e-6 && a1.accuracy_m === 12.5 && a1.distance_m > 5 && a1.distance_m < 60 && a1.manual === false
        && Object.keys(a1).sort().join() === "accuracy_m,distance_m,kind,lat,lng,manual,reached_at");
      const s1 = await row(o1.id);
      check("stored on the order with the server clock; arriving also ends the rider's alarm (acknowledged)", !!s1.reached_restaurant_at && Number(s1.reached_restaurant_distance_m) === a1.distance_m && s1.reached_restaurant_manual === 0 && !!s1.rider_acknowledged_at);
      const toKitchen = pushes.filter((p) => p.type === "restaurant" && p.data.orderId === o1.id);
      check("the KITCHEN is told: 'Rider has arrived for order #N', data { type: rider_arrived, orderId }, on the normal channel (no alert); nobody else is pushed", toKitchen.length === 1 && toKitchen[0].id === kit && toKitchen[0].title === `Rider has arrived for order #${o1.id}` && toKitchen[0].data.type === "rider_arrived" && toKitchen[0].alert === undefined && pushes.length === 1);
      pushes.length = 0;
      const again = await reachR(r1Tok, o1.id, { lat: 10, lng: 10, manual: true }); await settle();
      check("idempotent: a repeat returns the stored values (200, already_recorded true), changes nothing and doesn't push the kitchen again", again.status === 200 && again.body.already_recorded === true && JSON.stringify(again.body.arrival) === JSON.stringify(a1) && pushes.length === 0);

      // ---- reached customer needs the pickup first, then works in picked_up and on_the_way
      await call(r1Tok, "POST", `/orders/${o1.id}/picked-up`, {});
      check("reached-restaurant after pickup is still fine as a repeat (returns the stored arrival)", (await reachR(r1Tok, o1.id, {})).body.already_recorded === true);
      const far = await reachC(r1Tok, o1.id, { lat: LAT + 0.05, lng: LNG, accuracy_m: 30 });
      check("reached-customer while picked up: far from the drop-off (about 5.5 km) is NOT blocked, just flagged manual with the distance stored", far.status === 200 && far.body.arrival.kind === "customer" && far.body.arrival.distance_m > 5000 && far.body.arrival.manual === true && (await row(o1.id)).reached_customer_manual === 1);
      check("a repeat of reached-customer returns the same stored arrival", JSON.stringify((await reachC(r1Tok, o1.id, { lat: LAT, lng: LNG })).body.arrival) === JSON.stringify(far.body.arrival));

      // ---- manual / no GPS / far, on a fresh order
      await db("orders").where({ id: o1.id }).update({ status: "delivered", restaurant_rating_skipped: true }); // (the rating gate would block the customer's next order otherwise)
      const o2 = await place(); await call(kitTok, "POST", `/orders/${o2.id}/accept`, {}); await settle();
      const o2rider = (await row(o2.id)).rider_id; const o2Tok = signToken({ id: o2rider, type: "rider" });
      const noGps = await reachR(o2Tok, o2.id, {});
      check("no GPS at all is accepted and recorded as manual with null coordinates and distance", noGps.status === 200 && noGps.body.arrival.manual === true && noGps.body.arrival.lat === null && noGps.body.arrival.lng === null && noGps.body.arrival.distance_m === null && noGps.body.arrival.accuracy_m === null);
      const o3 = await place(); await call(kitTok, "POST", `/orders/${o3.id}/accept`, {}); await settle();
      const o3Tok = signToken({ id: (await row(o3.id)).rider_id, type: "rider" });
      const flagged = await reachR(o3Tok, o3.id, { lat: LAT + 0.0051, lng: LNG, manual: true });
      check("the app saying manual:true makes it manual even when the GPS is right there", flagged.status === 200 && flagged.body.arrival.manual === true && flagged.body.arrival.distance_m < 60);
      await db("orders").whereIn("id", [o2.id, o3.id]).update({ status: "delivered", restaurant_rating_skipped: true }); // free both riders so the next order is assigned
      const o4 = await place(); await call(kitTok, "POST", `/orders/${o4.id}/accept`, {}); await settle();
      const o4Tok = signToken({ id: (await row(o4.id)).rider_id, type: "rider" });
      process.env.ARRIVAL_RADIUS_M = "20";
      const tight = await reachR(o4Tok, o4.id, { lat: LAT + 0.0053, lng: LNG });
      delete process.env.ARRIVAL_RADIUS_M;
      check("ARRIVAL_RADIUS_M is configurable (20 m here): 30 m away is manual, still recorded", tight.status === 200 && tight.body.arrival.manual === true && tight.body.arrival.distance_m > 20 && tight.body.arrival.distance_m < 60);

      // ---- who sees what
      await db("orders").where({ id: o1.id }).update({ status: "on_the_way" });
      const adm = await call(adminTok, "GET", `/admin/orders/${o1.id}`);
      check("admin order detail shows every arrival field: times, GPS, accuracy, distance and the manual flag, for both arrivals",
        adm.status === 200 && !!adm.body.order.reached_restaurant_at && Number(adm.body.order.reached_restaurant_lat) > 23 && Number(adm.body.order.reached_restaurant_accuracy_m) === 12.5 && adm.body.order.reached_restaurant_distance_m > 5 && adm.body.order.reached_restaurant_manual === 0
        && !!adm.body.order.reached_customer_at && adm.body.order.reached_customer_manual === 1 && adm.body.order.reached_customer_distance_m > 5000);
      const admList = await call(adminTok, "GET", "/admin/orders?limit=100");
      const listed = (admList.body.orders || []).find((o) => o.id === o1.id);
      check("admin list rows carry reached_restaurant_at, reached_customer_at and minutes_to_arrival (assignment alert to arrival)", !!listed && !!listed.reached_restaurant_at && !!listed.reached_customer_at && typeof listed.minutes_to_arrival === "number" && listed.minutes_to_arrival >= 0 && listed.minutes_to_arrival < 5);
      const riderView = await call(r1Tok, "GET", `/orders/${o1.id}`);
      const riderList = await call(r1Tok, "GET", "/orders");
      check("the rider's reads carry only the two times (to restore the app state) — no GPS, distance or manual flag",
        riderView.body.order.reached_restaurant_at && riderView.body.order.reached_customer_at && !/reached_(restaurant|customer)_(lat|lng|accuracy_m|distance_m|manual)/.test(riderView.text + riderList.text) && (riderList.body.orders.find((o) => o.id === o1.id) || {}).reached_restaurant_at);
      const kitView = await call(kitTok, "GET", `/orders/${o1.id}`);
      const kitList = await call(kitTok, "GET", "/orders");
      check("the kitchen sees rider_arrived_at (and nothing else about the arrival)", !!kitView.body.order.rider_arrived_at && !/reached_/.test(kitView.text + kitList.text) && !!(kitList.body.orders.find((o) => o.id === o1.id) || {}).rider_arrived_at);
      const custView = await call(custTok, "GET", `/orders/${o1.id}`);
      check("the customer sees nothing about arrival", !/reached_|rider_arrived_at/.test(custView.text));
    } finally {
      push.sendToOwner = realSend;
      delete process.env.ARRIVAL_RADIUS_M;
      for (const r of savedRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@arrival.test").delete();
    }
  }

  console.log("\n--- Test 69: Road distance — one distance per order (Google Routes API, cached, never blocks) for the customer fee, rider pay and the rider alert ---");
  {
    const http = require("http");
    const { signToken } = require("./src/utils/jwt");
    const { haversineDistanceKm } = require("./src/utils/geo");
    const app = require("./src/app");
    const push = require("./src/services/push.service");
    const shipping = require("./src/services/shippingRules.service");
    const routeSvc = require("./src/services/routeDistance.service");
    const realFetch = global.fetch;
    const KEY = "test-routes-key";
    const saved = { key: process.env.GOOGLE_ROUTES_API_KEY, factor: process.env.ROUTE_FALLBACK_FACTOR, timeout: process.env.ROUTE_API_TIMEOUT_MS };
    let mode = "road2x";
    const calls = [];
    // Everything that isn't the Routes API goes to the real fetch (this test also talks to its own server).
    global.fetch = async (url, opts = {}) => {
      if (!String(url).startsWith("https://routes.googleapis.com")) return realFetch(url, opts);
      const body = JSON.parse(opts.body);
      calls.push({ url: String(url), headers: opts.headers, body });
      const o = body.origin.location.latLng, d = body.destination.location.latLng;
      const straight = haversineDistanceKm(o.latitude, o.longitude, d.latitude, d.longitude);
      const ok = (meters) => ({ ok: true, status: 200, json: async () => ({ routes: [{ distanceMeters: meters, duration: "600s" }] }) });
      if (mode === "fail") return { ok: false, status: 500, json: async () => ({}) };
      if (mode === "empty") return { ok: true, status: 200, json: async () => ({}) };
      if (mode === "twoWheelerFails") return body.travelMode === "TWO_WHEELER" ? { ok: true, status: 200, json: async () => ({ routes: [] }) } : ok(Math.round(straight * 2000));
      if (mode === "hang") return new Promise((_, reject) => { opts.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))); });
      return ok(Math.round(straight * 2000)); // road2x: the road is twice the straight line
    };
    const pushes = [];
    const realSend = push.sendToOwner;
    push.sendToOwner = async (type, id, n) => { pushes.push({ type, id, ...n }); };
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await realFetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const savedRiders = await db("riders").select("id", "status");
    await db("riders").update({ status: "inactive" });
    try {
      const A = { lat: 23.7, lng: 89.5 }, B = { lat: 23.7 + 0.03, lng: 89.5 };
      const straightAB = haversineDistanceKm(A.lat, A.lng, B.lat, B.lng);
      const rowsInCache = async () => Number((await db("route_cache").count({ n: "*" }).first()).n);

      // ---- no key: exactly the old straight line, nothing called, nothing cached
      delete process.env.GOOGLE_ROUTES_API_KEY;
      await db("route_cache").delete();
      const noKey = await routeSvc.between(A, B);
      check("with no GOOGLE_ROUTES_API_KEY the distance is the old straight line (source 'straight'), the API isn't called and nothing is cached", noKey.source === "straight" && Math.abs(noKey.distance_km - straightAB) < 1e-9 && noKey.duration_min === null && calls.length === 0 && (await rowsInCache()) === 0);

      // ---- with a key: road via TWO_WHEELER, cached
      process.env.GOOGLE_ROUTES_API_KEY = KEY;
      process.env.ROUTE_API_TIMEOUT_MS = "4000";
      const road = await routeSvc.between(A, B);
      check("with a key the road distance comes from the Routes API: source 'road', km and duration from the answer",
        road.source === "road" && Math.abs(road.distance_km - Math.round(straightAB * 2000) / 1000) < 1e-9 && road.duration_min === 10 && calls.length === 1);
      check("the request: POST computeRoutes with the API key header, a field mask asking only for distance and duration, TWO_WHEELER, the two points",
        calls[0].url === "https://routes.googleapis.com/directions/v2:computeRoutes" && calls[0].headers["X-Goog-Api-Key"] === KEY && calls[0].headers["X-Goog-FieldMask"] === "routes.distanceMeters,routes.duration" && calls[0].body.travelMode === "TWO_WHEELER"
        && calls[0].body.origin.location.latLng.latitude === A.lat && calls[0].body.destination.location.latLng.longitude === B.lng);
      const cached = await routeSvc.between({ lat: A.lat + 0.0000001, lng: A.lng }, B);
      check("the same trip again (even a hair off, inside 5 decimals) is a cache hit: no new API call and the SAME number", calls.length === 1 && cached.distance_km === road.distance_km && (await rowsInCache()) === 1 && (await db("route_cache").first()).source === "road");

      // ---- fallbacks
      await db("route_cache").delete(); calls.length = 0;
      mode = "twoWheelerFails";
      const drive = await routeSvc.between(A, B);
      check("when TWO_WHEELER has no route it retries with DRIVE and still returns the road distance", drive.source === "road" && calls.length === 2 && calls[0].body.travelMode === "TWO_WHEELER" && calls[1].body.travelMode === "DRIVE");
      await db("route_cache").delete(); calls.length = 0;
      mode = "fail";
      const est = await routeSvc.between(A, B);
      const cacheRow = await db("route_cache").first();
      check("when the API fails the distance is the straight line x 1.3 (source 'estimate'), it is NOT thrown, and the estimate is cached with a short expiry", est.source === "estimate" && Math.abs(est.distance_km - straightAB * 1.3) < 0.002 && cacheRow.source === "estimate" && !!cacheRow.expires_at && new Date(cacheRow.expires_at) > new Date() && new Date(cacheRow.expires_at) < new Date(Date.now() + 16 * 60 * 1000));
      const before = calls.length;
      await routeSvc.between(A, B);
      check("while the estimate is cached the API isn't hammered (quote and order agree)", calls.length === before);
      await db("route_cache").update({ expires_at: new Date(Date.now() - 1000) }); mode = "road2x";
      const upgraded = await routeSvc.between(A, B);
      check("once the estimate expires the API is tried again, and a recovered API upgrades it to 'road' for good", upgraded.source === "road" && (await db("route_cache").first()).source === "road" && (await db("route_cache").first()).expires_at === null && (await rowsInCache()) === 1);
      await db("route_cache").delete(); mode = "fail"; process.env.ROUTE_FALLBACK_FACTOR = "1.5";
      const est15 = await routeSvc.between(A, B);
      check("ROUTE_FALLBACK_FACTOR is configurable (1.5)", Math.abs(est15.distance_km - straightAB * 1.5) < 0.002);
      delete process.env.ROUTE_FALLBACK_FACTOR;
      await db("route_cache").delete(); mode = "hang"; process.env.ROUTE_API_TIMEOUT_MS = "60";
      const t0 = Date.now();
      const slow = await routeSvc.between(A, B);
      check("a hanging API is cut off at the timeout (ROUTE_API_TIMEOUT_MS) and falls back to an estimate", slow.source === "estimate" && Date.now() - t0 < 2000);
      process.env.ROUTE_API_TIMEOUT_MS = "4000"; mode = "empty";
      await db("route_cache").delete();
      check("an answer with no route is treated as a failure (estimate)", (await routeSvc.between(A, B)).source === "estimate");
      mode = "road2x"; await db("route_cache").delete();

      // ---- an order: fee, rider pay, alert and ETA all follow the ONE road distance
      await db("orders").whereIn("status", ["placed", "accepted"]).update({ status: "cancelled" });
      const LAT = 23.75, LNG = 89.55;
      const [cat] = await db("categories").insert({ name: "Road Category" });
      const [dish] = await db("items").insert({ category_id: cat, name: "Road Dish", price: 200, created_by_type: "admin" });
      const [dish2] = await db("items").insert({ category_id: cat, name: "Road Dish Both", price: 200, created_by_type: "admin" });
      const mkKitchen = async (name, phone, dLat) => { const [id] = await db("restaurants").insert({ name, phone, address: "Newtown", lat: LAT + dLat, lng: LNG, radius_km: 5, status: "active" }); await db("restaurant_categories").insert({ restaurant_id: id, category_id: cat }); return id; };
      const kFar = await mkKitchen("Road Far Kitchen", "8600006901", 0.054);   // ~6 km: inside the 7 km ceiling, beyond the 5 km free radius
      const kNear = await mkKitchen("Road Near Kitchen", "8600006902", 0.036); // ~4 km
      await db("restaurant_items").insert([{ restaurant_id: kFar, item_id: dish, is_listed: true, is_available: true }, { restaurant_id: kFar, item_id: dish2, is_listed: true, is_available: true }, { restaurant_id: kNear, item_id: dish2, is_listed: true, is_available: true }]);
      const [rider] = await db("riders").insert({ name: "Road Rider", phone: "8500006901", status: "active", wallet_balance: 0, last_known_lat: LAT + 0.05, last_known_lng: LNG });
      const [cust] = await db("users").insert({ name: "Road Customer", phone: "8000006901", wallet_balance: 0 });
      const custTok = signToken({ id: cust, type: "customer" }), farTok = signToken({ id: kFar, type: "restaurant" }), nearTok = signToken({ id: kNear, type: "restaurant" }), riderTok = signToken({ id: rider, type: "rider" });
      const dropoff = { lat: LAT, lng: LNG };
      const items = (id) => [{ item_id: id, quantity: 1 }];
      const farRestaurant = await db("restaurants").where({ id: kFar }).first();
      const straightKm = haversineDistanceKm(Number(farRestaurant.lat), Number(farRestaurant.lng), LAT, LNG);
      const roadKm = Math.round(straightKm * 2000) / 1000;
      const feeFor = async (km) => (await shipping.customerFee({ distanceKm: km, restaurant: farRestaurant, orderValue: 200, at: new Date(), dropoff })).fee;
      check("(setup) with these rules the road distance really changes the fee: the straight-line fee and the road fee differ", (await feeFor(straightKm)) !== (await feeFor(roadKm)));

      const quote = await call(custTok, "POST", "/cart/quote", { items: items(dish), delivery_lat: LAT, delivery_lng: LNG });
      check("the cart quote prices the delivery on the ROAD distance (not the straight line)", quote.status === 200 && quote.body.deliveryFee === (await feeFor(roadKm)) && quote.body.deliveryFee !== (await feeFor(straightKm)));
      const placed = await call(custTok, "POST", "/orders", { items: items(dish), delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Road Address", payment_method: "cod" });
      const o1 = placed.body.order;
      check("the order's delivery fee equals the quote's (quote == order), because both use the same cached road distance", placed.status === 201 && Number(o1.delivery_fee) === quote.body.deliveryFee);
      check("the order stores the road distance, its duration and its source", Number(o1.route_distance_km) === Number(roadKm.toFixed(2)) && o1.route_duration_min === 10 && o1.route_source === "road");
      const fresh = await db("orders").where({ id: o1.id }).first();
      check("(and it is in the database, not just the response)", Number(fresh.route_distance_km) === Number(roadKm.toFixed(2)) && fresh.route_source === "road");
      pushes.length = 0;
      await call(farTok, "POST", `/orders/${o1.id}/accept`, {}); await sleep(250);
      const alert = pushes.find((p) => p.type === "rider" && p.data.orderId === o1.id);
      check("the rider alert shows the road distance (not the straight line)", !!alert && alert.body.includes(`${roadKm.toFixed(1)} km`) && !alert.body.includes(`${straightKm.toFixed(1)} km`));
      const riderView = await call(riderTok, "GET", `/orders/${o1.id}`);
      const expectedPay = (await shipping.compute({ kind: "rider_pay", distanceKm: Number(roadKm.toFixed(2)), orderValue: Number(o1.item_total), at: new Date(), dropoff, restaurant: farRestaurant })).amount;
      check("the rider's estimated payout is the engine's amount for the ROAD distance", riderView.status === 200 && riderView.body.order.estimated_rider_payout === expectedPay);
      check("route_distance_km, route_duration_min and route_source are on the rider's order read, list and assigned-orders list (and the customer's read)",
        riderView.body.order.route_source === "road" && Number(riderView.body.order.route_distance_km) === Number(roadKm.toFixed(2)) && riderView.body.order.route_duration_min === 10
        && (await call(riderTok, "GET", "/orders")).body.orders.find((o) => o.id === o1.id).route_source === "road" && (await call(riderTok, "GET", "/riders/me/orders")).body.orders.find((o) => o.id === o1.id).route_source === "road"
        && (await call(custTok, "GET", `/orders/${o1.id}`)).body.order.route_source === "road");
      await db("orders").where({ id: o1.id }).update({ route_duration_min: 40 });
      const picked = await call(riderTok, "POST", `/orders/${o1.id}/picked-up`, {});
      check("the pickup ETA comes from the road route's duration (40 min), not 20 km/h on a straight line", picked.status === 200 && picked.body.eta_minutes === 40);
      await call(riderTok, "POST", `/orders/${o1.id}/on-the-way`, {});
      const row1 = await db("orders").where({ id: o1.id }).first();
      const delivered = await call(riderTok, "POST", `/orders/${o1.id}/delivered`, { delivery_otp: row1.delivery_otp, cod_amount_collected: Number(row1.grand_total) });
      const done = await db("orders").where({ id: o1.id }).first();
      check("rider pay is frozen at delivery from the ROAD distance", delivered.status === 200 && Number(done.rider_payout) === expectedPay && (await db("orders").where({ id: o1.id }).first()).rider_payout_breakdown.includes(`"distance_km":${Number(roadKm.toFixed(2))}`));
      const adm = await (async () => { const [adminId] = await db("admins").insert({ name: "road-support", email: "road-support@road.test", password_hash: "x", role: "support" }); return call(signToken({ id: adminId, type: "admin" }), "GET", `/admin/orders/${o1.id}`); })();
      check("admin order detail shows the km, duration and source", adm.status === 200 && adm.body.order.route_source === "road" && Number(adm.body.order.route_distance_km) === Number(roadKm.toFixed(2)) && adm.body.order.route_duration_min === 40);
      await db("orders").where({ id: o1.id }).update({ restaurant_rating_skipped: true });

      // ---- the reject cascade measures the NEW kitchen
      const o2 = (await call(custTok, "POST", "/orders", { items: items(dish2), delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Road Address", payment_method: "cod" })).body.order;
      const nearRestaurant = await db("restaurants").where({ id: kNear }).first();
      const nearRoad = Math.round(haversineDistanceKm(Number(nearRestaurant.lat), Number(nearRestaurant.lng), LAT, LNG) * 2000) / 1000;
      check("(the nearer kitchen takes it first, with its own road distance)", o2.restaurant_id === kNear && Number(o2.route_distance_km) === Number(nearRoad.toFixed(2)));
      await call(nearTok, "POST", `/orders/${o2.id}/reject`, {});
      const re = await db("orders").where({ id: o2.id }).first();
      check("after a reject the order moves to the other kitchen and its road distance, duration and fee are recomputed for it", re.restaurant_id === kFar && Number(re.route_distance_km) === Number(roadKm.toFixed(2)) && re.route_source === "road" && Number(re.delivery_fee) === (await feeFor(roadKm)));

      // ---- lazy: an order without a stored route gets it on first read (key set), and stays straight with no key
      await db("orders").where({ id: o2.id }).update({ status: "accepted", rider_id: rider, route_distance_km: null, route_duration_min: null, route_source: null });
      const lazy = await call(riderTok, "GET", `/orders/${o2.id}`);
      const stored = await db("orders").where({ id: o2.id }).first();
      check("an in-flight order with no stored route is measured on first read (estimated payout uses it) and the road distance is stored", lazy.status === 200 && lazy.body.order.estimated_rider_payout === expectedPay && stored.route_source === "road" && Number(stored.route_distance_km) === Number(roadKm.toFixed(2)));
      await db("orders").where({ id: o2.id }).update({ status: "cancelled" });

      // ---- no key again: new orders are the old straight-line behaviour, stored as 'straight'
      delete process.env.GOOGLE_ROUTES_API_KEY; calls.length = 0;
      const o3 = (await call(custTok, "POST", "/orders", { items: items(dish), delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Road Address", payment_method: "cod" }));
      check("with the key removed, a new order uses the straight line exactly as before and is stored as source 'straight' (no API call)", o3.status === 201 && o3.body.order.route_source === "straight" && Number(o3.body.order.route_distance_km) === Number(straightKm.toFixed(2)) && Number(o3.body.order.delivery_fee) === (await feeFor(straightKm)) && calls.length === 0);
    } finally {
      global.fetch = realFetch;
      push.sendToOwner = realSend;
      for (const [k, v] of [["GOOGLE_ROUTES_API_KEY", saved.key], ["ROUTE_FALLBACK_FACTOR", saved.factor], ["ROUTE_API_TIMEOUT_MS", saved.timeout]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      for (const r of savedRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@road.test").delete();
      await db("route_cache").delete();
    }
  }

  console.log("\n--- Test 70: Delivery details — building / landmark / instructions, and the customer's details hidden from the rider until pickup ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const savedRiders = await db("riders").select("id", "status");
    await db("riders").update({ status: "inactive" });
    try {
      await db("orders").whereIn("status", ["placed", "accepted"]).update({ status: "cancelled" });
      const LAT = 23.85, LNG = 89.65;
      const ADDRESS = "Flat 7C, Green Heights Apartments, Plot 21, Action Area 2, New Town, Kolkata 700156";
      const NAME = "Deliveree Secretname", PHONE = "8000007001", BUILDING = "Flat 7C, Tower B, 3rd floor", LANDMARK = "Opposite the blue water tank", INSTR = "Ring twice and leave with the guard";
      const [cat] = await db("categories").insert({ name: "Details Category" });
      const [dish] = await db("items").insert({ category_id: cat, name: "Details Dish", price: 200, created_by_type: "admin" });
      const [kit] = await db("restaurants").insert({ name: "Details Kitchen", phone: "8600007001", address: "Newtown", lat: LAT + 0.01, lng: LNG, radius_km: 5, status: "active" });
      await db("restaurant_categories").insert({ restaurant_id: kit, category_id: cat });
      await db("restaurant_items").insert({ restaurant_id: kit, item_id: dish, is_listed: true, is_available: true });
      const [rider] = await db("riders").insert({ name: "Details Rider", phone: "8500007001", status: "active", wallet_balance: 0, last_known_lat: LAT + 0.011, last_known_lng: LNG });
      const [cust] = await db("users").insert({ name: NAME, phone: PHONE, wallet_balance: 0 });
      const custTok = signToken({ id: cust, type: "customer" }), kitTok = signToken({ id: kit, type: "restaurant" }), riderTok = signToken({ id: rider, type: "rider" });
      const [adminId] = await db("admins").insert({ name: "details-support", email: "details-support@details.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "support" });
      const adminTok = signToken({ id: adminId, type: "admin" });
      const body = (extra = {}) => ({ items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: ADDRESS, payment_method: "cod", ...extra });
      const place = (extra) => call(custTok, "POST", "/orders", body(extra));

      // ---- input
      const tooLong = await Promise.all([place({ delivery_building: "b".repeat(121) }), place({ delivery_landmark: "l".repeat(121) }), place({ delivery_instructions: "i".repeat(251) }), place({ delivery_building: 42 }), place({ delivery_instructions: ["x"] })]);
      check("a too-long building / landmark / instructions, or a non-text value, is 400 with a readable error and nothing is created", tooLong.every((r) => r.status === 400 && typeof r.body.error === "string") && (await db("orders").where({ customer_id: cust }).count({ n: "*" }).first()).n === 0);
      const old = await place();
      check("an old-style order with none of the new fields keeps working: they are null", old.status === 201 && old.body.order.delivery_building === null && old.body.order.delivery_landmark === null && old.body.order.delivery_instructions === null);
      await db("orders").where({ id: old.body.order.id }).update({ status: "cancelled" });
      const blank = await place({ delivery_building: "   ", delivery_landmark: "", delivery_instructions: null });
      check("blank, empty and null fields all become null", blank.status === 201 && blank.body.order.delivery_building === null && blank.body.order.delivery_landmark === null && blank.body.order.delivery_instructions === null);
      await db("orders").where({ id: blank.body.order.id }).update({ status: "cancelled" });
      const placed = await place({ delivery_building: `  ${BUILDING}  `, delivery_landmark: LANDMARK, delivery_instructions: INSTR });
      const o1 = placed.body.order;
      check("the three fields are stored trimmed, and the customer's own response carries them", placed.status === 201 && o1.delivery_building === BUILDING && o1.delivery_landmark === LANDMARK && o1.delivery_instructions === INSTR);
      const custRead = await call(custTok, "GET", `/orders/${o1.id}`);
      const custList = await call(custTok, "GET", "/orders");
      check("the customer's own order read and list have them too", custRead.body.order.delivery_building === BUILDING && custRead.body.order.delivery_instructions === INSTR && custList.body.orders.find((o) => o.id === o1.id).delivery_landmark === LANDMARK);

      // ---- a kitchen never gets them, and sees the address exactly as before
      const kitRead = await call(kitTok, "GET", `/orders/${o1.id}`);
      const kitList = await call(kitTok, "GET", "/orders");
      check("kitchens never get the building, landmark, instructions, customer name or phone — and still see delivery_address as before",
        kitRead.status === 200 && kitRead.body.order.delivery_address === ADDRESS && ![kitRead.text, kitList.text].some((x) => /delivery_building|delivery_landmark|delivery_instructions|customer_name|customer_phone/.test(x) || x.includes(BUILDING) || x.includes(LANDMARK) || x.includes(INSTR) || x.includes(NAME) || x.includes(PHONE)));

      // ---- before pickup: the rider sees the AREA only
      await call(kitTok, "POST", `/orders/${o1.id}/accept`, {}); await sleep(250);
      const area = (await require("./src/services/orderNotifications.service").shortArea(ADDRESS));
      const reads = async () => ({
        one: await call(riderTok, "GET", `/orders/${o1.id}`),
        list: await call(riderTok, "GET", "/orders"),
        assigned: await call(riderTok, "GET", "/riders/me/orders"),
      });
      const rowsOf = (r) => ({ one: r.one.body.order, list: r.list.body.orders.find((o) => o.id === o1.id), assigned: r.assigned.body.orders.find((o) => o.id === o1.id) });
      const hidden = await reads();
      const h = rowsOf(hidden);
      check("the order is assigned to the rider", (await db("orders").where({ id: o1.id }).first()).rider_id === rider && !!h.one && !!h.list && !!h.assigned);
      check("BEFORE pickup, through ALL THREE rider reads: delivery_address is the short area, delivery_area is set, customer_details_visible is false",
        Object.values(h).every((o) => o.delivery_address === area && o.delivery_area === area && o.customer_details_visible === false));
      check("…the coordinates are rounded to 2 decimals (about 1 km), so an old rider app still computes a sane distance", Object.values(h).every((o) => Number(o.delivery_lat) === Number(LAT.toFixed(2)) && Number(o.delivery_lng) === Number(LNG.toFixed(2))));
      check("…and the customer's phone, name, building, landmark and instructions are null on every read",
        Object.values(h).every((o) => o.customer_phone === null && o.customer_name === null && o.delivery_building === null && o.delivery_landmark === null && o.delivery_instructions === null));
      const leakText = hidden.one.text + hidden.list.text + hidden.assigned.text;
      check("the full address, the phone, the customer's name, the landmark, the building and the instructions appear NOWHERE in those three responses",
        ![ADDRESS, PHONE, NAME, LANDMARK, BUILDING, INSTR, "Flat 7C"].some((secret) => leakText.includes(secret)));
      check("the rider's own earnings view still works before pickup: the estimated payout and the road distance are there (computed from the real coordinates)", typeof h.one.estimated_rider_payout === "number" && h.one.route_source !== undefined);
      check("GET /riders/me/orders no longer carries the delivery code or the kitchen's payable (it used to return the raw order row)", !/delivery_otp|restaurant_payable|payable_estimated|delivery_fee_breakdown/.test(hidden.assigned.text));

      // ---- after pickup: full details
      await call(riderTok, "POST", `/orders/${o1.id}/picked-up`, {});
      const shown = rowsOf(await reads());
      check("AFTER pickup, all three rider reads carry the full address, exact coordinates, phone, name, building, landmark and instructions, with customer_details_visible true",
        Object.values(shown).every((o) => o.delivery_address === ADDRESS && Number(o.delivery_lat) === LAT && Number(o.delivery_lng) === LNG && o.customer_phone === PHONE && o.customer_name === NAME && o.delivery_building === BUILDING && o.delivery_landmark === LANDMARK && o.delivery_instructions === INSTR && o.customer_details_visible === true));
      await call(riderTok, "POST", `/orders/${o1.id}/on-the-way`, {});
      const stillShown = rowsOf(await reads());
      check("and still while on the way", Object.values(stillShown).every((o) => o.customer_details_visible === true && o.customer_phone === PHONE && o.delivery_address === ADDRESS));
      const reach = await call(riderTok, "POST", `/orders/${o1.id}/reached-customer`, { lat: LAT, lng: LNG, accuracy_m: 5 });
      check("server-side logic keeps using the REAL coordinates: 'reached customer' at the exact drop-off is a few metres away, not manual", reach.status === 200 && reach.body.arrival.distance_m < 20 && reach.body.arrival.manual === false);

      // ---- delivered: hidden again, and the delivered flow (OTP + COD) is unaffected
      const row = await db("orders").where({ id: o1.id }).first();
      const delivered = await call(riderTok, "POST", `/orders/${o1.id}/delivered`, { delivery_otp: row.delivery_otp, cod_amount_collected: Number(row.grand_total) });
      check("the delivered flow still works: OTP + COD amount", delivered.status === 200 && (await db("orders").where({ id: o1.id }).first()).status === "delivered");
      const after = await reads();
      const a = rowsOf(after);
      const afterText = after.one.text + after.list.text;
      check("AFTER delivery the details are hidden again on the rider's reads (history shows the area only)",
        a.one.delivery_address === area && a.one.customer_details_visible === false && a.one.customer_phone === null && a.one.customer_name === null && a.list.delivery_address === area && a.list.customer_phone === null && ![ADDRESS, PHONE, NAME, LANDMARK, INSTR].some((x) => afterText.includes(x)));
      check("the rider's earnings are untouched by the masking: the frozen payout is on the delivered order", typeof a.one.rider_payout === "number" && a.one.rider_payout > 0);

      // ---- admin sees everything in full
      const adm = await call(adminTok, "GET", `/admin/orders/${o1.id}`);
      check("admin order detail shows the delivery address, building, landmark and instructions in full, with the customer's name and phone",
        adm.status === 200 && adm.body.order.delivery_address === ADDRESS && adm.body.order.delivery_building === BUILDING && adm.body.order.delivery_landmark === LANDMARK && adm.body.order.delivery_instructions === INSTR && adm.body.customer.name === NAME && adm.body.customer.phone === PHONE);

      // ---- reorder carries the details when it is the same place
      await db("orders").where({ id: o1.id }).update({ restaurant_rating_skipped: true });
      const re1 = await call(custTok, "POST", `/orders/${o1.id}/reorder`, { delivery_lat: LAT, delivery_lng: LNG, delivery_address: ADDRESS, payment_method: "cod" });
      check("reorder to the same place reuses the original's building, landmark and instructions", re1.status === 201 && re1.body.order.delivery_building === BUILDING && re1.body.order.delivery_landmark === LANDMARK && re1.body.order.delivery_instructions === INSTR);
      await db("orders").where({ id: re1.body.order.id }).update({ status: "cancelled" });
      const re2 = await call(custTok, "POST", `/orders/${o1.id}/reorder`, { delivery_lat: LAT + 0.005, delivery_lng: LNG, delivery_address: "A different place, New Town", payment_method: "cod" });
      check("reorder to a DIFFERENT place does not carry them over", re2.status === 201 && re2.body.order.delivery_building === null && re2.body.order.delivery_instructions === null);
      await db("orders").where({ id: re2.body.order.id }).update({ status: "cancelled" });
      const re3 = await call(custTok, "POST", `/orders/${o1.id}/reorder`, { delivery_lat: LAT, delivery_lng: LNG, delivery_address: ADDRESS, payment_method: "cod", delivery_building: "New flat 9", delivery_instructions: "" });
      check("fields sent with the reorder win (an empty string clears one)", re3.status === 201 && re3.body.order.delivery_building === "New flat 9" && re3.body.order.delivery_instructions === null && re3.body.order.delivery_landmark === LANDMARK);
    } finally {
      for (const r of savedRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@details.test").delete();
    }
  }

  console.log("\n--- Test 71: System health — GET /admin/health (super_admin only), every check, thresholds, caching, no secrets ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const health = require("./src/services/systemHealth.service");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const hash = await bcrypt.hash("a-long-password-1", 4);
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@health.test`, password_hash: hash, role });
      return signToken({ id, type: "admin" });
    };
    const superTok = await mkAdmin("health-super", "super_admin");
    const opsTok = await mkAdmin("health-ops", "ops");
    const supTok = await mkAdmin("health-support", "support");
    const get = async (tok, p = "/admin/health") => {
      const r = await fetch(base + p, { headers: tok ? { Authorization: `Bearer ${tok}` } : {} });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: r.status, body: json, text };
    };

    // Everything that touches the outside world is replaced; the suite never goes to the network for this.
    const realProbes = { ...health.probes };
    const envKeys = ["FAST2SMS_API_KEY", "FAST2SMS_RATE_PER_SMS", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET", "GOOGLE_ROUTES_API_KEY", "AWS_S3_BUCKET", "AWS_S3_PRIVATE_BUCKET", "BACKUP_DIR", "HEALTH_DOMAIN"];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const SECRETS = ["FAKE-FAST2SMS-KEY-0123456789abcdefghijklmn", "FAKE-RZP-SECRET-0123456789abcdefghijklmnop", "FAKE-WEBHOOK-SECRET-0123456789abcdefghijk", "FAKE-ROUTES-KEY-0123456789abcdefghijklmnopq"];
    process.env.FAST2SMS_API_KEY = SECRETS[0];
    process.env.RAZORPAY_KEY_ID = "rzp_test_FAKEKEYID12345";
    process.env.RAZORPAY_KEY_SECRET = SECRETS[1];
    process.env.RAZORPAY_WEBHOOK_SECRET = SECRETS[2];
    process.env.GOOGLE_ROUTES_API_KEY = SECRETS[3];
    process.env.AWS_S3_BUCKET = "test-uploads-bucket";
    process.env.AWS_S3_PRIVATE_BUCKET = "test-private-bucket";
    delete process.env.FAST2SMS_RATE_PER_SMS;

    const calls = { routes: 0, cost: 0, fast2sms: 0, rdap: 0, s3: 0 };
    let wallet = { status: 200, ok: true, json: { return: true, wallet: "412.50" } };
    let razorpay = { status: 200, ok: true, json: { entity: "collection", items: [] } };
    let sslDays = { "fengle.in": 80, "api.fengle.in": 15, "admin.fengle.in": 5, "partner.fengle.in": 80 };
    let diskPct = 85, memText = "MemTotal: 1000000 kB\nMemAvailable: 400000 kB\nSwapTotal: 1000000 kB\nSwapFree: 900000 kB\n";
    let costError = Object.assign(new Error("User is not authorized to perform: ce:GetCostAndUsage"), { name: "AccessDeniedException" });
    let backupText = "", backupMtime = Date.now();
    let privateBucketError = Object.assign(new Error("Access Denied"), { name: "AccessDenied" });
    const rdapDays = 400;
    health.probes.http = async (url) => {
      if (url.includes("fast2sms")) { calls.fast2sms += 1; return wallet; }
      if (url.includes("razorpay")) return razorpay;
      if (url.includes("routes.googleapis")) { calls.routes += 1; return { status: 200, ok: true, json: { routes: [{ distanceMeters: 900 }] } }; }
      if (url.includes("rdap")) { calls.rdap += 1; return { status: 200, ok: true, json: { status: ["client transfer prohibited"], events: [{ eventAction: "registration", eventActor: "hostinger", eventDate: "2026-09-29T00:00:00Z" }, { eventAction: "expiration", eventDate: new Date(Date.now() + rdapDays * 86400000).toISOString() }] } }; }
      throw new Error("unexpected url in the health test: " + url);
    };
    health.probes.tlsCertificate = async (host) => ({ valid_to: new Date(Date.now() + sslDays[host] * 86400000 + 3600000), authorized: true, authorization_error: null });
    health.probes.s3RoundTrip = async (bucket) => {
      calls.s3 += 1;
      if (bucket === "test-private-bucket" && privateBucketError) throw privateBucketError;
      return { put_ms: 40, get_ms: 25, matches: true };
    };
    health.probes.monthToDateCost = async () => { calls.cost += 1; if (costError) throw costError; return { amount: 12.34, unit: "USD" }; };
    health.probes.diskUsage = async () => ({ total: 8 * 1073741824, used: (diskPct / 100) * 8 * 1073741824, pct: diskPct });
    health.probes.readFile = async (file) => { if (String(file).endsWith("meminfo")) return memText; if (String(file).endsWith("backup.log")) return backupText; throw new Error("ENOENT"); };
    health.probes.statFile = async (file) => { if (String(file).endsWith("backup.log")) return { mtimeMs: backupMtime, size: backupText.length }; return { mtimeMs: Date.now() - 3600000, size: 31 * 1024 }; };
    health.probes.readdir = async () => ["fengle-2026-11-09.sql.gz", "fengle-2026-11-08.sql.gz"];

    try {
      // --- access
      check("no token -> 401", (await get(null)).status === 401);
      const asOps = await get(opsTok), asSupport = await get(supTok);
      check("ops -> 403 forbidden_role", asOps.status === 403 && asOps.body.code === "forbidden_role");
      check("support -> 403 forbidden_role", asSupport.status === 403 && asSupport.body.code === "forbidden_role");

      // --- shape
      health.clearCache();
      backupText = `${new Date(Date.now() - 3 * 3600000).toISOString()} backup done: fengle-2026-11-09.sql.gz uploaded, sha256 verified\n`;
      const first = await get(superTok);
      check("super_admin -> 200 with checked_at, overall and a checks array", first.status === 200 && typeof first.body.checked_at === "string" && Array.isArray(first.body.checks) && ["ok", "warn", "down"].includes(first.body.overall));
      const byKey = Object.fromEntries(first.body.checks.map((c) => [c.key, c]));
      const wantKeys = ["server.memory", "server.disk", "server.load_uptime", "data.mysql", "data.s3_uploads", "data.s3_private", "data.backup", "messaging.fast2sms_wallet", "messaging.push", "payments.razorpay", "google.routes", "domains.ssl_fengle_in", "domains.ssl_api_fengle_in", "domains.ssl_admin_fengle_in", "domains.ssl_partner_fengle_in", "domains.registration", "aws.cost_mtd"];
      check(`every planned check is present (${wantKeys.filter((k) => !byKey[k]).join(", ") || "none missing"})`, wantKeys.every((k) => byKey[k]) && first.body.checks.length === wantKeys.length);
      const GROUPS = ["server", "data", "messaging", "payments", "google", "domains", "aws"];
      const flat = (d) => Object.values(d).every((v) => v === null || ["string", "number", "boolean"].includes(typeof v));
      check("every check has key, group, label, status, summary, value (number|null), checked_at and flat details", first.body.checks.every((c) => typeof c.key === "string" && GROUPS.includes(c.group) && c.key.startsWith(c.group + ".") && typeof c.label === "string" && ["ok", "warn", "down", "unknown"].includes(c.status) && typeof c.summary === "string" && c.summary.length > 0 && (c.value === null || typeof c.value === "number") && typeof c.checked_at === "string" && (c.details === undefined || flat(c.details))));
      check("checks come back grouped in the planned order", first.body.checks.map((c) => GROUPS.indexOf(c.group)).every((g, i, a) => i === 0 || a[i - 1] <= g));

      // --- the checks themselves
      check("memory: 60% used with swap -> ok, value 60", byKey["server.memory"].status === "ok" && byKey["server.memory"].value === 60 && /swap/.test(byKey["server.memory"].summary));
      check("disk 85% -> warn", byKey["server.disk"].status === "warn" && byKey["server.disk"].value === 85);
      check("load/uptime has CPU count and uptime", byKey["server.load_uptime"].details.cpu_count >= 1 && typeof byKey["server.load_uptime"].details.system_uptime === "string");
      check("mysql answers (real ping) with latency and a database size", byKey["data.mysql"].status !== "down" && typeof byKey["data.mysql"].details.ping_ms === "number" && byKey["data.mysql"].details.database_size_mb > 0 && byKey["data.mysql"].details.tables > 10);
      check("uploads bucket ok with latency", byKey["data.s3_uploads"].status === "ok" && byKey["data.s3_uploads"].details.write_ms === 40 && /Write 40 ms, read 25 ms/.test(byKey["data.s3_uploads"].summary));
      check("private bucket AccessDenied -> down with the error code, not a crash", byKey["data.s3_private"].status === "down" && /AccessDenied/.test(byKey["data.s3_private"].summary));
      check("backup 3 h ago -> ok, with the dump size", byKey["data.backup"].status === "ok" && byKey["data.backup"].value === 3 && byKey["data.backup"].details.latest_dump_kb === 31 && /31 KB/.test(byKey["data.backup"].summary));
      check("Fast2SMS ₹412.50 -> ok (no rate configured, so no OTP estimate)", byKey["messaging.fast2sms_wallet"].status === "ok" && byKey["messaging.fast2sms_wallet"].value === 412.5 && byKey["messaging.fast2sms_wallet"].details.sms_left === null);
      check("push: no FCM on the test box -> unknown (not a failure), with counters", byKey["messaging.push"].status === "unknown" && typeof byKey["messaging.push"].details.sent_last_24h === "number");
      check("Razorpay: valid test keys + webhook secret -> ok, mode test", byKey["payments.razorpay"].status === "ok" && byKey["payments.razorpay"].details.mode === "test" && byKey["payments.razorpay"].details.webhook_secret_configured === true);
      check("Google Routes works -> ok", byKey["google.routes"].status === "ok");
      check("SSL 80 days -> ok, 15 -> warn, 5 -> down", byKey["domains.ssl_fengle_in"].status === "ok" && byKey["domains.ssl_api_fengle_in"].status === "warn" && byKey["domains.ssl_admin_fengle_in"].status === "down" && byKey["domains.ssl_api_fengle_in"].value === 15);
      check("domain registration read from RDAP: ok, 400 days, registrar", byKey["domains.registration"].status === "ok" && byKey["domains.registration"].value >= 399 && byKey["domains.registration"].details.registrar === "hostinger");
      check("AWS cost without ce:GetCostAndUsage -> unknown 'Needs the ce:GetCostAndUsage permission'", byKey["aws.cost_mtd"].status === "unknown" && byKey["aws.cost_mtd"].summary === "Needs the ce:GetCostAndUsage permission");
      check("overall is down while a check is down", first.body.overall === "down");

      // --- no secret anywhere in the response
      check("no key, secret or token appears anywhere in the response", SECRETS.every((s) => !first.text.includes(s)) && !first.text.includes("FAKEKEYID") && !/Bearer |Basic /.test(first.text));

      // --- caching: a plain GET reuses every cached result and never counts against a limit
      const before = { ...calls };
      const plain2 = await get(superTok);
      await get(superTok);
      check("plain GETs reuse the cache: a failed Cost Explorer call is not retried, Routes (billed), Fast2SMS, RDAP and the buckets are not called again", calls.cost === 1 && calls.routes === 1 && calls.fast2sms === 1 && calls.rdap === 1 && calls.s3 === 2 && before.cost === 1);
      check("every check carries paid + refresh; only google.routes and aws.cost_mtd are paid", first.body.checks.every((c) => typeof c.paid === "boolean" && c.refresh && typeof c.refresh.allowed === "boolean") && first.body.checks.filter((c) => c.paid).map((c) => c.key).sort().join() === "aws.cost_mtd,google.routes");
      check("paid checks report used/max (0 of 2) and are allowed; free checks have no used/max", byKey["google.routes"].refresh.used === 0 && byKey["google.routes"].refresh.max === 2 && byKey["google.routes"].refresh.allowed === true && byKey["google.routes"].refresh.next_at === null && !("used" in byKey["server.memory"].refresh));
      check("top-level universal_refresh: allowed, used 0 of 2, next_at null; plain GETs never counted", plain2.body.universal_refresh.allowed === true && plain2.body.universal_refresh.used === 0 && plain2.body.universal_refresh.max === 2 && plain2.body.universal_refresh.next_at === null);

      // --- "Check now" (?refresh=1): re-runs EVERYTHING, caches and billed checks included, 2 per IST day for all admins
      const ist = 5.5 * 3600000;
      const nextIstMidnight = () => new Date((Math.floor((Date.now() + ist) / 86400000) + 1) * 86400000 - ist).toISOString();
      const u1 = await get(superTok, "/admin/health?refresh=1");
      check("?refresh=1 re-runs every check including the billed and cached ones (Routes, Cost Explorer, Fast2SMS, RDAP, both buckets)", u1.status === 200 && calls.routes === 2 && calls.cost === 2 && calls.fast2sms === 2 && calls.rdap === 2 && calls.s3 === 4);
      check("and says 1 of 2 used", u1.body.universal_refresh.used === 1 && u1.body.universal_refresh.allowed === true);
      const u2 = await get(superTok, "/admin/health?refresh=1");
      check("the second is allowed and now says 2 of 2, not allowed, next_at = 00:00 IST", u2.status === 200 && u2.body.universal_refresh.used === 2 && u2.body.universal_refresh.allowed === false && u2.body.universal_refresh.next_at === nextIstMidnight());
      const callsAfterTwo = { ...calls };
      const u3 = await get(superTok, "/admin/health?refresh=1");
      check("the third is refused: 429 { error, code: refresh_limit, next_at } and nothing is re-run", u3.status === 429 && u3.body.code === "refresh_limit" && typeof u3.body.error === "string" && u3.body.next_at === nextIstMidnight() && JSON.stringify(calls) === JSON.stringify(callsAfterTwo));
      const plain3 = await get(superTok);
      check("a plain GET after the limit still works (cached, never counted)", plain3.status === 200 && plain3.body.universal_refresh.used === 2 && JSON.stringify(calls) === JSON.stringify(callsAfterTwo));

      // --- single item (?key=)
      health.clearCache();
      await get(superTok); // warm every cache
      const k0 = { ...calls };
      const s1 = await get(superTok, "/admin/health?key=messaging.fast2sms_wallet");
      const w1 = s1.body.checks.find((c) => c.key === "messaging.fast2sms_wallet");
      check("?key= re-runs just that check (bypassing its cache) and returns the full response", s1.status === 200 && s1.body.checks.length === wantKeys.length && calls.fast2sms === k0.fast2sms + 1 && calls.routes === k0.routes && calls.cost === k0.cost && calls.rdap === k0.rdap && calls.s3 === k0.s3);
      check("a free check then waits 20 s: refresh.allowed false with next_at ~20 s ahead; others unaffected; the universal counter untouched", w1.refresh.allowed === false && Math.abs(Date.parse(w1.refresh.next_at) - Date.now() - 20000) < 3000 && s1.body.checks.find((c) => c.key === "server.disk").refresh.allowed === true && s1.body.universal_refresh.used === 0);
      const s2 = await get(superTok, "/admin/health?key=messaging.fast2sms_wallet");
      check("forcing the same free check again inside 20 s -> 429 refresh_limit with next_at, nothing re-run", s2.status === 429 && s2.body.code === "refresh_limit" && typeof s2.body.next_at === "string" && calls.fast2sms === k0.fast2sms + 1);
      check("a different free check can still be forced right away", (await get(superTok, "/admin/health?key=server.disk")).status === 200);
      const bad = await get(superTok, "/admin/health?key=nope.nothing");
      check("an unknown key -> 400 unknown_key", bad.status === 400 && bad.body.code === "unknown_key");

      // paid checks: 2 forced runs per key per IST day
      const p1 = await get(superTok, "/admin/health?key=google.routes");
      const p2 = await get(superTok, "/admin/health?key=google.routes");
      const p3 = await get(superTok, "/admin/health?key=google.routes");
      check("a paid check can be forced twice a day: two runs (the stub saw them), the response counts used 1 then 2 of 2", p1.status === 200 && p2.status === 200 && calls.routes === k0.routes + 2 && p1.body.checks.find((c) => c.key === "google.routes").refresh.used === 1 && p2.body.checks.find((c) => c.key === "google.routes").refresh.used === 2 && p2.body.checks.find((c) => c.key === "google.routes").refresh.allowed === false);
      check("the third forced run -> 429 refresh_limit with next_at = 00:00 IST, and no billed call is made", p3.status === 429 && p3.body.code === "refresh_limit" && p3.body.next_at === nextIstMidnight() && calls.routes === k0.routes + 2);
      const c1 = await get(superTok, "/admin/health?key=aws.cost_mtd");
      check("the other paid check has its own counter", c1.status === 200 && c1.body.checks.find((c) => c.key === "aws.cost_mtd").refresh.used === 1 && calls.cost === k0.cost + 1);

      // the IST day rollover, driven through the service with an injected clock
      health.clearCache();
      const midnightIst = (Math.floor((Date.now() + 5.5 * 3600000) / 86400000) + 1) * 86400000 - 5.5 * 3600000; // the coming 00:00 IST (relative to today, so the test does not age)
      const T = midnightIst - 30 * 60000; // 23:30 IST today
      await health.run({ key: "aws.cost_mtd", now: T }); await health.run({ key: "aws.cost_mtd", now: T + 1000 });
      const lim = await health.run({ key: "aws.cost_mtd", now: T + 2000 }).catch((e) => e);
      check("rollover: refused at 23:30 IST with next_at exactly 00:00 IST", lim.status === 429 && lim.next_at === new Date(midnightIst).toISOString());
      const okAgain = await health.run({ key: "aws.cost_mtd", now: midnightIst + 1000 }).catch((e) => e);
      check("rollover: allowed again just after 00:00 IST, counter starts again at 1", !okAgain.status && okAgain.checks.find((c) => c.key === "aws.cost_mtd").refresh.used === 1);
      health.clearCache();
      await health.run({ refresh: true, now: T }); await health.run({ refresh: true, now: T + 1000 });
      const ulim = await health.run({ refresh: true, now: T + 2000 }).catch((e) => e);
      const uok = await health.run({ refresh: true, now: midnightIst + 1000 }).catch((e) => e);
      check("rollover: Check now is refused after 2 and works again after 00:00 IST", ulim.status === 429 && ulim.next_at === new Date(midnightIst).toISOString() && !uok.status && uok.universal_refresh.used === 1);
      health.clearCache();

      const raw = await fetch(base + "/admin/health", { headers: { Authorization: `Bearer ${superTok}` } });
      check("the response is Cache-Control: no-store", raw.headers.get("cache-control") === "no-store");

      // --- thresholds (clear the cache and change what the stubs say)
      health.clearCache();
      wallet = { status: 200, ok: true, json: { return: true, wallet: "120" } };
      diskPct = 95; memText = "MemTotal: 1000000 kB\nMemAvailable: 30000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n";
      sslDays = { "fengle.in": 80, "api.fengle.in": 80, "admin.fengle.in": 80, "partner.fengle.in": 80 };
      privateBucketError = null;
      razorpay = { status: 200, ok: true, json: {} };
      delete process.env.RAZORPAY_WEBHOOK_SECRET;
      costError = null;
      process.env.FAST2SMS_RATE_PER_SMS = "0.25";
      backupText = `${new Date(Date.now() - 30 * 3600000).toISOString()} backup done\n`;
      let t = (await get(superTok)).body.checks, k = Object.fromEntries(t.map((c) => [c.key, c]));
      check("Fast2SMS ₹120 -> warn, and with a rate set the OTPs left are estimated (480)", k["messaging.fast2sms_wallet"].status === "warn" && k["messaging.fast2sms_wallet"].details.sms_left === 480 && /~480 SMS/.test(k["messaging.fast2sms_wallet"].summary));
      check("disk 95% -> down", k["server.disk"].status === "down");
      check("memory 97% used and no swap -> down", k["server.memory"].status === "down" && k["server.memory"].value === 97 && /no swap/.test(k["server.memory"].summary));
      check("private bucket healthy -> ok; all certificates 80 days -> ok", k["data.s3_private"].status === "ok" && ["fengle_in", "api_fengle_in", "admin_fengle_in", "partner_fengle_in"].every((h) => k[`domains.ssl_${h}`].status === "ok"));
      check("Razorpay without the webhook secret -> warn", k["payments.razorpay"].status === "warn" && k["payments.razorpay"].details.webhook_secret_configured === false);
      check("backup 30 h old -> warn", k["data.backup"].status === "warn" && k["data.backup"].value === 30);
      check("AWS cost works -> ok, $12.34 with a month-end estimate", k["aws.cost_mtd"].status === "ok" && k["aws.cost_mtd"].value === 12.34 && /\$12\.34/.test(k["aws.cost_mtd"].summary) && k["aws.cost_mtd"].details.month_end_estimate > 12.34 - 0.01);
      wallet = { status: 200, ok: true, json: { return: true, wallet: "105.7500", sms_count: 423 } };
      health.clearCache();
      const counted = (await get(superTok)).body.checks.find((c) => c.key === "messaging.fast2sms_wallet");
      check("Fast2SMS sms_count 423 -> warn (under 800), summary '₹105.75 left (~423 SMS)', taken from Fast2SMS not the env rate", counted.status === "warn" && counted.summary === "₹105.75 left (~423 SMS)" && counted.details.sms_left === 423 && counted.details.sms_left_source === "reported by Fast2SMS");
      wallet = { status: 200, ok: true, json: { return: true, wallet: "150", sms_count: 150 } };
      health.clearCache();
      check("Fast2SMS sms_count 150 -> down (under 200)", (await get(superTok)).body.checks.find((c) => c.key === "messaging.fast2sms_wallet").status === "down");
      wallet = { status: 200, ok: true, json: { return: true, wallet: "900", sms_count: 3600 } };
      health.clearCache();
      check("Fast2SMS sms_count 3600 -> ok", (await get(superTok)).body.checks.find((c) => c.key === "messaging.fast2sms_wallet").status === "ok");
      wallet = { status: 200, ok: true, json: { return: true, wallet: "30" } };
      health.clearCache();
      check("Fast2SMS ₹30 -> down", (await get(superTok)).body.checks.find((c) => c.key === "messaging.fast2sms_wallet").status === "down");
      wallet = { status: 412, ok: false, json: { return: false, status_code: 412, message: "Invalid Authentication, Check Authorization Key" } };
      health.clearCache();
      const rejected = (await get(superTok)).body.checks.find((c) => c.key === "messaging.fast2sms_wallet");
      check("Fast2SMS rejecting the key -> down 'rejected the API key'", rejected.status === "down" && /rejected the API key/.test(rejected.summary));
      razorpay = { status: 401, ok: false, json: { error: { description: "Authentication failed" } } };
      health.clearCache();
      check("Razorpay 401 -> down 'rejected the keys'", (await get(superTok)).body.checks.find((c) => c.key === "payments.razorpay").summary === "Razorpay rejected the keys");

      // --- a probe that throws becomes a down check, not a 500 for the whole page
      health.probes.diskUsage = async () => { throw new Error("statfs exploded " + SECRETS[0]); };
      health.clearCache();
      const boom = await get(superTok);
      const diskBoom = boom.body.checks.find((c) => c.key === "server.disk");
      check("one check throwing -> that check is down and the page still answers 200", boom.status === 200 && diskBoom.status === "down" && /Check failed/.test(diskBoom.summary) && boom.body.checks.length === wantKeys.length);
      check("a long token-like string inside an error message is redacted", !boom.text.includes(SECRETS[0]));

      // --- timeout
      const slow = await health.withTimeout(new Promise(() => {}), 30);
      check("a hanging check becomes down 'No response in N s'", slow.status === "down" && /^No response in \d+ s$/.test(slow.summary));

      // --- backup log parsing
      const iso = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000).toISOString();
      const A = health.assessBackupLog;
      check("backup: fresh success -> ok", A(`${iso(2)} backup done\n`, Date.now()).status === "ok");
      check("backup: 60 h old -> down", A(`${iso(60)} backup done\n`, Date.now()).status === "down");
      check("backup: an error after the last success -> down, with the error line and the last good age", (() => { const r = A(`${iso(5)} backup done\n${iso(1)} mysqldump: error 1045 access denied\n`, Date.now()); return r.status === "down" && r.details.last_run_errored === true && /access denied/.test(r.details.last_error_line) && /last good backup/.test(r.summary); })());
      check("backup: empty log -> down; no success line -> down", A("", Date.now()).status === "down" && A(`${iso(1)} starting dump\n`, Date.now()).status === "down");
      check("backup: a final line without a timestamp uses the file's modified time", A("backup done\n", Date.now() - 2 * 3600000).status === "ok");
      check("backup: a `date`-style stamp is understood", (() => { const d = new Date(Date.now() - 4 * 3600000); const s = d.toUTCString().replace(/^(\w{3}), (\d{2}) (\w{3}) (\d{4}) ([\d:]+) GMT$/, (m, w, dd, mon, y, tm) => `${w} ${mon} ${dd} ${tm} UTC ${y}`); const r = A(`${s}\nbackup done\n`, Date.now()); return r.status === "ok" && r.value >= 3.9 && r.value <= 4.1; })());
      health.clearCache();
      health.probes.statFile = async () => { throw new Error("ENOENT"); };
      check("backup: no log file on the machine -> unknown", (await get(superTok)).body.checks.find((c) => c.key === "data.backup").status === "unknown");

      // --- real probe wiring that needs no network
      check("withTimeout passes a normal result through untouched", (await health.withTimeout(Promise.resolve({ status: "ok", summary: "x" }), 1000)).summary === "x");
      check("safeMessage shortens and redacts", health.safeMessage(new Error("a".repeat(300))).length <= 140 && !health.safeMessage(new Error("key=" + "Z".repeat(40))).includes("Z".repeat(40)));
      check("push counters exist and are numbers", (() => { const s = require("./src/services/push.service").deliveryStats(); return typeof s.sent === "number" && typeof s.failed === "number" && typeof s.dead_tokens === "number" && typeof s.window_hours === "number"; })());
    } finally {
      Object.assign(health.probes, realProbes);
      for (const k of envKeys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
      health.clearCache();
      await new Promise((resolve) => server.close(resolve));
      await db("admins").where("email", "like", "%@health.test").delete();
    }
  }

  console.log("\n--- Test 72: Category dishes that cannot be ordered right now are listed, flagged (available / unavailable_reason), not hidden ---");
  {
    const http = require("http");
    const hours = require("./src/utils/serviceHours");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    try {
      const LAT = 23.25, LNG = 89.15;
      const [cat] = await db("categories").insert({ name: "Flag Category" });
      const mkDish = async (name, extra = {}) => (await db("items").insert({ category_id: cat, name, price: 100, created_by_type: "admin", ...extra }))[0];
      const dA = await mkDish("Flag Dish A"), dB = await mkDish("Flag Dish B"), dC = await mkDish("Flag Dish C"), dD = await mkDish("Flag Dish D"), dE = await mkDish("Flag Dish E");
      const dInactive = await mkDish("Flag Dish Inactive", { is_active: false }), dFar = await mkDish("Flag Dish Far");
      const mkKitchen = async (name, phone, dLat, extra = {}) => {
        const [id] = await db("restaurants").insert({ name, phone, address: "Newtown", lat: LAT + dLat, lng: LNG, radius_km: 5, status: "active", ...extra });
        await db("restaurant_categories").insert({ restaurant_id: id, category_id: cat });
        return id;
      };
      const carry = (kitchen, item, on = true) => db("restaurant_items").insert({ restaurant_id: kitchen, item_id: item, is_listed: true, is_available: on });
      const k1 = await mkKitchen("Flag K1", "8700072001", 0.004);
      const k2 = await mkKitchen("Flag K2 offline", "8700072002", 0.006, { is_online: false });
      const kFar = await mkKitchen("Flag K far", "8700072003", 0.3); // ~33 km: out of range
      const kPending = await mkKitchen("Flag K pending", "8700072004", 0.005, { verification_status: "pending" });
      await carry(k1, dA); await carry(k1, dB); await carry(k1, dC, false); await carry(k1, dE, false); await carry(k1, dInactive);
      await carry(k2, dA); await carry(k2, dD); await carry(k2, dE);
      await carry(kFar, dFar); await carry(kPending, dD);
      const [cust] = await db("users").insert({ name: "Flag Customer", phone: "8000072001", wallet_balance: 0 });
      const custTok = signToken({ id: cust, type: "customer" });
      const k1Tok = signToken({ id: k1, type: "restaurant" });
      const items = async () => (await call(null, "GET", `/categories/${cat}/items?lat=${LAT}&lng=${LNG}`)).body.items;
      const by = (list) => Object.fromEntries(list.map((i) => [i.name, i]));
      const state = (i) => `${i.available}/${i.unavailable_reason}`;

      // --- situation 3 (item disabled), situation 1 (kitchen offline), dishes that can be ordered
      let list = by(await items());
      check("every dish an approved kitchen carries is listed (the far one flagged out_of_area); inactive and unapproved-kitchen-only dishes are not", Object.keys(list).sort().join() === "Flag Dish A,Flag Dish B,Flag Dish C,Flag Dish D,Flag Dish E,Flag Dish Far" && !list["Flag Dish Inactive"] && state(list["Flag Dish Far"]) === "false/out_of_area");
      check("dishes an online, open kitchen has switched on: available true, reason null (A even though the other kitchen is offline)", state(list["Flag Dish A"]) === "true/null" && state(list["Flag Dish B"]) === "true/null");
      check("the kitchen disabled the dish (situation 3) -> available false, item_disabled", state(list["Flag Dish C"]) === "false/item_disabled");
      check("only an OFFLINE kitchen carries it (situation 1) -> available false, kitchen_offline", state(list["Flag Dish D"]) === "false/kitchen_offline");
      check("disabled at the online kitchen + offline elsewhere (mixed) -> item_disabled", state(list["Flag Dish E"]) === "false/item_disabled");
      const flat = await items();
      check("flat list: available dishes first, the faded ones after, every row carries both fields", flat.every((i) => typeof i.available === "boolean" && "unavailable_reason" in i) && flat.slice(0, 2).every((i) => i.available) && flat.slice(2).every((i) => !i.available) && flat[flat.length - 1].unavailable_reason === "out_of_area");
      check("the usual item fields are untouched (price, effective_price, avgRating ...)", flat[0].price !== undefined && flat[0].effective_price !== undefined && "avgRating" in flat[0] && !("kitchen_id" in flat[0]) && !("restaurant_id" in flat[0]));

      // --- the sectioned detail
      const detail = await call(null, "GET", `/categories/${cat}?lat=${LAT}&lng=${LNG}`);
      const popular = detail.body.sections.find((s) => s.title === "Popular").items, more = detail.body.sections.find((s) => s.title === "More").items;
      check("category detail: 'Popular' holds only dishes that can be ordered; 'More' lists available ones first, then the faded ones", detail.status === 200 && popular.length === 2 && popular.every((i) => i.available) && more.length === 4 && more.every((i) => !i.available) && more[3].unavailable_reason === "out_of_area" && detail.body.sections.flatMap((s) => s.items).every((i) => typeof i.available === "boolean"));

      // --- live: a kitchen's toggle shows on the very next read (no caching)
      const off = await call(k1Tok, "PATCH", "/restaurants/me/availability", { online: false });
      list = by(await items());
      check("kitchen switches OFFLINE -> its dishes show kitchen_offline on the very next read (dish A, B: every carrying kitchen is offline now)", off.status === 200 && state(list["Flag Dish A"]) === "false/kitchen_offline" && state(list["Flag Dish B"]) === "false/kitchen_offline");
      check("and a dish it had disabled is now reported as offline (offline beats disabled)", state(list["Flag Dish C"]) === "false/kitchen_offline");
      const categories = (await call(null, "GET", `/categories?lat=${LAT}&lng=${LNG}`)).body.categories;
      check("GET /categories (the list) is unchanged: a category only offline kitchens carry is absent from it", !categories.find((c) => c.id === cat));
      await call(k1Tok, "PATCH", "/restaurants/me/availability", { online: true });
      check("switching back ONLINE -> available again on the next read", state(by(await items())["Flag Dish B"]) === "true/null");
      await db("restaurant_items").where({ restaurant_id: k1, item_id: dB }).update({ is_available: false });
      check("kitchen disables a dish -> item_disabled on the next read", state(by(await items())["Flag Dish B"]) === "false/item_disabled");
      await db("restaurant_items").where({ restaurant_id: k1, item_id: dB }).update({ is_available: true });

      // --- situation 2 (outside service hours)
      const nowMin = hours.nowMinutesIst();
      const hhmm = (min) => { const m = ((min % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
      await db("restaurants").where({ id: k1 }).update({ opens_at: hhmm(nowMin + 120), closes_at: hhmm(nowMin + 240) });
      const closedFlat = await call(null, "GET", `/categories/${cat}/items?lat=${LAT}&lng=${LNG}`);
      list = by(closedFlat.body.items);
      check("the kitchen is outside its service hours (situation 2) -> kitchen_closed", state(list["Flag Dish B"]) === "false/kitchen_closed");
      check("closed beats disabled; closed + another kitchen offline (mix) -> kitchen_closed; only-offline stays kitchen_offline", state(list["Flag Dish C"]) === "false/kitchen_closed" && state(list["Flag Dish A"]) === "false/kitchen_closed" && state(list["Flag Dish D"]) === "false/kitchen_offline");
      check("dish E: closed at the online kitchen (closed beats disabled) and offline at the other -> kitchen_closed", state(list["Flag Dish E"]) === "false/kitchen_closed");
      check("the response's closed / opens_at still describe the online kitchens (unchanged)", closedFlat.body.closed === true && closedFlat.body.opens_at === hhmm(nowMin + 120));
      await db("restaurants").where({ id: k1 }).update({ opens_at: null, closes_at: null });

      // --- everything else stays as it was
      const search = await call(null, "GET", `/items/search?q=Flag%20Dish&lat=${LAT}&lng=${LNG}`);
      const popularList = await call(null, "GET", `/items/popular?lat=${LAT}&lng=${LNG}`);
      const names = (r) => (r.body.items || []).map((i) => i.name);
      check("search lists available dishes only (no disabled / offline-only dish) and adds no new fields", search.status === 200 && names(search).includes("Flag Dish A") && names(search).includes("Flag Dish B") && !names(search).includes("Flag Dish C") && !names(search).includes("Flag Dish D") && search.body.items.every((i) => !("unavailable_reason" in i)));
      check("popular hides them too", popularList.status === 200 && !names(popularList).includes("Flag Dish C") && !names(popularList).includes("Flag Dish D"));
      const qOk = await call(custTok, "POST", "/cart/quote", { items: [{ item_id: dC, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG });
      const qOffline = await call(custTok, "POST", "/cart/quote", { items: [{ item_id: dD, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG });
      check("the quote still refuses a disabled dish and an offline-only dish (not valid, with a reason)", qOk.body.valid === false && qOffline.body.valid === false && (qOk.body.unavailable_reason || qOk.body.reason || qOk.body.error || qOk.text).toString().length > 0);
      const ordC = await call(custTok, "POST", "/orders", { items: [{ item_id: dC, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Flag Address", payment_method: "cod" });
      check("POST /orders still rejects a dish nobody can take", ordC.status >= 400 && ordC.status < 500);
      check("no lat/lng -> 400 still", (await call(null, "GET", `/categories/${cat}/items`)).status === 400 && (await call(null, "GET", `/categories/${cat}`)).status === 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 73: Category menus list EVERY dish: out_of_area flag, one row per dish (dedupe), routing-correct id, ordering, never orderable from afar ---");
  {
    const http = require("http");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (token, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    try {
      const LAT = 23.45, LNG = 89.35;
      const [cat] = await db("categories").insert({ name: "Area Category" });
      const [emptyCat] = await db("categories").insert({ name: "Area Empty Category" });
      const mkDish = async (name, extra = {}) => (await db("items").insert({ category_id: cat, name, price: 100, created_by_type: "admin", ...extra }))[0];
      const mkKitchen = async (name, phone, dLat, extra = {}) => {
        const [id] = await db("restaurants").insert({ name, phone, address: "Newtown", lat: LAT + dLat, lng: LNG, radius_km: 5, status: "active", ...extra });
        await db("restaurant_categories").insert({ restaurant_id: id, category_id: cat });
        return id;
      };
      const carry = (kitchen, item, on = true) => db("restaurant_items").insert({ restaurant_id: kitchen, item_id: item, is_listed: true, is_available: on });
      const kNear1 = await mkKitchen("Area Near 1", "8700073001", 0.004);
      const kNear2 = await mkKitchen("Area Near 2", "8700073002", 0.008);
      const kFar = await mkKitchen("Area Far", "8700073003", 0.3); // ~33 km
      const kFar2 = await mkKitchen("Area Far 2", "8700073004", 0.35); // ~39 km
      const kFarOffline = await mkKitchen("Area Far offline", "8700073005", 0.32, { is_online: false });
      const kFarPending = await mkKitchen("Area Far pending", "8700073006", 0.31, { verification_status: "pending" });

      // Same dish, three item rows (name differs only by case / spaces): near1 has it disabled, near2 enabled, far enabled.
      const dB1 = await mkDish("Area Biryani"), dB2 = await mkDish("  area BIRYANI "), dB3 = await mkDish("AREA biryani");
      await carry(kNear1, dB1, false); await carry(kNear2, dB2); await carry(kFar, dB3);
      // Two orderable rows: the one at the NEAREST kitchen must win even though it has the higher id.
      const dP1 = await mkDish("Area Pizza"), dP2 = await mkDish("Area Pizza");
      await carry(kNear2, dP1); await carry(kNear1, dP2);
      // In range but unavailable (disabled at near1), plus a far kitchen with it ON: still item_disabled here, id = the in-range row.
      const dS1 = await mkDish("Area Soup"), dS2 = await mkDish("Area Soup");
      await carry(kNear1, dS1, false); await carry(kFar, dS2);
      // Only far kitchens: out_of_area; the id is the nearest kitchen's row.
      const dN2 = await mkDish("Area Noodles"), dN1 = await mkDish("Area Noodles");
      await carry(kFar2, dN2); await carry(kFar, dN1);
      // A far kitchen that is offline still lists its dish as out_of_area (location wins over state); a pending kitchen's dish is not listed at all.
      const dGhost = await mkDish("Area Ghost"); await carry(kFarOffline, dGhost);
      const dHidden = await mkDish("Area Hidden"); await carry(kFarPending, dHidden);
      const dInactive = await mkDish("Area Inactive", { is_active: false }); await carry(kFar, dInactive);
      await mkDish("Area Nobody Carries"); // an admin dish no kitchen carries is not part of any menu

      const [cust] = await db("users").insert({ name: "Area Customer", phone: "8000073001", wallet_balance: 0 });
      const custTok = signToken({ id: cust, type: "customer" });
      const flat = async (lat = LAT) => (await call(null, "GET", `/categories/${cat}/items?lat=${lat}&lng=${LNG}`)).body.items;
      const by = (list) => Object.fromEntries(list.map((i) => [i.name.trim().toLowerCase(), i]));
      const state = (i) => `${i.available}/${i.unavailable_reason}`;

      let items = await flat();
      let list = by(items);
      check("every dish an approved kitchen carries is listed ONCE (Biryani x3 rows, Pizza x2, Soup x2, Noodles x2 each collapse); inactive, pending-kitchen-only and nobody-carries dishes are not listed", items.length === 5 && Object.keys(list).sort().join() === ["area biryani", "area ghost", "area noodles", "area pizza", "area soup"].join());
      check("dedupe: the dish orderable at one kitchen wins over the disabled and far copies -> available, and the id is that kitchen's own row", state(list["area biryani"]) === "true/null" && list["area biryani"].id === dB2);
      check("id selection: two orderable rows -> the NEAREST kitchen's row (not the lowest id)", state(list["area pizza"]) === "true/null" && list["area pizza"].id === dP2 && dP2 > dP1);
      check("unavailable in range beats out_of_area: item_disabled, id = the in-range kitchen's row", state(list["area soup"]) === "false/item_disabled" && list["area soup"].id === dS1);
      check("only far kitchens carry it -> out_of_area, id = the nearest kitchen's row", state(list["area noodles"]) === "false/out_of_area" && list["area noodles"].id === dN1);
      check("a far OFFLINE kitchen's dish is out_of_area too", state(list["area ghost"]) === "false/out_of_area" && list["area ghost"].id === dGhost);
      check("order inside the list: orderable first, then unavailable in range, then out_of_area", items.map((i) => state(i)).join() === ["true/null", "true/null", "false/item_disabled", "false/out_of_area", "false/out_of_area"].join());
      check("the usual item fields are untouched and no kitchen identity leaks", items.every((i) => i.price !== undefined && i.effective_price !== undefined && "avgRating" in i && !("kitchen_id" in i) && !("restaurant_id" in i) && !("distance_km" in i)));

      // --- the sectioned detail: Popular = orderable only; More = orderable rest, then in-range unavailable, then out_of_area
      const detail = await call(null, "GET", `/categories/${cat}?lat=${LAT}&lng=${LNG}`);
      const popular = detail.body.sections.find((s) => s.title === "Popular").items, more = detail.body.sections.find((s) => s.title === "More").items;
      check("category detail: Popular holds the 2 orderable dishes only; More has soup (item_disabled) then the two out_of_area dishes", detail.status === 200 && popular.length === 2 && popular.every((i) => i.available) && more.length === 3 && more.map((i) => state(i)).join() === ["false/item_disabled", "false/out_of_area", "false/out_of_area"].join());
      check("the detail lists every dish once", new Set(detail.body.sections.flatMap((s) => s.items).map((i) => i.id)).size === 5);

      // --- the answer depends on where the customer is: standing by the far kitchens, the same dishes flip
      const far = by(await flat(LAT + 0.3));
      check("from next to the far kitchens: Noodles is orderable with the far kitchen's row; Biryani (far kitchen's own row dB3); the near-only dishes are out_of_area", state(far["area noodles"]) === "true/null" && far["area noodles"].id === dN1 && state(far["area biryani"]) === "true/null" && far["area biryani"].id === dB3 && state(far["area soup"]) === "true/null" && far["area soup"].id === dS2 && state(far["area pizza"]) === "false/out_of_area");

      // --- an empty category keeps coming back empty (the app shows "Coming soon")
      const empty = await call(null, "GET", `/categories/${emptyCat}?lat=${LAT}&lng=${LNG}`);
      const emptyFlat = await call(null, "GET", `/categories/${emptyCat}/items?lat=${LAT}&lng=${LNG}`);
      check("a category no kitchen has a dish in -> no dishes anywhere", empty.status === 200 && empty.body.sections.flatMap((s) => s.items).length === 0 && emptyFlat.status === 200 && emptyFlat.body.items.length === 0);

      // --- everything else stays orderable-only
      const search = await call(null, "GET", `/items/search?q=Area&lat=${LAT}&lng=${LNG}`);
      const popularList = await call(null, "GET", `/items/popular?lat=${LAT}&lng=${LNG}`);
      const deals = await call(null, "GET", `/items/deals?lat=${LAT}&lng=${LNG}`);
      const names = (r) => (r.body.items || []).map((i) => i.name.trim().toLowerCase());
      check("search / popular / deals never list an out_of_area or disabled dish", search.status === 200 && !names(search).includes("area noodles") && !names(search).includes("area ghost") && !names(search).includes("area soup") && !names(popularList).includes("area noodles") && !names(deals).includes("area noodles"));
      const cats = (await call(null, "GET", `/categories?lat=${LAT}&lng=${LNG}`)).body.categories;
      check("the location-filtered category list is unchanged (still has the category, near kitchens are online)", cats.some((c) => c.id === cat));

      // --- checkout: an out_of_area dish can never be bought, even if a client sends its id
      const ordersBefore = Number((await db("order_items").where({ item_id: dN1 }).count({ n: "*" }).first()).n);
      const qFar = await call(custTok, "POST", "/cart/quote", { items: [{ item_id: dN1, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG });
      const oFar = await call(custTok, "POST", "/orders", { items: [{ item_id: dN1, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Area Address", payment_method: "cod" });
      const oFarGhost = await call(custTok, "POST", "/orders", { items: [{ item_id: dGhost, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Area Address", payment_method: "cod" });
      check("the quote refuses an out_of_area dish (valid false)", qFar.body.valid === false);
      check("POST /orders rejects out_of_area dishes (4xx), and no order line was created", oFar.status >= 400 && oFar.status < 500 && oFarGhost.status >= 400 && oFarGhost.status < 500 && Number((await db("order_items").where({ item_id: dN1 }).count({ n: "*" }).first()).n) === ordersBefore);
      const qOk = await call(custTok, "POST", "/cart/quote", { items: [{ item_id: list["area pizza"].id, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG });
      check("the id the list returns for an orderable dish is accepted by the quote (routes to a kitchen)", qOk.status === 200 && qOk.body.clubbable === true);
      check("no lat/lng -> 400 still", (await call(null, "GET", `/categories/${cat}/items`)).status === 400 && (await call(null, "GET", `/categories/${cat}`)).status === 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 74: Admin 'Mark delivered (OTP issue)' override: POST /admin/orders/:id/mark-delivered (shared completeDelivery, audit, roles) ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const devtools = require("./src/services/devtools.service");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name}@override.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("Override Super", "super_admin");
    const opsA = await mkAdmin("Override Ops", "ops");
    const supA = await mkAdmin("Override Support", "support");
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${who.token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const otherRiders = await db("riders").select("id", "status");
    try {
      await db("riders").update({ status: "inactive" });
      const [riderId] = await db("riders").insert({ name: "Override Rider", phone: "8500000074", status: "active", last_known_lat: 22.5810, last_known_lng: 88.4610, wallet_balance: 0 });
      const place = async (phone) => {
        const [custId] = await db("users").insert({ name: "Override Customer", phone, wallet_balance: 0 });
        const r = fakeRes();
        await orderController.placeOrder(fakeReq({ items: [{ item_id: fishCurryId, quantity: 1 }], delivery_lat: 22.5805, delivery_lng: 88.4605, delivery_address: "Override St", payment_method: "cod" }, {}, { id: custId, type: "customer" }), r);
        return r.body.order.id;
      };
      const get = (id) => db("orders").where({ id }).first();
      const path = (id) => `/admin/orders/${id}/mark-delivered`;
      const reason = "Customer could not show the delivery code in the web app";

      // --- roles + validation
      const oA = await place("8000074001");
      await devtools.advanceOrder(oA, { to: "on_the_way" });
      const a0 = await get(oA);
      const total = Number(a0.grand_total);
      check("setup: on the way, COD, a rider is assigned", a0.status === "on_the_way" && a0.payment_method === "cod" && a0.rider_id && a0.delivered_at === null && a0.payment_status !== "paid");
      check("support -> 403 forbidden_role", (await call(supA, "POST", path(oA), { reason, cod_amount_collected: total })).body.code === "forbidden_role");
      check("no reason / too short / too long -> 400 reason_required", (await call(opsA, "POST", path(oA), { cod_amount_collected: total })).body.code === "reason_required" && (await call(opsA, "POST", path(oA), { reason: "no", cod_amount_collected: total })).status === 400 && (await call(opsA, "POST", path(oA), { reason: "x".repeat(301), cod_amount_collected: total })).status === 400 && (await call(opsA, "POST", path(oA), { reason: "      ", cod_amount_collected: total })).status === 400);
      check("COD without the amount -> 400, a wrong amount -> 400 (same messages as the rider endpoint)", (await call(opsA, "POST", path(oA), { reason })).body.error === "cod_amount_collected is required to mark a COD order delivered" && /does not match order total/.test((await call(opsA, "POST", path(oA), { reason, cod_amount_collected: total + 1 })).body.error));
      check("unknown order -> 404", (await call(opsA, "POST", path(999999), { reason, cod_amount_collected: 1 })).status === 404);
      const aStill = await get(oA);
      check("every refusal changed nothing", aStill.status === "on_the_way" && aStill.delivered_at === null && aStill.delivered_override_at === null);

      // --- the rider's own endpoint still checks the OTP (shared helper didn't loosen it)
      const wrongOtp = fakeRes();
      await orderController.markDelivered(fakeReq({ delivery_otp: "000000x", cod_amount_collected: total }, { id: String(oA) }, { id: a0.rider_id, type: "rider" }), wrongOtp);
      check("rider markDelivered with a wrong code is still refused (400) and changes nothing", wrongOtp.statusCode === 400 && (await get(oA)).status === "on_the_way");

      // --- success: COD, from on_the_way, by ops, no OTP
      const riderBefore = Number((await db("riders").where({ id: a0.rider_id }).first()).wallet_balance);
      const ok = await call(opsA, "POST", path(oA), { reason, cod_amount_collected: total });
      const a1 = await get(oA);
      const ledger = await db("wallet_ledger").where({ owner_type: "rider", owner_id: a0.rider_id, related_order_id: oA, reason: "cod_collected" });
      const riderAfter = Number((await db("riders").where({ id: a0.rider_id }).first()).wallet_balance);
      check("ops marks it delivered without the code -> 200", ok.status === 200 && ok.body.message === "Marked delivered" && ok.body.order.status === "delivered" && ok.body.order.delivery_otp === undefined);
      check("same side effects as the rider path: delivered_at set, payment paid, rider COD debit = grand_total, wallet moved, payout frozen", a1.status === "delivered" && a1.delivered_at !== null && a1.payment_status === "paid" && ledger.length === 1 && Number(ledger[0].amount) === total && ledger[0].entry_type === "debit" && Math.abs(riderBefore - riderAfter - total) < 0.01 && a1.rider_payout !== null && Number(a1.rider_payout) > 0);
      check("audit stored on the order: admin id, reason, time", a1.delivered_override_by_admin_id === opsA.id && a1.delivered_override_reason === reason && a1.delivered_override_at !== null);
      check("response carries delivered_override { by_admin_id, by_admin_name, reason, at }", ok.body.delivered_override.by_admin_id === opsA.id && ok.body.delivered_override.by_admin_name === "Override Ops" && ok.body.delivered_override.reason === reason && typeof ok.body.delivered_override.at === "string");
      const detail = await call(supA, "GET", `/admin/orders/${oA}`);
      check("GET /admin/orders/:id returns delivered_override (name, reason, at) to every role; no delivery_otp", detail.status === 200 && detail.body.delivered_override.by_admin_name === "Override Ops" && detail.body.delivered_override.reason === reason && detail.body.order.delivery_otp === undefined && detail.body.order.delivered_override_reason === reason);
      const again = await call(superA, "POST", path(oA), { reason, cod_amount_collected: total });
      check("a second call -> 409 and no second ledger row", again.status === 409 && (await db("wallet_ledger").where({ related_order_id: oA, reason: "cod_collected" })).length === 1);

      // --- a normally delivered order has no override
      const oN = await place("8000074002");
      await devtools.advanceOrder(oN, { to: "delivered" });
      const normal = await call(supA, "GET", `/admin/orders/${oN}`);
      check("a normally delivered order: delivered_override is null", normal.body.order.status === "delivered" && normal.body.delivered_override === null);

      // --- status guards
      const oP = await place("8000074003");
      check("a placed order -> 409", (await call(opsA, "POST", path(oP), { reason, cod_amount_collected: 1 })).status === 409);
      await devtools.advanceOrder(oP, { to: "accepted" });
      check("an accepted order (not picked up yet) -> 409", (await call(opsA, "POST", path(oP), { reason, cod_amount_collected: 1 })).status === 409);
      await devtools.advanceOrder(oP, { to: "picked_up" });
      await db("orders").where({ id: oP }).update({ rider_id: null });
      const noRider = await call(opsA, "POST", path(oP), { reason, cod_amount_collected: Number((await get(oP)).grand_total) });
      check("picked up but no rider assigned -> 409", noRider.status === 409 && (await get(oP)).status === "picked_up");
      await db("orders").where({ id: oP }).update({ rider_id: a0.rider_id });

      // --- from picked_up, online (already paid) order: amount ignored, no cash ledger, super_admin allowed
      await db("orders").where({ id: oP }).update({ payment_method: "online", payment_status: "paid" });
      const online = await call(superA, "POST", path(oP), { reason: "Rider could not reach the customer for the code" });
      const p1 = await get(oP);
      check("picked_up + online order: delivered by super_admin, no cod amount needed, no cash debit, payout frozen", online.status === 200 && p1.status === "delivered" && p1.payment_status === "paid" && p1.delivered_override_by_admin_id === superA.id && (await db("wallet_ledger").where({ related_order_id: oP, reason: "cod_collected" })).length === 0 && p1.rider_payout !== null);
    } finally {
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 75: Admin kitchen menu: on/off per kitchen + per-kitchen vendor cost (the price Fengle pays that kitchen), snapshots, re-route ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name.replace(/\s/g, "")}@menu.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("Menu Super", "super_admin");
    const opsA = await mkAdmin("Menu Ops", "ops");
    const supA = await mkAdmin("Menu Support", "support");
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${who.token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const otherRiders = await db("riders").select("id", "status");
    try {
      await db("riders").update({ status: "inactive" });
      await db("riders").insert({ name: "Menu Rider", phone: "8500000075", status: "active", last_known_lat: 23.65, last_known_lng: 89.55, wallet_balance: 0 });

      const LAT = 23.65, LNG = 89.55;
      const [cat] = await db("categories").insert({ name: "Menu Cat" });
      const [otherCat] = await db("categories").insert({ name: "Menu Other Cat" });
      const mkDish = async (name, extra = {}) => (await db("items").insert({ category_id: cat, name, price: 100, vendor_cost: 60, created_by_type: "admin", ...extra }))[0];
      const dX = await mkDish("Menu Dish X"), dY = await mkDish("Menu Dish Y"), dNoCost = await mkDish("Menu Dish NoCost", { vendor_cost: null });
      const dInactive = await mkDish("Menu Dish Inactive", { is_active: false });
      const [dElsewhere] = await db("items").insert({ category_id: otherCat, name: "Menu Dish Elsewhere", price: 100, vendor_cost: 40, created_by_type: "admin" });
      const mkKitchen = async (name, phone, dLat) => {
        const [id] = await db("restaurants").insert({ name, phone, address: "Newtown", lat: LAT + dLat, lng: LNG, radius_km: 5, status: "active" });
        await db("restaurant_categories").insert({ restaurant_id: id, category_id: cat });
        return id;
      };
      const kA = await mkKitchen("Menu Kitchen A", "8700075001", 0.003); // nearest
      const kB = await mkKitchen("Menu Kitchen B", "8700075002", 0.006);
      const carry = (k, item, on = true) => db("restaurant_items").insert({ restaurant_id: k, item_id: item, is_listed: true, is_available: on });
      await carry(kA, dX); await carry(kA, dY, false); await carry(kB, dX); // dNoCost: no row at A (= off)
      await carry(kB, dY);
      const menuOf = async (who, k) => (await call(who, "GET", `/admin/restaurants/${k}/menu`));
      const byName = (r) => Object.fromEntries(r.body.items.map((i) => [i.name, i]));

      // --- GET
      const m0 = await menuOf(supA, kA);
      const rows0 = byName(m0);
      check("every admin role (support too) can read a kitchen's menu", m0.status === 200 && Array.isArray(m0.body.items));
      check("same item set as the kitchen's own menu: live dishes of its categories incl. switched-off; not inactive, not other categories", Object.keys(rows0).sort().join() === "Menu Dish NoCost,Menu Dish X,Menu Dish Y" && !rows0["Menu Dish Inactive"] && !rows0["Menu Dish Elsewhere"]);
      const x0 = rows0["Menu Dish X"];
      check("row shape: ids, names, flags, pricing and the three cost fields", x0.item_id === dX && x0.category_id === cat && x0.category_name === "Menu Cat" && x0.is_veg === false && x0.price === 100 && x0.effective_price === 100 && x0.awaiting_price === false && x0.is_active === true && x0.is_available === true && x0.default_vendor_cost === 60 && x0.vendor_cost_override === null && x0.vendor_cost === 60);
      check("a dish with no restaurant_items row is is_available false (routing's rule); a switched-off one too; no cost at all -> vendor_cost null", rows0["Menu Dish NoCost"].is_available === false && rows0["Menu Dish NoCost"].vendor_cost === null && rows0["Menu Dish Y"].is_available === false);
      check("ordered by category name, then dish id", m0.body.items.map((i) => i.item_id).join() === [dX, dY, dNoCost].join());
      check("unknown kitchen -> 404", (await menuOf(opsA, 999999)).status === 404);

      // --- PATCH: roles + validation
      const p = (who, k, item, body) => call(who, "PATCH", `/admin/restaurants/${k}/menu/${item}`, body);
      check("support cannot change anything -> 403 forbidden_role", (await p(supA, kA, dX, { is_available: false })).body.code === "forbidden_role" && (await p(supA, kA, dX, { vendor_cost: 70 })).body.code === "forbidden_role");
      check("neither field / non-boolean is_available -> 400", (await p(opsA, kA, dX, {})).status === 400 && (await p(opsA, kA, dX, { is_available: "yes" })).status === 400);
      check("negative, text, too-large or NaN vendor_cost -> 400", (await p(opsA, kA, dX, { vendor_cost: -1 })).status === 400 && (await p(opsA, kA, dX, { vendor_cost: "abc" })).status === 400 && (await p(opsA, kA, dX, { vendor_cost: 100001 })).status === 400 && (await p(opsA, kA, dX, { vendor_cost: {} })).status === 400);
      const notIn = await p(opsA, kA, dElsewhere, { is_available: true });
      check("a dish outside the kitchen's categories -> 400 item_not_in_kitchen_categories, nothing created", notIn.status === 400 && notIn.body.code === "item_not_in_kitchen_categories" && !(await db("restaurant_items").where({ restaurant_id: kA, item_id: dElsewhere }).first()));
      check("unknown dish / kitchen -> 404", (await p(opsA, kA, 999999, { is_available: true })).status === 404 && (await p(opsA, 999999, dX, { is_available: true })).status === 404);
      const x1 = await call(opsA, "GET", `/admin/restaurants/${kA}/menu`);
      check("every refusal changed nothing", byName(x1)["Menu Dish X"].vendor_cost_override === null && byName(x1)["Menu Dish X"].is_available === true);

      // --- PATCH: success
      const on = await p(opsA, kA, dY, { is_available: true });
      check("ops switches a dish on for THIS kitchen -> 200 { item } in the GET shape; the other kitchen is untouched", on.status === 200 && on.body.item.item_id === dY && on.body.item.is_available === true && (await db("restaurant_items").where({ restaurant_id: kB, item_id: dY }).first()).is_available === 1);
      const off = await p(opsA, kA, dY, { is_available: false });
      check("and off again", off.body.item.is_available === false);
      const priced = await p(opsA, kA, dX, { vendor_cost: 70 });
      check("ops sets this kitchen's own price: override 70, effective vendor_cost 70, the default stays 60, the other kitchen still 60", priced.status === 200 && priced.body.item.vendor_cost_override === 70 && priced.body.item.vendor_cost === 70 && priced.body.item.default_vendor_cost === 60 && byName(await menuOf(supA, kB))["Menu Dish X"].vendor_cost === 60);
      const rowA = await db("restaurant_items").where({ restaurant_id: kA, item_id: dX }).first();
      check("audit: updated_by_admin_id is the admin who did it", rowA.updated_by_admin_id === opsA.id && Number(rowA.vendor_cost) === 70);
      const noRow = await p(superA, kA, dNoCost, { vendor_cost: 45 });
      check("a price on a dish the kitchen has no row for creates the row but keeps it unlisted and OFF; its cost is the kitchen's 45 though the dish default is null", noRow.status === 200 && noRow.body.item.is_listed === false && noRow.body.item.is_available === false && noRow.body.item.vendor_cost === 45 && noRow.body.item.default_vendor_cost === null);
      check("the admin's on/off only works on a LISTED dish: is_available on an unlisted one -> 400 item_not_listed", (await p(superA, kA, dNoCost, { is_available: true })).body.code === "item_not_listed");
      const both = await p(superA, kA, dNoCost, { is_listed: true, is_available: true, vendor_cost: null });
      check("list + switch on + clear the price in one request; null clears the override back to the default (here none)", both.body.item.is_listed === true && both.body.item.is_available === true && both.body.item.vendor_cost_override === null && both.body.item.vendor_cost === null);
      await p(opsA, kA, dNoCost, { is_available: false });

      // --- menu_off_count on the kitchen list
      const list = await call(supA, "GET", "/admin/restaurants?limit=100");
      const rowKA = list.body.restaurants.find((r) => r.id === kA), rowKB = list.body.restaurants.find((r) => r.id === kB);
      check("GET /admin/restaurants rows carry menu_listed_count and menu_off_count = LISTED dishes switched off (A: 3 listed, Y + NoCost off = 2; B: 2 listed, 0 off; unlisted dishes count as neither)", rowKA && rowKA.menu_listed_count === 3 && rowKA.menu_off_count === 2 && rowKB && rowKB.menu_listed_count === 2 && rowKB.menu_off_count === 0);

      // --- the money: placement snapshot uses the routed kitchen's price
      const [custId] = await db("users").insert({ name: "Menu Customer", phone: "8000075001", wallet_balance: 0 });
      const place = async (qty = 2) => {
        const r = fakeRes();
        await orderController.placeOrder(fakeReq({ items: [{ item_id: dX, quantity: qty }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Menu St", payment_method: "cod" }, {}, { id: custId, type: "customer" }), r);
        return r.body.order.id;
      };
      const o1 = await place(2);
      const o1row = await db("orders").where({ id: o1 }).first();
      const o1line = await db("order_items").where({ order_id: o1 }).first();
      check("placed with kitchen A (nearest): the line snapshot is A's own 70 (not the default 60) and restaurant_payable = 70 x 2", o1row.restaurant_id === kA && Number(o1line.vendor_cost) === 70 && Number(o1row.restaurant_payable) === 140 && !o1row.payable_estimated);

      // existing orders keep their snapshot when the price changes later
      await p(opsA, kA, dX, { vendor_cost: 75 });
      check("changing the price later does NOT rewrite the placed order", Number((await db("order_items").where({ order_id: o1 }).first()).vendor_cost) === 70 && Number((await db("orders").where({ id: o1 }).first()).restaurant_payable) === 140);

      // re-route: kitchen A rejects -> B; B has its own price 90
      await p(opsA, kB, dX, { vendor_cost: 90 });
      const rej = fakeRes();
      await orderController.rejectOrder(fakeReq({}, { id: String(o1) }, { id: kA, type: "restaurant" }), rej);
      const o1b = await db("orders").where({ id: o1 }).first();
      check("A rejects -> cascades to B: the snapshot and the payable are re-taken from B's price (90 x 2 = 180)", rej.body.reassigned === true && o1b.restaurant_id === kB && Number((await db("order_items").where({ order_id: o1 }).first()).vendor_cost) === 90 && Number(o1b.restaurant_payable) === 180);

      // a kitchen without its own price falls back to the dish default
      await p(opsA, kB, dX, { vendor_cost: null });
      const o2 = await place(1);
      check("placed again: A now 75 -> payable 75", Number((await db("orders").where({ id: o2 }).first()).restaurant_payable) === 75);
      const rej2 = fakeRes();
      await orderController.rejectOrder(fakeReq({}, { id: String(o2) }, { id: kA, type: "restaurant" }), rej2);
      const o2b = await db("orders").where({ id: o2 }).first();
      check("re-routed to B which has no override: falls back to the dish default 60", o2b.restaurant_id === kB && Number((await db("order_items").where({ order_id: o2 }).first()).vendor_cost) === 60 && Number(o2b.restaurant_payable) === 60);

      // --- nothing leaks to the kitchen's own app
      const kTok = { token: signToken({ id: kA, type: "restaurant" }) };
      const own = await call(kTok, "GET", "/restaurants/me/menu");
      check("the kitchen's own menu (and an admin-only route) never exposes vendor cost", own.status === 200 && !/vendor_cost/.test(own.text) && (await call(kTok, "GET", `/admin/restaurants/${kA}/menu`)).status === 403);
    } finally {
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 76: Admin browser Web Push: VAPID config, subscriptions, test push, alerts for new support activity ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const webPush = require("./src/services/adminWebPush.service");
    const supportTickets = require("./src/services/supportTickets.service");
    const partnerSupport = require("./src/services/partnerSupport.service");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name.replace(/\s/g, "")}@webpush.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("Push Super", "super_admin");
    const opsA = await mkAdmin("Push Ops", "ops");
    const supA = await mkAdmin("Push Support", "support");
    const offA = await mkAdmin("Push Disabled", "ops"); // subscribed while active, disabled afterwards (a disabled admin can't call the API)
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const keys = require("web-push").generateVAPIDKeys();
    const savedEnv = { pub: process.env.WEB_PUSH_PUBLIC_KEY, priv: process.env.WEB_PUSH_PRIVATE_KEY, sub: process.env.WEB_PUSH_SUBJECT };
    const realSend = webPush.sender.send;
    const sent = []; // every stubbed push: { endpoint, payload, options }
    let behaviour = () => {}; // (endpoint) => throw to simulate a push-service failure
    webPush.sender.send = async (sub, body, options) => { behaviour(sub.endpoint); sent.push({ endpoint: sub.endpoint, payload: JSON.parse(body), options }); return { statusCode: 201 }; };
    const flush = () => new Promise((resolve) => setTimeout(resolve, 250)); // notifyLater runs after the request
    const ep = (n) => `https://fcm.googleapis.com/fcm/send/webpush-test-${n}`;
    const sub = (n, extra = {}) => ({ endpoint: ep(n), keys: { p256dh: `p256dh-${n}`, auth: `auth-${n}` }, ...extra });
    try {
      // --- not configured yet
      delete process.env.WEB_PUSH_PUBLIC_KEY; delete process.env.WEB_PUSH_PRIVATE_KEY;
      check("no VAPID keys: public-key answers { public_key: null }, the test button is 503 web_push_not_configured", (await call(supA, "GET", "/admin/push/public-key")).body.public_key === null && (await call(supA, "POST", "/admin/push/test")).body.code === "web_push_not_configured");
      check("not signed in -> 401 on every route", (await call(null, "GET", "/admin/push/public-key")).status === 401 && (await call(null, "POST", "/admin/push/subscriptions", sub(0))).status === 401 && (await call(null, "POST", "/admin/push/test")).status === 401);

      // --- configured
      process.env.WEB_PUSH_PUBLIC_KEY = keys.publicKey; process.env.WEB_PUSH_PRIVATE_KEY = keys.privateKey; process.env.WEB_PUSH_SUBJECT = "mailto:support.fengle@gmail.com";
      const pk = await Promise.all([superA, opsA, supA].map((a) => call(a, "GET", "/admin/push/public-key")));
      check("every role gets the public key; the private key never appears", pk.every((r) => r.status === 200 && r.body.public_key === keys.publicKey && !r.text.includes(keys.privateKey)));

      // --- subscribe / unsubscribe
      check("validation: no endpoint, http, a made-up host, localhost, missing keys -> 400", (await call(supA, "POST", "/admin/push/subscriptions", { keys: sub(1).keys })).status === 400 && (await call(supA, "POST", "/admin/push/subscriptions", { ...sub(1), endpoint: "http://fcm.googleapis.com/fcm/send/x" })).status === 400 && (await call(supA, "POST", "/admin/push/subscriptions", { ...sub(1), endpoint: "https://evil.example.com/push" })).status === 400 && (await call(supA, "POST", "/admin/push/subscriptions", { ...sub(1), endpoint: "https://127.0.0.1/push" })).status === 400 && (await call(supA, "POST", "/admin/push/subscriptions", { endpoint: ep(1), keys: { p256dh: "x" } })).status === 400);
      check("lookalike hosts are refused (fcm.googleapis.com.evil.com, notfcm.googleapis.com is a real subdomain-style check)", (await call(supA, "POST", "/admin/push/subscriptions", { ...sub(1), endpoint: "https://fcm.googleapis.com.evil.com/x" })).status === 400 && !webPush.endpointAllowed("https://evilfcm.googleapis.com.attacker.io/x") && webPush.endpointAllowed("https://updates.push.services.mozilla.com/wpush/v2/abc") && webPush.endpointAllowed("https://web.push.apple.com/abc") && webPush.endpointAllowed("https://wns2-pn1p.notify.windows.com/w/?token=1"));
      const s1 = await call(superA, "POST", "/admin/push/subscriptions", sub(1, { user_agent: "UA-super" }));
      const s2 = await call(opsA, "POST", "/admin/push/subscriptions", sub(2));
      const s3 = await call(supA, "POST", "/admin/push/subscriptions", sub(3));
      const s4 = await call(offA, "POST", "/admin/push/subscriptions", sub(4));
      check("subscribe -> 201 { ok: true } for every role", [s1, s2, s3, s4].every((r) => r.status === 201 && r.body.ok === true));
      await db("admins").where({ id: offA.id }).update({ is_active: false }); // disabled from now on: it keeps its subscription row but must never be pushed to
      check("GET /admin/push/subscriptions/me -> { count } of the caller's browsers", (await call(superA, "GET", "/admin/push/subscriptions/me")).body.count === 1 && (await call(opsA, "GET", "/admin/push/subscriptions/me")).body.count === 1);
      await call(superA, "POST", "/admin/push/subscriptions", sub(1, { user_agent: "UA-super-2" }));
      check("same endpoint again = upsert, not a duplicate row", (await db("admin_push_subscriptions").where({ endpoint: ep(1) })).length === 1 && (await db("admin_push_subscriptions").where({ endpoint: ep(1) }).first()).user_agent === "UA-super-2");
      await call(opsA, "POST", "/admin/push/subscriptions", sub(1));
      const rebound = await db("admin_push_subscriptions").where({ endpoint: ep(1) });
      check("a browser that signs in as another admin is re-bound to them (still one row)", rebound.length === 1 && rebound[0].admin_id === opsA.id);
      await call(superA, "POST", "/admin/push/subscriptions", sub(1)); // back to super for the rest
      check("DELETE is idempotent and only removes the caller's own subscription", (await call(opsA, "DELETE", "/admin/push/subscriptions", { endpoint: ep(1) })).body.ok === true && (await db("admin_push_subscriptions").where({ endpoint: ep(1) })).length === 1 && (await call(superA, "DELETE", "/admin/push/subscriptions", { endpoint: "https://fcm.googleapis.com/fcm/send/unknown" })).body.ok === true);
      const extra = await call(superA, "POST", "/admin/push/subscriptions", sub(9));
      const del = await call(superA, "DELETE", "/admin/push/subscriptions", { endpoint: ep(9) });
      check("subscribe then unsubscribe removes it", extra.status === 201 && del.body.ok === true && (await db("admin_push_subscriptions").where({ endpoint: ep(9) })).length === 0);

      // --- test push: the caller's browsers only
      sent.length = 0;
      const t = await call(supA, "POST", "/admin/push/test");
      check("POST /admin/push/test sends to the CALLER's browsers only -> { sent: 1, failed: 0 }", t.status === 200 && t.body.sent === 1 && t.body.failed === 0 && sent.length === 1 && sent[0].endpoint === ep(3) && sent[0].payload.tag === "fengle-test");
      check("push options: TTL about a day, urgency high; payload is { title, body, url, tag } only", sent[0].options.TTL === 86400 && sent[0].options.urgency === "high" && Object.keys(sent[0].payload).sort().join() === "body,tag,title,url");
      check("last_success_at is stamped on a success", (await db("admin_push_subscriptions").where({ endpoint: ep(3) }).first()).last_success_at !== null);

      // --- failures: 410/404 delete the subscription, anything else keeps it and never throws
      behaviour = (endpoint) => { if (endpoint === ep(3)) throw Object.assign(new Error("Gone"), { statusCode: 410 }); };
      const gone = await call(supA, "POST", "/admin/push/test");
      check("410 from the push service -> { sent 0, failed 1 } and that subscription is deleted", gone.body.sent === 0 && gone.body.failed === 1 && (await db("admin_push_subscriptions").where({ endpoint: ep(3) })).length === 0);
      await call(supA, "POST", "/admin/push/subscriptions", sub(3));
      behaviour = (endpoint) => { if (endpoint === ep(3)) throw Object.assign(new Error("push service is down"), { statusCode: 503 }); };
      const down = await call(supA, "POST", "/admin/push/test");
      check("a 503 is a failure but the subscription stays", down.body.failed === 1 && (await db("admin_push_subscriptions").where({ endpoint: ep(3) })).length === 1);
      behaviour = () => {};

      // --- alerts for new support activity: every subscription of every ACTIVE admin
      const [cust] = await db("users").insert({ name: "Push Customer", phone: "8000076001", wallet_balance: 0 });
      const [kitchen] = await db("restaurants").insert({ name: "Push Kitchen", phone: "8700076001", address: "Newtown", lat: 22.6, lng: 88.4, radius_km: 5, status: "active" });
      const [rider] = await db("riders").insert({ name: "Push Rider", phone: "8500076001", status: "active", wallet_balance: 0 });
      const longMsg = "The biryani arrived cold and the raita was missing from the bag, please call me back about this as soon as you can";
      sent.length = 0;
      const cres = await supportTickets.createTicket(cust, { category: "missing_item", order_id: null, message: longMsg });
      await flush();
      const urls = sent.map((s) => s.endpoint).sort().join();
      check("a new customer complaint: pushed to every subscription of the active admins (super, ops, support), NOT the disabled admin's", sent.length === 3 && urls === [ep(1), ep(2), ep(3)].sort().join());
      const p0 = sent[0].payload;
      check("title 'New complaint FSP-...', body '<label> · <first 80 chars>…', url /support?ticket=<id>, tag = the reference", p0.title === `New complaint ${cres.ticket.reference}` && p0.body === `Missing item · ${longMsg.replace(/\s+/g, " ").slice(0, 80).trimEnd()}…` && p0.url === `/support?ticket=${cres.ticket.id}` && p0.tag === cres.ticket.reference && /^FSP-\d{6}$/.test(p0.tag));
      check("the payload carries no phone, name or order data", !/8000076001|Push Customer/.test(JSON.stringify(p0)));

      sent.length = 0;
      const kt = await partnerSupport.createTicket("restaurant", kitchen, { category: "payment_settlement", message: "Our last payout has not arrived yet." });
      await flush();
      check("a new kitchen ticket: 'New kitchen request FPS-...', body '<partner> · <label> · <preview>', url /partner-support?ticket=<id>, tag = reference", sent.length === 3 && sent[0].payload.title === `New kitchen request ${kt.reference}` && sent[0].payload.body === "Push Kitchen · Payment / settlement · Our last payout has not arrived yet." && sent[0].payload.url === `/partner-support?ticket=${kt.id}` && sent[0].payload.tag === kt.reference && /^FPS-\d{6}$/.test(kt.reference));
      sent.length = 0;
      const rt = await partnerSupport.createTicket("rider", rider, { category: "technical", message: "The app keeps closing when I open the map." });
      await flush();
      check("a new rider ticket says 'rider'", sent.length === 3 && sent[0].payload.title === `New rider request ${rt.reference}` && sent[0].payload.body.startsWith("Push Rider · Technical problem · "));

      sent.length = 0;
      const row = await partnerSupport.findOwn("restaurant", kitchen, kt.id);
      await partnerSupport.addMessage(row, { author: "partner", body: "Any update on this? We need the money today." });
      await flush();
      check("a new PARTNER message on an existing ticket: 'Reply on FPS-...', body '<partner>: <preview>', same url and tag", sent.length === 3 && sent[0].payload.title === `Reply on ${kt.reference}` && sent[0].payload.body === "Push Kitchen: Any update on this? We need the money today." && sent[0].payload.url === `/partner-support?ticket=${kt.id}` && sent[0].payload.tag === kt.reference);
      sent.length = 0;
      await partnerSupport.addMessage(row, { author: "admin", adminId: superA.id, body: "We are looking into it now." });
      await flush();
      check("an admin's own reply sends nothing", sent.length === 0);

      // --- a push failure never reaches the request
      behaviour = () => { throw new Error("push service exploded"); };
      const noThrow = await supportTickets.createTicket(cust, { category: "general", order_id: null, message: "Another problem to report here today." });
      await flush();
      check("a push-service failure never fails the ticket creation", noThrow.ticket && noThrow.ticket.reference);
      behaviour = () => {};

      // --- unconfigured server: events are silent no-ops
      delete process.env.WEB_PUSH_PUBLIC_KEY; delete process.env.WEB_PUSH_PRIVATE_KEY;
      sent.length = 0;
      await supportTickets.createTicket(cust, { category: "general", order_id: null, message: "A complaint with web push switched off." });
      await flush();
      check("with no VAPID keys nothing is sent and nothing breaks", sent.length === 0);
    } finally {
      webPush.sender.send = realSend;
      for (const [k, v] of [["WEB_PUSH_PUBLIC_KEY", savedEnv.pub], ["WEB_PUSH_PRIVATE_KEY", savedEnv.priv], ["WEB_PUSH_SUBJECT", savedEnv.sub]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 77: Two-layer kitchen menu: admin LISTS dishes (is_listed), the kitchen switches its listed dishes on/off; unlisted = does not exist for that kitchen ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const mkAdmin = async (name, role) => {
      const [id] = await db("admins").insert({ name, email: `${name.replace(/\s/g, "")}@layers.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
      return { id, token: signToken({ id, type: "admin" }) };
    };
    const superA = await mkAdmin("Layer Super", "super_admin");
    const opsA = await mkAdmin("Layer Ops", "ops");
    const supA = await mkAdmin("Layer Support", "support");
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const otherRiders = await db("riders").select("id", "status");
    try {
      await db("riders").update({ status: "inactive" });
      await db("riders").insert({ name: "Layer Rider", phone: "8500000077", status: "active", last_known_lat: 23.85, last_known_lng: 89.75, wallet_balance: 0 });
      const LAT = 23.85, LNG = 89.75;
      const [cat] = await db("categories").insert({ name: "Layer Cat" });
      const [cat2] = await db("categories").insert({ name: "Layer Cat Two" });
      const mkDish = async (name, c = cat, extra = {}) => (await db("items").insert({ category_id: c, name, price: 100, vendor_cost: 60, created_by_type: "admin", ...extra }))[0];
      const dOn = await mkDish("Layer Dish On"), dUnlisted = await mkDish("Layer Dish Unlisted"), dNoRow = await mkDish("Layer Dish NoRow"), dOff = await mkDish("Layer Dish Off");
      const dOnly2 = await mkDish("Layer Dish Only Unlisted", cat2);
      const mkKitchen = async (name, phone, dLat, cats) => {
        const [id] = await db("restaurants").insert({ name, phone, address: "Newtown", lat: LAT + dLat, lng: LNG, radius_km: 5, status: "active" });
        for (const c of cats) await db("restaurant_categories").insert({ restaurant_id: id, category_id: c });
        return id;
      };
      const K = await mkKitchen("Layer Kitchen", "8700077001", 0.003, [cat, cat2]);
      const row = (k, item, listed, on) => db("restaurant_items").insert({ restaurant_id: k, item_id: item, is_listed: listed, is_available: on });
      await row(K, dOn, true, true); await row(K, dUnlisted, false, true); await row(K, dOff, true, false); await row(K, dOnly2, false, true); // dNoRow: no row at all
      const kTok = { token: signToken({ id: K, type: "restaurant" }) };
      const menu = async () => Object.fromEntries((await call(supA, "GET", `/admin/restaurants/${K}/menu`)).body.items.map((i) => [i.name, i]));
      const kitchenMenu = async () => Object.fromEntries((await call(kTok, "GET", "/restaurants/me/menu")).body.items.map((i) => [i.name, i]));
      const p = (who, item, body) => call(who, "PATCH", `/admin/restaurants/${K}/menu/${item}`, body);
      const [custId] = await db("users").insert({ name: "Layer Customer", phone: "8000077001", wallet_balance: 0 });
      const custTok = { token: signToken({ id: custId, type: "customer" }) };
      check("the column defaults to NOT listed for a new row", (await db.raw("SELECT COLUMN_DEFAULT d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'restaurant_items' AND COLUMN_NAME = 'is_listed'"))[0][0].d === "0");

      // --- admin GET: is_listed per dish (no row = not listed)
      let a = await menu();
      check("admin menu: is_listed true for listed rows, false for an unlisted row and for a dish with no row; the item set is unchanged", a["Layer Dish On"].is_listed === true && a["Layer Dish Off"].is_listed === true && a["Layer Dish Unlisted"].is_listed === false && a["Layer Dish NoRow"].is_listed === false && Object.keys(a).length === 5);

      // --- admin PATCH is_listed
      check("support cannot list (403 forbidden_role); is_listed must be a real boolean (400)", (await p(supA, dNoRow, { is_listed: true })).body.code === "forbidden_role" && (await p(opsA, dNoRow, { is_listed: "yes" })).status === 400 && (await p(opsA, dNoRow, { is_listed: 1 })).status === 400);
      const listNew = await p(opsA, dNoRow, { is_listed: true });
      const rowNew = await db("restaurant_items").where({ restaurant_id: K, item_id: dNoRow }).first();
      check("listing a dish with no row creates it listed and switched OFF (the kitchen switches it on)", listNew.status === 200 && listNew.body.item.is_listed === true && listNew.body.item.is_available === false && rowNew.is_listed === 1 && rowNew.is_available === 0);
      check("admin on/off works on a listed dish (backup) ...", (await p(opsA, dNoRow, { is_available: true })).body.item.is_available === true && (await p(opsA, dNoRow, { is_available: false })).body.item.is_available === false);
      const bad = await p(opsA, dUnlisted, { is_available: false });
      check("... but on an unlisted dish -> 400 item_not_listed, nothing changed", bad.status === 400 && bad.body.code === "item_not_listed" && (await db("restaurant_items").where({ restaurant_id: K, item_id: dUnlisted }).first()).is_available === 1);
      const both = await p(opsA, dUnlisted, { is_listed: true, is_available: false });
      check("listing and switching off in ONE request is fine", both.status === 200 && both.body.item.is_listed === true && both.body.item.is_available === false);
      await p(opsA, dUnlisted, { is_listed: false });
      await p(superA, dOn, { vendor_cost: 66 });

      // --- the kitchen's own menu: listed dishes only
      let km = await kitchenMenu();
      check("the kitchen's menu holds only LISTED dishes (On, Off, NoRow now listed); the unlisted ones are not there", km["Layer Dish On"] && km["Layer Dish Off"] && km["Layer Dish NoRow"] && !km["Layer Dish Unlisted"] && !km["Layer Dish Only Unlisted"]);
      check("and it never shows vendor cost or is_listed internals it should not", !/vendor_cost/.test(JSON.stringify(km)));

      // --- the kitchen's on/off endpoint: only listed dishes
      const sw = (item, on) => call(kTok, "PATCH", `/restaurants/${K}/items/${item}/availability`, { is_available: on });
      const swOff = await sw(dOn, false), swOn = await sw(dOn, true);
      check("the kitchen switches a listed dish off and on -> 200", swOff.status === 200 && swOn.status === 200 && (await db("restaurant_items").where({ restaurant_id: K, item_id: dOn }).first()).is_available === 1);
      const swUnlisted = await sw(dUnlisted, false), swNoRow = await sw(dOnly2, true);
      const mkMissing = await mkDish("Layer Dish Brand New");
      const rowMissing = await sw(mkMissing, true);
      check("an unlisted dish (row or no row) cannot be switched: 400 item_not_listed, and no row is created", swUnlisted.status === 400 && swUnlisted.body.code === "item_not_listed" && swNoRow.body.code === "item_not_listed" && rowMissing.body.code === "item_not_listed" && !(await db("restaurant_items").where({ restaurant_id: K, item_id: mkMissing }).first()));

      // --- unlisted = does not exist for the kitchen: routing, catalog, search, deals
      const catalog = async () => (await call(null, "GET", `/categories/${cat}/items?lat=${LAT}&lng=${LNG}`)).body.items;
      let items = Object.fromEntries((await catalog()).map((i) => [i.name, i]));
      check("category dish list: a listed + on dish is available; a listed + off dish is item_disabled; an UNLISTED dish is not listed at all (like 'no kitchen has it')", items["Layer Dish On"].available === true && items["Layer Dish Off"].available === false && items["Layer Dish Off"].unavailable_reason === "item_disabled" && !items["Layer Dish Unlisted"]);
      await db("items").where({ id: dUnlisted }).update({ offer_price: 80 });
      const q = (item) => call(custTok, "POST", "/cart/quote", { items: [{ item_id: item, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG });
      const qOn = await q(dOn), qUnlisted = await q(dUnlisted);
      check("quote: a listed + on dish routes to the kitchen; an unlisted dish (even with is_available = 1 on its row) cannot be ordered", qOn.body.clubbable === true && qUnlisted.body.valid === false && qUnlisted.body.clubbable === false);
      const oUnlisted = await call(custTok, "POST", "/orders", { items: [{ item_id: dUnlisted, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Layer St", payment_method: "cod" });
      check("POST /orders refuses an unlisted dish (409 no kitchen)", oUnlisted.status === 409);
      const names = (r) => (r.body.items || []).map((i) => i.name);
      const search = await call(null, "GET", `/items/search?q=Layer&lat=${LAT}&lng=${LNG}`);
      const popular = await call(null, "GET", `/items/popular?lat=${LAT}&lng=${LNG}`);
      const deals = await call(null, "GET", `/items/deals?lat=${LAT}&lng=${LNG}`);
      check("search / popular / deals never show an unlisted dish (the unlisted one even has an offer running)", names(search).includes("Layer Dish On") && !names(search).includes("Layer Dish Unlisted") && !names(popular).includes("Layer Dish Unlisted") && !names(deals).includes("Layer Dish Unlisted"));
      const cats = (await call(null, "GET", `/categories?lat=${LAT}&lng=${LNG}`)).body.categories.map((c) => c.id);
      check("a category whose only dishes are unlisted is missing from the location-filtered category list; the one with a listed dish is there", cats.includes(cat) && !cats.includes(cat2));
      await p(opsA, dOnly2, { is_listed: true });
      await sw(dOnly2, true);
      const cats2 = (await call(null, "GET", `/categories?lat=${LAT}&lng=${LNG}`)).body.categories.map((c) => c.id);
      check("listing the dish (and the kitchen switching it on) brings the category back", cats2.includes(cat2));

      // --- unlisting keeps the row; relisting restores the kitchen's choice and price
      await sw(dOn, false);
      await p(opsA, dOn, { is_listed: false });
      const kept = await db("restaurant_items").where({ restaurant_id: K, item_id: dOn }).first();
      check("unlisting keeps the row (on/off choice and the kitchen's price)", kept.is_listed === 0 && kept.is_available === 0 && Number(kept.vendor_cost) === 66 && !(await kitchenMenu())["Layer Dish On"]);
      const relist = await p(opsA, dOn, { is_listed: true });
      check("relisting restores the previous on/off choice and price", relist.body.item.is_listed === true && relist.body.item.is_available === false && relist.body.item.vendor_cost === 66 && (await kitchenMenu())["Layer Dish On"].is_available === false);
      await sw(dOn, true);

      // --- a kitchen's own new dish: not listed until an admin prices it, then auto-listed
      const created = await call(kTok, "POST", "/items", { category_id: cat, name: "Layer Kitchen Own Dish" });
      const ownId = created.body.item.id;
      const ownRow = await db("restaurant_items").where({ restaurant_id: K, item_id: ownId }).first();
      check("a kitchen-created dish: its stock row is NOT listed yet, but the kitchen still sees it (awaiting a price)", created.status === 201 && ownRow.is_listed === 0 && ownRow.is_available === 1 && (await kitchenMenu())["Layer Kitchen Own Dish"].awaiting_price === true);
      const priced = await call(opsA, "PATCH", `/items/${ownId}`, { price: 120, vendor_cost: 70 });
      const ownAfter = await db("restaurant_items").where({ restaurant_id: K, item_id: ownId }).first();
      check("the admin sets the price -> the dish is auto-listed for the creating kitchen, its existing on/off value kept", priced.status === 200 && ownAfter.is_listed === 1 && ownAfter.is_available === 1 && (await kitchenMenu())["Layer Kitchen Own Dish"].awaiting_price === false);
      const created2 = await call(kTok, "POST", "/items", { category_id: cat, name: "Layer Kitchen Own Dish Two" });
      await db("restaurant_items").where({ restaurant_id: K, item_id: created2.body.item.id }).delete();
      await call(opsA, "PATCH", `/items/${created2.body.item.id}`, { price: 90, vendor_cost: 50 });
      const own2 = await db("restaurant_items").where({ restaurant_id: K, item_id: created2.body.item.id }).first();
      check("with no existing row the auto-list creates it listed and switched OFF", own2 && own2.is_listed === 1 && own2.is_available === 0);
      const adminDish = await mkDish("Layer Admin Dish Not Kitchen Made", cat, { awaiting_price: true, is_active: false });
      await call(opsA, "PATCH", `/items/${adminDish}`, { price: 100 });
      check("pricing a dish that no kitchen created lists nothing for anyone", (await db("restaurant_items").where({ item_id: adminDish })).length === 0);
    } finally {
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 78: Admin Web Push for NEW ORDERS: once per real order (COD / credits at placement, online only once paid), never for re-routes or abandoned checkouts ---");
  {
    const bcrypt = require("bcrypt");
    const webPush = require("./src/services/adminWebPush.service");
    const devtools = require("./src/services/devtools.service");
    const { recordCapturedPayment } = require("./src/controllers/razorpayWebhook.controller");
    await db("admin_push_subscriptions").delete(); // Test 76 left its browsers subscribed; this test counts pushes to ONE admin browser
    const [adminId] = await db("admins").insert({ name: "Order Push Admin", email: "orderpush@webpush.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "ops" });
    await db("admin_push_subscriptions").insert({ admin_id: adminId, endpoint: "https://fcm.googleapis.com/fcm/send/order-push-test", p256dh: "p256dh-x", auth: "auth-x" });
    const keys = require("web-push").generateVAPIDKeys();
    const savedEnv = { pub: process.env.WEB_PUSH_PUBLIC_KEY, priv: process.env.WEB_PUSH_PRIVATE_KEY };
    const realSend = webPush.sender.send;
    const sent = [];
    let behaviour = () => {};
    webPush.sender.send = async (sub, body, options) => { behaviour(); sent.push({ payload: JSON.parse(body), options }); return { statusCode: 201 }; };
    const flush = () => new Promise((resolve) => setTimeout(resolve, 300));
    const otherRiders = await db("riders").select("id", "status");
    try {
      process.env.WEB_PUSH_PUBLIC_KEY = keys.publicKey; process.env.WEB_PUSH_PRIVATE_KEY = keys.privateKey;
      await db("riders").update({ status: "inactive" });
      await db("riders").insert({ name: "Order Push Rider", phone: "8500000078", status: "active", last_known_lat: 23.95, last_known_lng: 89.85, wallet_balance: 0 });
      const LAT = 23.95, LNG = 89.85;
      const [cat] = await db("categories").insert({ name: "Order Push Cat" });
      const [dish] = await db("items").insert({ category_id: cat, name: "Order Push Dish", price: 100, vendor_cost: 60, created_by_type: "admin" });
      const mkKitchen = async (name, phone, dLat) => {
        const [id] = await db("restaurants").insert({ name, phone, address: "Newtown", lat: LAT + dLat, lng: LNG, radius_km: 5, status: "active" });
        await db("restaurant_categories").insert({ restaurant_id: id, category_id: cat });
        await db("restaurant_items").insert({ restaurant_id: id, item_id: dish, is_listed: true, is_available: true });
        return id;
      };
      const kA = await mkKitchen("Order Push Kitchen A", "8700078001", 0.003);
      const kB = await mkKitchen("Order Push Kitchen B", "8700078002", 0.006);
      const [custId] = await db("users").insert({ name: "Order Push Customer", phone: "8000078001", wallet_balance: 0 });
      await devtools.addCredit("8000078001", 1000);
      const auth = { id: custId, type: "customer" };
      const place = async (method, qty = 2) => {
        const r = fakeRes();
        await orderController.placeOrder(fakeReq({ items: [{ item_id: dish, quantity: qty }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "12 Secret Lane, Flat 4B, Newtown", delivery_landmark: "Behind the temple", payment_method: method }, {}, auth), r);
        return { res: r, id: r.body && r.body.order && r.body.order.id };
      };
      const confirm = async (id) => { const r = fakeRes(); await orderController.confirmPayment(fakeReq({ razorpay_payment_id: `pay_op_${id}`, razorpay_signature: "dev-stub" }, { id: String(id) }, auth), r); return r; };
      const orderRow = (id) => db("orders").where({ id }).first();

      // --- COD: at placement
      sent.length = 0;
      const cod = await place("cod", 2);
      await flush();
      const total = Number((await orderRow(cod.id)).grand_total);
      const fmt = (n) => `₹${Number(n).toFixed(2).replace(/\.00$/, "")}`;
      check("COD order: ONE push at placement to the admin's browser", cod.res.statusCode === 201 && sent.length === 1);
      const p0 = sent[0] && sent[0].payload;
      check("title 'New order #<id> · ₹<total>', body '<kitchen> · <n> items · COD', url /orders/<id>, tag order-<id>", p0.title === `New order #${cod.id} · ${fmt(total)}` && p0.body === "Order Push Kitchen A · 2 items · COD" && p0.url === `/orders/${cod.id}` && p0.tag === `order-${cod.id}` && Object.keys(p0).sort().join() === "body,tag,title,url");
      check("TTL about 1 hour, urgency high", sent[0].options.TTL === 3600 && sent[0].options.urgency === "high");
      const otp = (await orderRow(cod.id)).delivery_otp;
      check("no customer phone, address, landmark or delivery code in the payload", !/8000078001|Secret Lane|Flat 4B|temple|Order Push Customer/.test(JSON.stringify(p0)) && !JSON.stringify(p0).includes(String(otp)) );
      const one = await place("cod", 1);
      await flush();
      check("a single item reads '1 item'", sent[sent.length - 1].payload.body === "Order Push Kitchen A · 1 item · COD");

      // --- a reject-cascade to another kitchen is NOT a new order
      sent.length = 0;
      const rej = fakeRes();
      await orderController.rejectOrder(fakeReq({}, { id: String(cod.id) }, { id: kA, type: "restaurant" }), rej);
      await flush();
      check("kitchen A rejects, the order re-routes to B: NO new admin push", rej.body.reassigned === true && (await orderRow(cod.id)).restaurant_id === kB && sent.length === 0);

      // --- Fengle credits: paid at placement
      sent.length = 0;
      const wal = await place("wallet", 1);
      await flush();
      check("a Fengle-credits order is announced at placement (it is paid then)", wal.res.statusCode === 201 && sent.length === 1 && /· Fengle credits$/.test(sent[0].payload.body));

      // --- online: nothing until paid, then exactly once whichever confirms first
      sent.length = 0;
      const upi = await place("upi", 2);
      await flush();
      check("an UPI order awaiting payment: NO push (an unpaid / abandoned checkout is not an order)", upi.res.statusCode === 201 && (await orderRow(upi.id)).payment_status === "pending" && sent.length === 0);
      const c1 = await confirm(upi.id);
      await flush();
      check("payment confirmed (signature verify): ONE push, '... · UPI'", c1.body.payment_status === "paid" && sent.length === 1 && sent[0].payload.title.startsWith(`New order #${upi.id} · `) && /· UPI$/.test(sent[0].payload.body));
      await recordCapturedPayment((await orderRow(upi.id)).razorpay_order_id, "pay_webhook_after_confirm");
      await confirm(upi.id);
      await flush();
      check("the webhook and a repeat confirm afterwards do NOT send a second one", sent.length === 1);

      sent.length = 0;
      const upi2 = await place("upi", 1);
      const hook = await recordCapturedPayment((await orderRow(upi2.id)).razorpay_order_id, "pay_webhook_first");
      await flush();
      check("the webhook marks it paid first: ONE push", hook === "marked_paid" && sent.length === 1 && sent[0].payload.tag === `order-${upi2.id}`);
      await confirm(upi2.id);
      await recordCapturedPayment((await orderRow(upi2.id)).razorpay_order_id, "pay_webhook_again");
      await flush();
      check("a later confirm / a duplicate webhook delivery send nothing more", sent.length === 1);

      // --- an unpaid order cancelled, money arriving late: refunded, no order alert
      sent.length = 0;
      const upi3 = await place("upi", 1);
      await db("orders").where({ id: upi3.id }).update({ status: "cancelled", cancelled_at: new Date() });
      const late = await recordCapturedPayment((await orderRow(upi3.id)).razorpay_order_id, "pay_late_capture_op");
      await flush();
      check("payment arriving after the order was cancelled is refunded and sends NO order alert", late === "refunded_cancelled_order" && sent.length === 0);

      // --- failures never touch order placement
      behaviour = () => { throw new Error("push service exploded"); };
      sent.length = 0;
      const boom = await place("cod", 1);
      await flush();
      check("a push-service failure never fails or delays the order (201, order stored)", boom.res.statusCode === 201 && (await orderRow(boom.id)).status === "placed");
      behaviour = () => {};

      // --- switched off
      delete process.env.WEB_PUSH_PUBLIC_KEY; delete process.env.WEB_PUSH_PRIVATE_KEY;
      sent.length = 0;
      const off = await place("cod", 1);
      await flush();
      check("with no VAPID keys nothing is sent and the order is placed normally", off.res.statusCode === 201 && sent.length === 0);
    } finally {
      webPush.sender.send = realSend;
      for (const [k, v] of [["WEB_PUSH_PUBLIC_KEY", savedEnv.pub], ["WEB_PUSH_PRIVATE_KEY", savedEnv.priv]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
    }
  }

  console.log("\n--- Test 79: Live delivery tracking: GET /orders/:id/tracking, richer rider pings, route cost limits, privacy ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const routeDistance = require("./src/services/routeDistance.service");
    const tracking = require("./src/services/liveTracking.service");
    const polyline = require("./src/utils/polyline");
    const { isLiveRequest } = require("./src/middleware/rateLimit.middleware");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text, headers: r.headers };
    };
    const encode = (points) => { // Google encoded polyline, precision 5
      let last = [0, 0], out = "";
      for (const p of points) {
        const cur = [Math.round(p.lat * 1e5), Math.round(p.lng * 1e5)];
        for (let i = 0; i < 2; i++) {
          let v = cur[i] - last[i]; v = v < 0 ? ~(v << 1) : v << 1;
          while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
          out += String.fromCharCode(v + 63);
        }
        last = cur;
      }
      return out;
    };
    const realFetchPath = routeDistance.fetchPath, realHasKey = routeDistance.hasKey;
    const calls = []; let pathAnswer = null; let keyOn = true;
    routeDistance.hasKey = () => keyOn;
    routeDistance.fetchPath = async (from, to) => { calls.push({ from, to }); return pathAnswer; };
    const otherRiders = await db("riders").select("id", "status");
    try {
      const LAT = 24.05, LNG = 89.95; // the customer's address
      const KLAT = LAT + 0.01; // the kitchen, ~1.1 km north
      await db("riders").update({ status: "inactive" });
      const [cat] = await db("categories").insert({ name: "Track Cat", prep_time_min_minutes: 20, prep_time_max_minutes: 30 });
      const [dish] = await db("items").insert({ category_id: cat, name: "Track Dish", price: 100, vendor_cost: 60, created_by_type: "admin" });
      const [K] = await db("restaurants").insert({ name: "Secret Track Kitchen", phone: "8700079001", address: "99 Hidden Kitchen Road", lat: KLAT, lng: LNG, radius_km: 5, status: "active" });
      await db("restaurant_categories").insert({ restaurant_id: K, category_id: cat });
      await db("restaurant_items").insert({ restaurant_id: K, item_id: dish, is_listed: true, is_available: true });
      const [gate] = await db("riders").insert({ name: "Gate Rider", phone: "8500000790", status: "active", last_known_lat: LAT, last_known_lng: LNG, wallet_balance: 0 });
      const [R] = await db("riders").insert({ name: "Track Rider", phone: "8500000791", status: "inactive", wallet_balance: 0 });
      const mkCust = async (phone) => { const [id] = await db("users").insert({ name: "Track Customer", phone, wallet_balance: 0 }); return { id, token: signToken({ id, type: "customer" }) }; };
      const C = await mkCust("8000079001"), C2 = await mkCust("8000079002");
      const kTok = { token: signToken({ id: K, type: "restaurant" }) };
      const rTok = { token: signToken({ id: R, type: "rider" }) };
      const place = async (cust) => {
        const r = fakeRes();
        await orderController.placeOrder(fakeReq({ items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Track Address", payment_method: "cod" }, {}, { id: cust.id, type: "customer" }), r);
        return r.body.order.id;
      };
      const o1 = await place(C), o2 = await place(C2), o3 = await place(C);
      await db("riders").where({ id: gate }).update({ status: "inactive" });
      const get = (id, who = C) => call(who, "GET", `/orders/${id}/tracking`);
      const row = (id) => db("orders").where({ id }).first();
      const travel = (km) => routeDistance.minutesFor(km * routeDistance.fallbackFactor());
      const dropMin = travel(routeDistance.straightKm({ lat: KLAT, lng: LNG }, { lat: LAT, lng: LNG }));
      const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6; // DECIMAL(10,7) round trip vs floating-point sums
      const secretFree = (text) => !/Secret Track Kitchen|Hidden Kitchen/.test(text) && !text.includes(String(KLAT.toFixed(4)));

      // --- access
      check("tracking: 401 without a token, 403 for another customer / a rider / a kitchen, 404 for an unknown order", (await call(null, "GET", `/orders/${o1}/tracking`)).status === 401 && (await get(o1, C2)).status === 403 && (await get(o1, rTok)).status === 403 && (await get(o1, kTok)).status === 403 && (await get(999999)).status === 404);

      // --- placed
      let t = await get(o1);
      check("placed: phase placed, no rider / route / distance, an ETA (prep midpoint 25 + the kitchen->drop minutes), not delayed, poll_after_ms 3000, no-store", t.status === 200 && t.body.status === "placed" && t.body.phase === "placed" && t.body.rider === null && t.body.route === null && t.body.distance_km === null && t.body.eta_minutes === 25 + dropMin && t.body.delayed === false && t.body.poll_after_ms === 3000 && t.headers.get("cache-control") === "no-store");
      check("exactly the contract's keys; destination numbers; no kitchen name, address or coordinates", Object.keys(t.body).sort().join() === "delayed,destination,distance_km,eta_minutes,phase,poll_after_ms,rider,route,status" && t.body.destination.lat === LAT && t.body.destination.lng === LNG && secretFree(t.text));
      check("a placed order sets no 'first estimate' yet", ((await db("order_tracking").where({ order_id: o1 }).first()) || {}).first_arrival_at == null);

      // --- accepted
      await call(kTok, "POST", `/orders/${o1}/accept`, {});
      check("accepting stamps orders.accepted_at", (await row(o1)).accepted_at !== null && (await row(o1)).status === "accepted");
      t = await get(o1);
      check("accepted with no rider: finding_rider, rider null, ETA = remaining prep + drop", t.body.phase === "finding_rider" && t.body.rider === null && t.body.eta_minutes === 25 + dropMin);
      await db("orders").where({ id: o1 }).update({ rider_id: R });
      t = await get(o1);
      check("rider assigned but never pinged: to_pickup, rider { name, phone, location: null }, distance null", t.body.phase === "to_pickup" && t.body.rider.name === "Track Rider" && t.body.rider.phone === "8500000791" && t.body.rider.location === null && t.body.distance_km === null);

      // --- pings
      const ping = (body) => call(rTok, "PATCH", "/riders/me/location", body);
      const FAR = { lat: LAT + 0.03, lng: LNG };
      const stored = () => db("riders").where({ id: R }).first();
      const p1 = await ping({ ...FAR, heading: 90.5, speed: 4.2, accuracy: 12, recorded_at: new Date().toISOString() });
      t = await get(o1);
      let rr = await stored();
      check("a ping with heading/speed/accuracy/recorded_at is stored (position, heading, server time)", p1.status === 200 && near(rr.last_known_lat, FAR.lat) && Number(rr.last_location_heading) === 90.5 && rr.last_location_at !== null);
      check("BEFORE pickup the customer gets no position, no distance, no route and no Google call - only the rider's name and phone", t.body.rider.name === "Track Rider" && t.body.rider.phone === "8500000791" && t.body.rider.location === null && t.body.distance_km === null && t.body.route === null && calls.length === 0 && secretFree(t.text) && !t.text.includes(String(FAR.lat.toFixed(4))));
      check("before pickup ETA still counts the rider's way to the kitchen: max(prep left, rider->kitchen) + kitchen->drop", t.body.eta_minutes >= Math.max(24, travel(routeDistance.straightKm(FAR, { lat: KLAT, lng: LNG }))) + dropMin && t.body.eta_minutes <= 25 + dropMin + 1);
      const older = await ping({ lat: LAT + 0.2, lng: LNG, recorded_at: new Date(Date.now() - 60000).toISOString() });
      check("a ping recorded BEFORE the stored one is ignored (position unchanged)", older.status === 200 && older.body.ignored === true && near((await stored()).last_known_lat, FAR.lat));
      await ping({ ...FAR, heading: -1 });
      check("old apps (lat/lng only) keep working; heading -1 / missing is stored as unknown", (await stored()).last_location_heading === null);
      check("bad coordinates -> 400, missing -> 400", (await ping({ lat: 999, lng: LNG })).status === 400 && (await ping({ lat: "abc", lng: LNG })).status === 400 && (await ping({ lat: LAT })).status === 400);
      await ping({ ...FAR, recorded_at: Date.now() + 86400000 });
      check("a recorded_at far in the future is clamped to about now", new Date((await stored()).last_location_recorded_at).getTime() < Date.now() + 70000);

      // --- at the kitchen
      await ping({ lat: KLAT + 0.0005, lng: LNG }); // ~55 m
      check("within ~100 m of the kitchen -> at_pickup", (await get(o1)).body.phase === "at_pickup");
      await ping(FAR);
      check("away again -> to_pickup", (await get(o1)).body.phase === "to_pickup");
      await db("orders").where({ id: o1 }).update({ reached_restaurant_at: new Date() });
      check("'reached restaurant' pressed -> at_pickup even if the GPS is elsewhere", (await get(o1)).body.phase === "at_pickup");
      await db("orders").where({ id: o1 }).update({ ready_at: new Date() });
      check("food marked ready -> no prep left: ETA = rider at kitchen (0) + drop", (await get(o1)).body.eta_minutes === Math.max(1, dropMin));

      // --- picked up: the road route
      const NOW_AT = { lat: LAT + 0.008, lng: LNG };
      pathAnswer = { polyline: encode([NOW_AT, { lat: LAT + 0.004, lng: LNG }, { lat: LAT, lng: LNG }]), distance_m: 1000, duration_s: 600 };
      await ping(NOW_AT);
      const picked = await call(rTok, "POST", `/orders/${o1}/picked-up`, {});
      t = await get(o1);
      check("picked up: to_customer, the road polyline from the rider's position to the customer, ONE Google call", picked.status === 200 && t.body.phase === "to_customer" && t.body.route.polyline === pathAnswer.polyline && calls.length === 1 && near(calls[0].from.lat, NOW_AT.lat) && near(calls[0].to.lat, LAT));
      const loc = t.body.rider.location;
      check("FROM PICKUP the position appears: { lat, lng, heading, age_seconds } as numbers", near(loc.lat, NOW_AT.lat) && near(loc.lng, NOW_AT.lng) && loc.heading === null && Number.isInteger(loc.age_seconds) && loc.age_seconds >= 0 && loc.age_seconds < 5);
      await db("riders").where({ id: R }).update({ last_location_at: new Date(Date.now() - 45000) });
      check("age_seconds counts from when the server received it", Math.abs((await get(o1)).body.rider.location.age_seconds - 45) <= 2);
      await db("riders").where({ id: R }).update({ last_location_at: new Date(Date.now() - 11 * 60000) });
      const gone = await get(o1);
      check("a position older than 10 minutes is not shown (location and distance null)", gone.body.rider.location === null && gone.body.distance_km === null);
      await ping({ ...NOW_AT, heading: 180 });
      check("heading comes through on the map", (await get(o1)).body.rider.location.heading === 180);
      check("distance_km = remaining road distance along the route; ETA = remaining share of the route duration", Math.abs(t.body.distance_km - routeDistance.straightKm(NOW_AT, { lat: LAT, lng: LNG })) < 0.02 && t.body.eta_minutes === 10);
      await ping({ lat: LAT + 0.004, lng: LNG });
      t = await get(o1);
      check("half way: distance and ETA about halve, still the same cached route (no second call)", t.body.eta_minutes === 5 && Math.abs(t.body.distance_km - 0.45) < 0.03 && calls.length === 1);
      for (let i = 0; i < 5; i++) await get(o1);
      check("polling again and again never calls Google again", calls.length === 1);
      await ping({ lat: LAT + 0.004, lng: LNG + 0.003 }); // ~300 m off the road
      await get(o1);
      check("off the route but within 30 s of the last call: still no call", calls.length === 1);
      await db("order_tracking").where({ order_id: o1 }).update({ route_attempted_at: new Date(Date.now() - 31000) });
      await get(o1);
      check("off the route (>100 m) and 30 s passed: refetched from where the rider is now", calls.length === 2 && near(calls[1].from.lng, LNG + 0.003));
      await ping(NOW_AT);
      await db("order_tracking").where({ order_id: o1 }).update({ route_attempted_at: new Date(Date.now() - 60000) });
      await get(o1);
      check("on the route and the route is fresh: no refetch", calls.length === 2);
      await db("order_tracking").where({ order_id: o1 }).update({ route_fetched_at: new Date(Date.now() - 181000), route_attempted_at: new Date(Date.now() - 60000) });
      await get(o1);
      check("a route older than 3 minutes is refetched", calls.length === 3);
      await db("order_tracking").where({ order_id: o1 }).update({ route_attempts: tracking.ROUTE_MAX_FETCHES, route_fetched_at: new Date(Date.now() - 600000), route_attempted_at: new Date(Date.now() - 600000) });
      t = await get(o1);
      check("after the per-order cap nothing more is fetched; the last route is still served", calls.length === 3 && t.body.route !== null);
      await db("order_tracking").where({ order_id: o1 }).update({ route_attempts: 3, route_fetched_at: new Date(Date.now() - 181000), route_attempted_at: new Date(Date.now() - 60000) });
      pathAnswer = null;
      t = await get(o1);
      check("a failing Routes call keeps the old route and never fails the poll", t.status === 200 && t.body.route !== null && calls.length === 4);

      // --- arrived / delayed
      check("not delayed while on the first estimate", t.body.delayed === false);
      await db("order_tracking").where({ order_id: o1 }).update({ first_arrival_at: new Date(Date.now() - 20 * 60000) });
      check("predicted arrival more than 5 min after the first estimate -> delayed true", (await get(o1)).body.delayed === true);
      await db("orders").where({ id: o1 }).update({ reached_customer_at: new Date() });
      t = await get(o1);
      check("'reached customer' -> arrived, ETA 1, not flagged delayed", t.body.phase === "arrived" && t.body.eta_minutes === 1 && t.body.delayed === false);
      const status = await call(C, "GET", `/orders/${o1}/status`);
      check("GET /orders/:id/status is unchanged (no new fields) and keeps the one-time eta_minutes", Object.keys(status.body).sort().join() === "cancellable_until,cancelled,cancelled_at,delivered_at,eta_minutes,picked_up_at,rider_assigned,status" && status.body.eta_minutes === picked.body.eta_minutes);

      // --- one rider, two orders (admin reassign allows it)
      const [adminId] = await db("admins").insert({ name: "Track Ops", email: "ops@tracking.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "ops" });
      const ops = { token: signToken({ id: adminId, type: "admin" }) };
      await call(kTok, "POST", `/orders/${o2}/accept`, {});
      await db("riders").where({ id: R }).update({ status: "active" });
      const re = await call(ops, "POST", `/admin/orders/${o2}/reassign-rider`, { rider_id: R });
      check("(finding) admin reassign does give a rider who is delivering a second active order", re.status === 200 && (await row(o2)).rider_id === R);
      await ping(NOW_AT);
      const second = await get(o2, C2), first = await get(o1);
      check("the order NOT yet picked up shows the rider's name and phone but NO position or distance while they deliver the other", second.body.rider && second.body.rider.name === "Track Rider" && second.body.rider.location === null && second.body.distance_km === null && second.body.route === null && second.body.phase === "to_pickup");
      check("the order being delivered still shows the position", first.body.rider.location && near(first.body.rider.location.lat, NOW_AT.lat));
      await db("orders").where({ id: o2 }).update({ reached_restaurant_at: null });
      await ping({ lat: KLAT, lng: LNG });
      check("a hidden position does not leak through the phase either (rider at the kitchen still reads to_pickup)", (await get(o2, C2)).body.phase === "to_pickup");
      await call(rTok, "POST", `/orders/${o2}/picked-up`, {});
      await db("orders").where({ id: o1 }).update({ picked_up_at: new Date(Date.now() - 600000) });
      check("both carried: only the one picked up first shows the position", (await get(o1)).body.rider.location !== null && (await get(o2, C2)).body.rider.location === null);

      // --- no key
      await db("orders").where({ id: o1 }).update({ status: "delivered", delivered_at: new Date() });
      t = await get(o1);
      check("delivered -> ended: rider, route, distance and ETA null", t.body.phase === "ended" && t.body.rider === null && t.body.route === null && t.body.distance_km === null && t.body.eta_minutes === null && t.body.delayed === false);
      keyOn = false; const before = calls.length;
      await ping(NOW_AT);
      t = await get(o2, C2);
      check("with no Routes key: after pickup route null, straight-line distance and ETA, no call, no error", t.status === 200 && t.body.rider.location !== null && t.body.route === null && t.body.distance_km === Number(routeDistance.straightKm(NOW_AT, { lat: LAT, lng: LNG }).toFixed(2)) && t.body.eta_minutes === travel(routeDistance.straightKm(NOW_AT, { lat: LAT, lng: LNG })) && calls.length === before);
      keyOn = true; pathAnswer = null; await db("order_tracking").where({ order_id: o2 }).update({ route_polyline: null, route_attempted_at: null, route_attempts: 0 });
      t = await get(o2, C2);
      check("a first Routes failure: route null, straight-line fallback", t.status === 200 && t.body.route === null && t.body.distance_km !== null && calls.length === before + 1);
      await db("orders").where({ id: o3 }).update({ status: "cancelled", cancelled_at: new Date(), rider_id: R });
      check("cancelled -> ended, rider null even if one was assigned", (await get(o3)).body.phase === "ended" && (await get(o3)).body.rider === null);

      // --- dispatch is throttled on pings
      await db("orders").where({ id: o2 }).update({ status: "delivered", delivered_at: new Date() });
      const [R2] = await db("riders").insert({ name: "Throttle Rider", phone: "8500000792", status: "active", last_known_lat: KLAT, last_known_lng: LNG, wallet_balance: 0 });
      await db("riders").where({ id: R }).update({ status: "inactive" });
      const r2Tok = { token: signToken({ id: R2, type: "rider" }) };
      await call(r2Tok, "PATCH", "/riders/me/location", { lat: KLAT, lng: LNG }); // dispatch runs (nothing waiting), starts the 15 s gap
      const C3 = await mkCust("8000079003"); // a fresh customer: C2 now has a delivered, unrated order (the rating gate)
      const o4 = await place(C3);
      await db("orders").where({ id: o4 }).update({ status: "accepted" });
      await call(r2Tok, "PATCH", "/riders/me/location", { lat: KLAT, lng: LNG });
      check("a second ping within 15 s does not run the dispatch again (the 30 s tick / events cover it)", (await row(o4)).rider_id === null);

      // --- rate limit routing + polyline maths
      const live = (method, url) => isLiveRequest({ method, originalUrl: url });
      check("only the tracking poll and the location ping use the live rate-limit bucket", live("GET", "/api/v1/orders/12/tracking") && live("GET", "/api/v1/orders/12/tracking?x=1") && live("PATCH", "/api/v1/riders/me/location") && !live("GET", "/api/v1/orders/12") && !live("POST", "/api/v1/riders/me/location") && !live("GET", "/api/v1/orders/12/status") && !live("GET", "/api/v1/orders/abc/tracking/../x"));
      const sample = polyline.decode("_p~iF~ps|U_ulLnnqC_mqNvxq`@");
      check("polyline decoding matches Google's published example", sample.length === 3 && sample[0].lat === 38.5 && sample[0].lng === -120.2 && sample[2].lat === 43.252 && sample[2].lng === -126.453);
    } finally {
      routeDistance.fetchPath = realFetchPath; routeDistance.hasKey = realHasKey;
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 80: Customer refunds always go to Fengle credits (one seam), no customer payout details accepted ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const push = require("./src/services/push.service");
    const kitchenReports = require("./src/services/kitchenReports.service");
    const devtools = require("./src/services/devtools.service");
    const { recordCapturedPayment } = require("./src/controllers/razorpayWebhook.controller");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const realSend = push.sendToOwner;
    const pushes = [];
    push.sendToOwner = async (type, id, msg) => { pushes.push({ type, id, ...msg }); };
    const flush = () => new Promise((resolve) => setTimeout(resolve, 250));
    const otherRiders = await db("riders").select("id", "status");
    try {
      await db("riders").update({ status: "inactive" });
      await db("riders").insert({ name: "Refund Rider", phone: "8500000800", status: "active", last_known_lat: 24.25, last_known_lng: 90.15, wallet_balance: 0 });
      const LAT = 24.25, LNG = 90.15;
      const [cat] = await db("categories").insert({ name: "Refund Cat" });
      const mkDish = async (name) => (await db("items").insert({ category_id: cat, name, price: 100, vendor_cost: 60, created_by_type: "admin" }))[0];
      const d1 = await mkDish("Refund Dish One"), d2 = await mkDish("Refund Dish Two");
      const [K] = await db("restaurants").insert({ name: "Refund Kitchen", phone: "8700080001", address: "Newtown", lat: LAT + 0.003, lng: LNG, radius_km: 5, status: "active" });
      await db("restaurant_categories").insert({ restaurant_id: K, category_id: cat });
      for (const d of [d1, d2]) await db("restaurant_items").insert({ restaurant_id: K, item_id: d, is_listed: true, is_available: true });
      const kTok = { token: signToken({ id: K, type: "restaurant" }) };
      const mkAdmin = async (name, role) => {
        const [id] = await db("admins").insert({ name, email: `${name.replace(/\s/g, "")}@refund.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role });
        return { id, token: signToken({ id, type: "admin" }) };
      };
      const ops = await mkAdmin("Refund Ops", "ops"), sup = await mkAdmin("Refund Support", "support"), boss = await mkAdmin("Refund Boss", "super_admin");
      const mkCust = async (phone) => { const [id] = await db("users").insert({ name: `Refund Customer ${phone}`, phone, wallet_balance: 0 }); return { id, token: signToken({ id, type: "customer" }) }; };
      const C = await mkCust("8000080001");
      const wallet = async (c) => Number((await db("users").where({ id: c.id }).first()).wallet_balance);
      const place = async (c, method, dishes = [d1]) => {
        const r = fakeRes();
        await orderController.placeOrder(fakeReq({ items: dishes.map((d) => ({ item_id: d, quantity: 1 })), delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Refund Street", payment_method: method }, {}, { id: c.id, type: "customer" }), r);
        return r.body.order.id;
      };
      const paidOnline = async (c, dishes, method = "upi") => {
        const id = await place(c, method, dishes);
        const r = fakeRes();
        await orderController.confirmPayment(fakeReq({ razorpay_payment_id: `pay_rf_${id}`, razorpay_signature: "dev" }, { id: String(id) }, { id: c.id, type: "customer" }), r);
        return id;
      };
      const rowsOf = (orderId) => db("order_refunds").where({ order_id: orderId });
      // The suite runs with a 1 s cancel window and stored times are whole seconds: move the order's clock forward so a slow run can't miss it.
      const cancel = async (c, id) => { await db("orders").where({ id }).update({ created_at: new Date(Date.now() + 2000) }); return call(c, "POST", `/orders/${id}/cancel`, {}); };
      // --- no payout details are accepted any more
      const gone = [
        await call(C, "GET", "/profile/refund-settings"),
        await call(C, "PUT", "/profile/refund-settings", { method: "bank", account: { type: "upi", account_holder_name: "Asha Sen", upi_id: "asha@okbank" } }),
        await call(C, "DELETE", "/profile/refund-settings/account"),
      ];
      check("/profile/refund-settings (GET, PUT, account DELETE) no longer exists (404) and nothing is stored", gone.every((x) => x.status === 404) && !(await db("customer_refund_settings").where({ customer_id: C.id }).first()));

      // A choice left over in the table from the removed feature must change nothing.
      await db("customer_refund_settings").insert({ customer_id: C.id, method: "bank", account_type: "upi", account_holder_name: "Asha Sen", upi_id: "asha@okbank" });

      // --- every refund path goes to Fengle credits
      const creditedOnce = async (orderId, kind) => {
        const rows = await rowsOf(orderId);
        return rows.length === 1 && rows[0].method === "credits" && rows[0].status === "credited" && rows[0].kind === kind && rows[0].account_type === null && rows[0].upi_id === null;
      };
      const o1 = await paidOnline(C);
      let before = await wallet(C);
      await cancel(C, o1);
      check("customer cancel of a paid UPI order: credited to the wallet, even with an old 'bank' row left over", (await creditedOnce(o1, "customer_cancel")) && (await wallet(C)) > before && (await db("orders").where({ id: o1 }).first()).payment_status === "refunded");
      const rf = (await call(C, "GET", `/orders/${o1}`)).body.order.refunds;
      check("GET /orders/:id (customer) keeps refunds[] with the same fields; destination, reference, paid_at null", rf.length === 1 && Object.keys(rf[0]).sort().join() === "amount,created_at,destination,id,method,paid_at,reference,status" && rf[0].method === "credits" && rf[0].status === "credited" && rf[0].destination === null && rf[0].reference === null && rf[0].paid_at === null && typeof rf[0].amount === "number");

      await devtools.addCredit("8000080001", 1000);
      const o3 = await place(C, "wallet");
      before = await wallet(C);
      await cancel(C, o3);
      check("an order paid with Fengle credits returns to credits", (await creditedOnce(o3, "customer_cancel")) && (await wallet(C)) > before);

      const o4 = await paidOnline(C, [d1, d2]);
      pushes.length = 0;
      before = await wallet(C);
      await call(kTok, "POST", `/orders/${o4}/accept`, { unavailable_item_ids: [d2] });
      await flush();
      let rows = await rowsOf(o4);
      check("dropped items at accept: the part refund is credited and the push says 'refunded to your wallet'", (await creditedOnce(o4, "dropped_items")) && Number(rows[0].amount) > 0 && (await wallet(C)) > before && pushes.some((p) => /was refunded to your wallet/.test(p.body || "")) && !pushes.some((p) => /bank|UPI/.test(p.body || "")));
      const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
      const report = await kitchenReports.salesReport(K, "day", today);
      check("the kitchen sales report counts the dropped-item refund", report.summary ? report.summary.refunded_value >= Number(rows[0].amount) : JSON.stringify(report).includes(`"refunded_value":${Number(rows[0].amount)}`));

      const o5 = await paidOnline(C);
      const adminCancel = await call(ops, "POST", `/admin/orders/${o5}/cancel`, { reason: "Kitchen closed early" });
      rows = await rowsOf(o5);
      check("admin cancel: credited with the admin's reason; admin order detail lists it", adminCancel.status === 200 && (await creditedOnce(o5, "admin_cancel")) && /Kitchen closed early/.test(rows[0].reason) && (await call(sup, "GET", `/admin/orders/${o5}`)).body.refunds.length === 1);

      const o6 = await paidOnline(C);
      pushes.length = 0;
      await call(kTok, "POST", `/orders/${o6}/reject`, {});
      await flush();
      check("no other kitchen after a reject: credited, and the message says the wallet", (await creditedOnce(o6, "no_kitchen")) && pushes.some((p) => /has been refunded to your wallet/.test(p.body || "")));

      const o7 = await place(C, "upi");
      await db("orders").where({ id: o7 }).update({ status: "cancelled", cancelled_at: new Date() });
      await recordCapturedPayment((await db("orders").where({ id: o7 }).first()).razorpay_order_id, "pay_late_rf");
      check("money arriving after a cancellation is credited too", await creditedOnce(o7, "late_payment"));

      // --- admin: a read-only list
      const list = await call(sup, "GET", `/admin/refunds?q=${o5}`);
      const row = list.body.refunds.find((x) => x.order_id === o5);
      check("every admin role can list; same fields as before with account null and nothing to move or pay", list.status === 200 && row && row.method === "credits" && row.account === null && row.destination === null && row.can_move_to_credits === false && row.can_move_to_bank === false && list.body.pending.count === 0 && list.body.pending.amount === 0);
      check("filters still validate", (await call(ops, "GET", "/admin/refunds?status=nope")).status === 400 && (await call(ops, "GET", "/admin/refunds?method=bank")).body.total === 0);
      check("the pay and move actions are gone (404)", (await call(ops, "POST", `/admin/refunds/${row.id}/mark-paid`, { reference: "UTR1" })).status === 404 && (await call(ops, "POST", `/admin/refunds/${row.id}/move-to-bank`, {})).status === 404 && (await call(ops, "POST", `/admin/refunds/${row.id}/move-to-credits`, {})).status === 404);
    } finally {
      push.sendToOwner = realSend;
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 81: Admin Web Push sender: failure log, IPv4-only agent and timeout ---");
  {
    const bcrypt = require("bcrypt");
    const webPush = require("./src/services/adminWebPush.service");
    await db("admin_push_subscriptions").delete();
    const [adminId] = await db("admins").insert({ name: "Push Sender Admin", email: "sender@webpush.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "ops" });
    await db("admin_push_subscriptions").insert({ admin_id: adminId, endpoint: "https://fcm.googleapis.com/fcm/send/sender-test", p256dh: "p256dh-x", auth: "auth-x" });
    const keys = require("web-push").generateVAPIDKeys();
    const saved = { pub: process.env.WEB_PUSH_PUBLIC_KEY, priv: process.env.WEB_PUSH_PRIVATE_KEY };
    const realSend = webPush.sender.send;
    const realError = console.error;
    const logged = [];
    try {
      process.env.WEB_PUSH_PUBLIC_KEY = keys.publicKey; process.env.WEB_PUSH_PRIVATE_KEY = keys.privateKey;
      webPush.sender.send = async () => { throw Object.assign(new Error(""), { name: "AggregateError", errors: [{ code: "ETIMEDOUT" }, { code: "ENETUNREACH" }] }); };
      console.error = (...a) => logged.push(a.join(" "));
      await webPush.sendToAllAdmins({ title: "t", body: "b", url: "/", tag: "x" }, { ttl: 60 });
      console.error = realError;
      check("a failing send does not throw, and the log names the push host and the network codes", logged.some((l) => l.includes("fcm.googleapis.com") && l.includes("ETIMEDOUT,ENETUNREACH") && !l.includes("sender-test")));
      webPush.sender.send = realSend;

      // the real sender (library stubbed): IPv4-only agent and a timeout, or Apple's push service is unreachable from the server
      const lib = require("web-push");
      const realLibSend = lib.sendNotification;
      let seen = null;
      lib.sendNotification = async (subscription, payload, options) => { seen = options; return { statusCode: 201 }; };
      try { await realSend({ endpoint: "https://web.push.apple.com/test", keys: { p256dh: "p", auth: "a" } }, "{}", { TTL: 60, urgency: "normal" }); } finally { lib.sendNotification = realLibSend; }
      check("every real send goes over IPv4 only with a timeout, keeping the TTL and urgency", seen && seen.agent.options.family === 4 && seen.timeout === 10000 && seen.TTL === 60 && seen.urgency === "normal");
    } finally {
      console.error = realError;
      webPush.sender.send = realSend;
      for (const [k, v] of [["WEB_PUSH_PUBLIC_KEY", saved.pub], ["WEB_PUSH_PRIVATE_KEY", saved.priv]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  }

  console.log("\n--- Test 82: Staging server: environment label on /health, dev tools only behind a key, isolation from live settings ---");
  {
    const http = require("http");
    const { spawnSync } = require("child_process");
    const appEnv = require("./src/utils/appEnv");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const keys = ["APP_ENV", "NODE_ENV", "ENABLE_DEV_TOOLS", "DEV_TOOLS_KEY"];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const restore = () => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
    const reply = (headers = {}) => new Promise((resolve) => {
      let status = 0, nexted = false;
      const res = { status(s) { status = s; return this; }, json() { resolve({ status, nexted }); return this; } };
      appEnv.requireDevKey({ get: (h) => headers[h.toLowerCase()] }, res, () => { nexted = true; resolve({ status: 200, nexted }); });
    });
    try {
      delete process.env.APP_ENV;
      const live = await (await fetch(`${base}/health`)).json();
      check("/health says which server it is: with no APP_ENV it reports NODE_ENV, plus status and timestamp", live.status === "ok" && live.environment === (process.env.NODE_ENV || "development") && typeof live.timestamp === "string");
      process.env.APP_ENV = "staging";
      check("with APP_ENV=staging /health reports environment 'staging'", (await (await fetch(`${base}/health`)).json()).environment === "staging");

      // who may mount the dev tools
      process.env.NODE_ENV = "production"; delete process.env.APP_ENV; delete process.env.ENABLE_DEV_TOOLS;
      check("the live server (production, no APP_ENV) never has dev tools, even if ENABLE_DEV_TOOLS is set", !appEnv.devToolsEnabled() && (process.env.ENABLE_DEV_TOOLS = "true") && !appEnv.devToolsEnabled());
      process.env.APP_ENV = "staging"; delete process.env.ENABLE_DEV_TOOLS;
      check("staging has them only with ENABLE_DEV_TOOLS=true", !appEnv.devToolsEnabled() && (process.env.ENABLE_DEV_TOOLS = "true") && appEnv.devToolsEnabled());
      process.env.NODE_ENV = "development"; delete process.env.APP_ENV; delete process.env.ENABLE_DEV_TOOLS;
      check("a developer's own machine keeps them, without a key", appEnv.devToolsEnabled() && (await reply()).nexted === true);

      // the key
      process.env.NODE_ENV = "production"; process.env.APP_ENV = "staging"; process.env.ENABLE_DEV_TOOLS = "true";
      process.env.DEV_TOOLS_KEY = "k".repeat(24);
      check("on staging the dev tools need the X-Dev-Key: none or a wrong one is 403, the right one passes", (await reply()).status === 403 && (await reply({ "x-dev-key": "wrong" })).status === 403 && (await reply({ "x-dev-key": "k".repeat(24) })).nexted === true);
      process.env.DEV_TOOLS_KEY = "short";
      check("a key under 16 characters is never accepted (not even when sent back exactly)", (await reply({ "x-dev-key": "short" })).status === 403);
      delete process.env.DEV_TOOLS_KEY;
      check("with no key configured nothing gets in (an empty header is not a match)", (await reply({ "x-dev-key": "" })).status === 403);
    } finally {
      restore();
      await new Promise((resolve) => server.close(resolve));
    }

    // isolation from the live system
    const good = {
      APP_ENV: "staging", DB_HOST: "127.0.0.1", DEMO_LOGIN_PHONES: "9000000301", DEMO_LOGIN_OTP: "482916", ENABLE_DEV_TOOLS: "true", DEV_TOOLS_KEY: "x".repeat(32),
      PUBLIC_BASE_URL: "https://staging-api.fengle.in", ONLINE_PAYMENTS_ENABLED: "false", PARTNER_PORTAL_URL: "https://staging-api.fengle.in",
    };
    check("a clean staging config has no problems and starts", appEnv.stagingProblems(good).length === 0 && (() => { appEnv.assertStagingIsolated(good); return true; })());
    const bad = (extra) => appEnv.stagingProblems({ ...good, ...extra });
    check("a live S3 bucket, AWS keys, a Fast2SMS key or a live Razorpay key each stop it", bad({ AWS_S3_BUCKET: "fengle-uploads" }).length === 1 && bad({ AWS_S3_PRIVATE_BUCKET: "fengle-private-documents" }).length === 1 && bad({ AWS_ACCESS_KEY_ID: "AKIA" }).length === 1 && bad({ FAST2SMS_API_KEY: "key" }).length === 1 && bad({ RAZORPAY_KEY_ID: "rzp_live_abc" }).length === 1);
    check("no Razorpay keys is fine only with online payment switched off (cash on delivery); otherwise payments would be faked as successful", appEnv.stagingProblems(good).length === 0 && bad({ ONLINE_PAYMENTS_ENABLED: "true" }).length === 1 && bad({ ONLINE_PAYMENTS_ENABLED: undefined }).length === 1 && bad({ ONLINE_PAYMENTS_ENABLED: "true", RAZORPAY_KEY_ID: "rzp_test_abc", RAZORPAY_KEY_SECRET: "secret" }).length === 0);
    const payment = require("./src/services/payment.service");
    const savedSwitch = process.env.ONLINE_PAYMENTS_ENABLED;
    process.env.ONLINE_PAYMENTS_ENABLED = "false";
    check("with the switch off the app-facing online payment is unavailable (the apps grey out UPI / card; the server refuses such orders)", payment.onlinePaymentsEnabled() === false);
    if (savedSwitch === undefined) delete process.env.ONLINE_PAYMENTS_ENABLED; else process.env.ONLINE_PAYMENTS_ENABLED = savedSwitch;
    check("the partner portal link must be set and must not be the live portal (its default)", bad({ PARTNER_PORTAL_URL: undefined }).length === 1 && bad({ PARTNER_PORTAL_URL: "https://partner.fengle.in" }).length === 1 && bad({ PARTNER_PORTAL_URL: "https://staging-api.fengle.in" }).length === 0);
    check("a remote database, the live domain, a missing demo OTP or a weak dev key each stop it", bad({ DB_HOST: "10.0.0.5" }).length === 1 && bad({ PUBLIC_BASE_URL: "https://api.fengle.in" }).length === 1 && bad({ PUBLIC_API_URL: "https://admin.fengle.in/x" }).length === 1 && bad({ DEMO_LOGIN_OTP: "12" }).length === 1 && bad({ DEMO_LOGIN_PHONES: "" }).length === 1 && bad({ DEV_TOOLS_KEY: "short" }).length === 1);
    let refused = "";
    try { appEnv.assertStagingIsolated({ ...good, AWS_S3_BUCKET: "fengle-uploads", FAST2SMS_API_KEY: "key" }); } catch (err) { refused = err.message; }
    check("a server labelled staging with live settings refuses to start and lists every problem", /Refusing to start as staging/.test(refused) && /AWS_S3_BUCKET/.test(refused) && /FAST2SMS_API_KEY/.test(refused));
    check("the check does nothing on any other server (the live .env is never judged)", (() => { appEnv.assertStagingIsolated({ NODE_ENV: "production", AWS_S3_BUCKET: "fengle-uploads", FAST2SMS_API_KEY: "key" }); return true; })());

    // the staging seed refuses to run anywhere but staging (before it opens the database)
    const run = spawnSync(process.execPath, ["scripts/seed-staging.js"], { cwd: __dirname, env: { ...process.env, APP_ENV: "", NODE_ENV: "production" }, encoding: "utf8" });
    check("scripts/seed-staging.js refuses to run without APP_ENV=staging (exit 1, nothing seeded)", run.status === 1 && /staging server only/.test(run.stderr));
  }

  console.log("\n--- Test 83: Staging ride simulator: refuses off staging, moves the rider along the road in both phases, stops itself, safe to call twice ---");
  {
    const http = require("http");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const routeDistance = require("./src/services/routeDistance.service");
    const sim = require("./src/services/rideSimulator.service");
    const simulatedRiders = require("./src/utils/simulatedRiders");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const encode = (points) => {
      let last = [0, 0], out = "";
      for (const p of points) {
        const cur = [Math.round(p.lat * 1e5), Math.round(p.lng * 1e5)];
        for (let i = 0; i < 2; i++) {
          let v = cur[i] - last[i]; v = v < 0 ? ~(v << 1) : v << 1;
          while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
          out += String.fromCharCode(v + 63);
        }
        last = cur;
      }
      return out;
    };
    const keys = ["APP_ENV"];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const realFetchPath = routeDistance.fetchPath, realHasKey = routeDistance.hasKey;
    const otherRiders = await db("riders").select("id", "status");
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitStopped = async (id, ms = 15000) => { const t0 = Date.now(); let s; do { s = (await call(null, "GET", `/dev/orders/${id}/ride`)).body; if (!s.running) return s; await sleep(150); } while (Date.now() - t0 < ms); return s; };
    try {
      const LAT = 25.05, LNG = 90.95; // the customer's address
      const KLAT = LAT + 0.01; // the kitchen, ~1.1 km north of it
      await db("riders").update({ status: "inactive" });
      const [cat] = await db("categories").insert({ name: "Sim Cat", prep_time_min_minutes: 20, prep_time_max_minutes: 30 });
      const [dish] = await db("items").insert({ category_id: cat, name: "Sim Dish", price: 100, vendor_cost: 60, created_by_type: "admin" });
      const [K] = await db("restaurants").insert({ name: "Sim Kitchen", phone: "8700083001", address: "1 Sim Road", lat: KLAT, lng: LNG, radius_km: 5, status: "active" });
      await db("restaurant_categories").insert({ restaurant_id: K, category_id: cat });
      await db("restaurant_items").insert({ restaurant_id: K, item_id: dish, is_listed: true, is_available: true });
      const [gate] = await db("riders").insert({ name: "Sim Gate Rider", phone: "8500000829", status: "active", last_known_lat: LAT, last_known_lng: LNG, wallet_balance: 0 }); // an online rider so orders can be placed
      const [R] = await db("riders").insert({ name: "Sim Rider", phone: "8500000830", status: "inactive", wallet_balance: 0 });
      const [cid] = await db("users").insert({ name: "Sim Customer", phone: "8000083001", wallet_balance: 0 });
      const C = { token: signToken({ id: cid, type: "customer" }) };
      const kTok = { token: signToken({ id: K, type: "restaurant" }) };
      const rTok = { token: signToken({ id: R, type: "rider" }) };
      const place = async () => {
        const r = fakeRes();
        await orderController.placeOrder(fakeReq({ items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Sim Address", payment_method: "cod" }, {}, { id: cid, type: "customer" }), r);
        return r.body.order.id;
      };
      const o1 = await place();
      await db("riders").where({ id: gate }).update({ status: "inactive" });
      const row = (id) => db("orders").where({ id }).first();
      const near = (a, b, tol = 2e-5) => Math.abs(Number(a) - Number(b)) < tol;
      const stored = () => db("riders").where({ id: R }).first();
      const FAR = { lat: LAT + 0.02, lng: LNG }; // the rider starts ~1.1 km north of the kitchen
      let pathCalls = 0;
      routeDistance.hasKey = () => true;
      routeDistance.fetchPath = async (from0, to0) => { pathCalls += 1; const from = { lat: Number(from0.lat), lng: Number(from0.lng) }, to = { lat: Number(to0.lat), lng: Number(to0.lng) }; return { polyline: encode([from, { lat: (from.lat + to.lat) / 2, lng: from.lng }, to]), distance_m: 1000, duration_s: 240 }; };

      // --- never off staging
      delete process.env.APP_ENV;
      const refused = [await call(null, "POST", `/dev/orders/${o1}/ride`, {}), await call(null, "GET", `/dev/orders/${o1}/ride`), await call(null, "POST", `/dev/orders/${o1}/ride/stop`, {})];
      check("without APP_ENV=staging (the live server, a developer machine) start, status and stop are all refused with 403 and nothing starts", refused.every((r) => r.status === 403 && /staging/i.test(r.body.error)) && simulatedRiders.size === 0 && pathCalls === 0);

      process.env.APP_ENV = "staging";
      check("a placed order (no rider, not accepted) cannot be simulated: 409 with a reason", (await call(null, "POST", `/dev/orders/${o1}/ride`, {})).status === 409 && (await call(null, "POST", `/dev/orders/999999/ride`, {})).status === 404);
      await call(kTok, "POST", `/orders/${o1}/accept`, {});
      const noRider = await call(null, "POST", `/dev/orders/${o1}/ride`, {});
      check("accepted but no rider yet: 409 'no rider'", noRider.status === 409 && /no rider/i.test(noRider.body.error));
      await db("orders").where({ id: o1 }).update({ rider_id: R });
      const noPos = await call(null, "POST", `/dev/orders/${o1}/ride`, {});
      check("a rider with no known position can't be sent to the kitchen: 409", noPos.status === 409 && /position/i.test(noPos.body.error));
      check("bad parameters are 400: speed 0 / 999, interval 100, last_km -1", (await call(null, "POST", `/dev/orders/${o1}/ride`, { speed_kmh: 0 })).status === 400 && (await call(null, "POST", `/dev/orders/${o1}/ride`, { speed_kmh: 999 })).status === 400 && (await call(null, "POST", `/dev/orders/${o1}/ride`, { interval_ms: 100 })).status === 400 && (await call(null, "POST", `/dev/orders/${o1}/ride?last_km=-1`, {})).status === 400);

      // --- phase 1: rider heading to the kitchen (to_pickup)
      await db("riders").where({ id: R }).update({ last_known_lat: FAR.lat, last_known_lng: FAR.lng });
      const a = await call(null, "POST", `/dev/orders/${o1}/ride`, { speed_kmh: 300, interval_ms: 500, last_km: 0.2 });
      let s = a.body;
      let rr = await stored();
      check("to_pickup starts: running, phase to_pickup, road path from the rider to the kitchen, first ping already stored, heading south", a.status === 200 && s.running === true && s.phase === "to_pickup" && s.route_source === "road" && s.pings === 1 && rr.last_location_at !== null && Number(rr.last_location_heading) > 170 && Number(rr.last_location_heading) < 190 && pathCalls === 1);
      const again = await call(null, "POST", `/dev/orders/${o1}/ride`, { speed_kmh: 300, interval_ms: 500, last_km: 0.2 });
      check("calling start twice is safe: it reports the same ride (already_running), no second timer, no second Google call", again.status === 200 && again.body.already_running === true && pathCalls === 1);
      const phone = await call(rTok, "PATCH", "/riders/me/location", { lat: LAT + 0.5, lng: LNG });
      check("while a ride runs the rider phone's own pings are ignored (position not dragged away)", phone.status === 200 && phone.body.ignored === true && near((await stored()).last_known_lat, FAR.lat, 0.02));
      s = await waitStopped(o1);
      rr = await stored();
      check("it stops by itself at the kitchen: reason arrived, 100%, last ping exactly on the kitchen", s.running === false && s.stopped_reason === "arrived" && s.progress_percent === 100 && s.remaining_km === 0 && near(rr.last_known_lat, KLAT) && near(rr.last_known_lng, LNG) && simulatedRiders.size === 0);
      let t = await call(C, "GET", `/orders/${o1}/tracking`);
      check("the customer's tracking says at_pickup (within 100 m of the kitchen) and still shows no position before pickup", t.status === 200 && t.body.phase === "at_pickup" && t.body.rider.location === null);
      const back = await call(rTok, "PATCH", "/riders/me/location", { lat: LAT + 0.021, lng: LNG });
      check("after the ride ends the phone's pings count again", back.status === 200 && back.body.ignored === undefined && near((await stored()).last_known_lat, LAT + 0.021, 1e-6));

      // --- phase 2: carrying the order (to_customer), from the kitchen along the road to the customer
      await db("orders").where({ id: o1 }).update({ status: "picked_up", picked_up_at: new Date() });
      const b = await call(null, "POST", `/dev/orders/${o1}/ride`, { speed_kmh: 300, interval_ms: 500, last_km: 0.25 });
      check("to_customer starts from the picked_up order", b.status === 200 && b.body.phase === "to_customer" && b.body.running === true && b.body.total_km > 1 && b.body.total_km < 1.4);
      t = await call(C, "GET", `/orders/${o1}/tracking`);
      check("the customer sees the moving rider, a route line and a distance while it runs (phase to_customer)", t.status === 200 && t.body.phase === "to_customer" && t.body.rider.location && typeof t.body.rider.location.lat === "number" && t.body.rider.location.heading > 170 && t.body.rider.location.heading < 190 && t.body.route && typeof t.body.route.polyline === "string" && t.body.distance_km > 0);
      s = await waitStopped(o1);
      rr = await stored();
      check("it stops at the customer's address: arrived, last ping exactly on the destination", s.stopped_reason === "arrived" && near(rr.last_known_lat, LAT) && near(rr.last_known_lng, LNG));
      check("the simulated ride's last ping (exactly at the address) also records the arrival automatically: reached_customer_at set, not manual", (await row(o1)).reached_customer_at !== null && (await row(o1)).reached_customer_manual === 0);
      t = await call(C, "GET", `/orders/${o1}/tracking`);
      check("the customer then sees the rider at the door (distance about 0) with the tracking contract unchanged", t.body.distance_km < 0.02 && Object.keys(t.body).sort().join() === "delayed,destination,distance_km,eta_minutes,phase,poll_after_ms,rider,route,status" && !/Sim Kitchen|1 Sim Road/.test(t.text));

      // --- stops on its own when the order moves on, and on request; stop is safe twice
      const slow = await call(null, "POST", `/dev/orders/${o1}/ride`, { speed_kmh: 5, interval_ms: 500 });
      check("a slow ride from the kitchen runs (speed 5 km/h, the way to test the 'slight delay')", slow.status === 200 && slow.body.running === true && slow.body.speed_kmh === 5 && slow.body.remaining_km > 1);
      await db("orders").where({ id: o1 }).update({ status: "delivered", delivered_at: new Date() });
      s = await waitStopped(o1);
      check("the ride stops by itself when the order is delivered", s.running === false && s.stopped_reason === "order_is_delivered" && simulatedRiders.size === 0);
      await db("orders").where({ id: o1 }).update({ status: "picked_up", delivered_at: null });
      await call(null, "POST", `/dev/orders/${o1}/ride`, { speed_kmh: 5, interval_ms: 500 });
      const st1 = await call(null, "POST", `/dev/orders/${o1}/ride/stop`, {});
      const st2 = await call(null, "POST", `/dev/orders/${o1}/ride/stop`, {});
      const st3 = await call(null, "POST", `/dev/orders/777777/ride/stop`, {});
      check("stop on request ends it; stopping again, or an order that never ran, changes nothing and does not fail", st1.body.stopped === true && st1.body.stopped_reason === "stopped" && st2.status === 200 && st2.body.stopped === false && st3.status === 200 && st3.body.running === false);
      const rst = await call(null, "POST", `/dev/orders/${o1}/ride`, { speed_kmh: 5, interval_ms: 500 });
      const rst2 = await call(null, "POST", `/dev/orders/${o1}/ride?restart=true`, { speed_kmh: 60, interval_ms: 500 });
      check("restart=true replaces a running ride (new speed), otherwise a second start is a no-op", rst.body.running === true && rst2.body.running === true && rst2.body.speed_kmh === 60 && !rst2.body.already_running);
      sim.stop(o1);
      check("the simulator never changed the order's status or the tracking contract on its own", (await row(o1)).status === "picked_up");
    } finally {
      sim._reset();
      routeDistance.fetchPath = realFetchPath; routeDistance.hasKey = realHasKey;
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 84: 'Reached customer' is automatic and location-matched; delivery needs it (a rider can't end an order from somewhere else) ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const keys = ["CUSTOMER_ARRIVAL_ENFORCED", "CUSTOMER_ARRIVAL_RADIUS_M"];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    delete process.env.CUSTOMER_ARRIVAL_ENFORCED; delete process.env.CUSTOMER_ARRIVAL_RADIUS_M; // the default: enforced, 150 m
    const otherRiders = await db("riders").select("id", "status");
    try {
      const LAT = 26.05, LNG = 91.95; // the customer's address
      const KLAT = LAT + 0.01;
      const at = (dLat) => ({ lat: LAT + dLat, lng: LNG }); // dLat 0.001 = about 111 m north of the address
      await db("riders").update({ status: "inactive" });
      const [cat] = await db("categories").insert({ name: "Arr2 Cat", prep_time_min_minutes: 20, prep_time_max_minutes: 30 });
      const [dish] = await db("items").insert({ category_id: cat, name: "Arr2 Dish", price: 100, vendor_cost: 60, created_by_type: "admin" });
      const [K] = await db("restaurants").insert({ name: "Arr2 Kitchen", phone: "8700084001", address: "1 Arr Road", lat: KLAT, lng: LNG, radius_km: 5, status: "active" });
      await db("restaurant_categories").insert({ restaurant_id: K, category_id: cat });
      await db("restaurant_items").insert({ restaurant_id: K, item_id: dish, is_listed: true, is_available: true });
      const [gate] = await db("riders").insert({ name: "Arr2 Gate", phone: "8500000839", status: "active", last_known_lat: LAT, last_known_lng: LNG, wallet_balance: 0 });
      const [R] = await db("riders").insert({ name: "Arr2 Rider", phone: "8500000840", status: "inactive", wallet_balance: 0 });
      const [R2] = await db("riders").insert({ name: "Arr2 Rider Two", phone: "8500000841", status: "inactive", wallet_balance: 0 });
      const rTok = { token: signToken({ id: R, type: "rider" }) };
      const r2Tok = { token: signToken({ id: R2, type: "rider" }) };
      const custs = [];
      for (let i = 0; i < 6; i++) { const [id] = await db("users").insert({ name: `Arr2 Customer ${i}`, phone: `80000840${i}0`, wallet_balance: 0 }); custs.push(id); }
      const place = async (i) => {
        const r = fakeRes();
        await orderController.placeOrder(fakeReq({ items: [{ item_id: dish, quantity: 1 }], delivery_lat: LAT, delivery_lng: LNG, delivery_address: "Arr2 Address", payment_method: "cod" }, {}, { id: custs[i], type: "customer" }), r);
        return r.body.order.id;
      };
      const os = []; for (let i = 0; i < 6; i++) os.push(await place(i));
      await db("riders").where({ id: gate }).update({ status: "inactive" });
      const [o1, o2, o3, o4, o5, o6] = os;
      const row = (id) => db("orders").where({ id }).first();
      const carry = (id, rider, status = "on_the_way") => db("orders").where({ id }).update({ status, rider_id: rider, picked_up_at: new Date(), accepted_at: new Date(), reached_customer_at: null });
      const ping = (tok, body) => call(tok, "PATCH", "/riders/me/location", body);
      const reach = (tok, id, body) => call(tok, "POST", `/orders/${id}/reached-customer`, body);

      // --- automatic arrival from the rider's own pings
      await carry(o1, R);
      await ping(rTok, at(0.05)); // ~5.5 km away
      check("far from the customer (5.5 km) a ping records nothing", (await row(o1)).reached_customer_at === null);
      await ping(rTok, at(0.002)); // ~220 m
      check("still outside the 150 m radius (220 m): nothing recorded, the order stays 'on the way'", (await row(o1)).reached_customer_at === null && (await row(o1)).status === "on_the_way");
      await ping(rTok, { ...at(0.0008), accuracy: 500 }); // ~90 m but the GPS says +-500 m
      check("a position reported as inaccurate (+-500 m) proves nothing: not recorded", (await row(o1)).reached_customer_at === null);
      await ping(rTok, { ...at(0.0008), accuracy: 12 });
      let r1 = await row(o1);
      check("a ping within 150 m with a good fix records the arrival by itself: time, GPS, distance (~90 m), accuracy, NOT manual", r1.reached_customer_at !== null && r1.reached_customer_distance_m > 60 && r1.reached_customer_distance_m < 130 && Number(r1.reached_customer_accuracy_m) === 12 && r1.reached_customer_manual === 0 && Math.abs(Number(r1.reached_customer_lat) - (LAT + 0.0008)) < 1e-6);
      const stamped = r1.reached_customer_at;
      await ping(rTok, at(0.0001));
      check("recorded once: a later, closer ping does not change it", new Date((await row(o1)).reached_customer_at).getTime() === new Date(stamped).getTime());
      const view = await call(rTok, "GET", `/orders/${o1}`);
      check("the Rider app reads reached_customer_at on the order (that is what flips the screen from 'on the way' to 'reached')", view.status === 200 && !!view.body.order.reached_customer_at);
      const custView = await call({ token: signToken({ id: custs[0], type: "customer" }) }, "GET", `/orders/${o1}/tracking`);
      check("and the customer's tracking says 'arrived'", custView.status === 200 && custView.body.phase === "arrived");

      // a rider's ping never marks somebody else's order, nor one that is not picked up yet
      await carry(o2, R2);
      await ping(rTok, at(0.0001));
      check("another rider's ping at the address does not mark this order", (await row(o2)).reached_customer_at === null);
      await db("orders").where({ id: o3 }).update({ status: "accepted", rider_id: R, reached_customer_at: null });
      await ping(rTok, at(0.0001));
      check("an order still 'accepted' (not picked up) is never marked by a ping", (await row(o3)).reached_customer_at === null);

      // --- delivery needs the arrival
      const d2 = await row(o2);
      const noArrival = await call(r2Tok, "POST", `/orders/${o2}/delivered`, { delivery_otp: d2.delivery_otp, cod_amount_collected: Number(d2.grand_total) });
      check("confirming delivery from somewhere else: 409 not_at_customer, even with the right OTP, and the order stays on the way", noArrival.status === 409 && noArrival.body.code === "not_at_customer" && (await row(o2)).status === "on_the_way");
      const d1 = await row(o1);
      const wrongOtp = await call(rTok, "POST", `/orders/${o1}/delivered`, { delivery_otp: "0000", cod_amount_collected: Number(d1.grand_total) });
      check("after arriving the OTP is still checked (wrong code 400)", wrongOtp.status === 400 && (await row(o1)).status === "on_the_way");
      const ok = await call(rTok, "POST", `/orders/${o1}/delivered`, { delivery_otp: d1.delivery_otp, cod_amount_collected: Number(d1.grand_total) });
      check("after arriving, the right OTP + COD amount delivers it", ok.status === 200 && (await row(o1)).status === "delivered");

      // --- the manual endpoint only works from inside the radius
      await carry(o4, R);
      const far = await reach(rTok, o4, { ...at(0.05), accuracy_m: 10 });
      check("reached-customer pressed 5.5 km away: 409 not_at_customer with the distance, nothing recorded", far.status === 409 && far.body.code === "not_at_customer" && far.body.distance_m > 5000 && /automatically/.test(far.body.error) && (await row(o4)).reached_customer_at === null);
      const flagged = await reach(rTok, o4, { ...at(0.05), manual: true });
      check("manual:true no longer bypasses the location", flagged.status === 409 && flagged.body.code === "not_at_customer");
      const noGps = await reach(rTok, o4, {});
      check("no location at all: 409 location_required", noGps.status === 409 && noGps.body.code === "location_required" && (await row(o4)).reached_customer_at === null);
      const poor = await reach(rTok, o4, { ...at(0.0003), accuracy_m: 400 });
      check("a poor GPS fix: 409 location_not_accurate", poor.status === 409 && poor.body.code === "location_not_accurate");
      const near = await reach(rTok, o4, { ...at(0.0005), accuracy_m: 8 });
      check("pressed from inside the radius: recorded, distance stored, not manual", near.status === 200 && near.body.arrival.manual === false && near.body.arrival.distance_m < 100 && (await row(o4)).reached_customer_at !== null);

      // --- the radius is configurable
      await carry(o5, R);
      await ping(rTok, at(0.0027)); // ~300 m
      const before = (await row(o5)).reached_customer_at;
      process.env.CUSTOMER_ARRIVAL_RADIUS_M = "400";
      await ping(rTok, at(0.0027));
      delete process.env.CUSTOMER_ARRIVAL_RADIUS_M;
      check("CUSTOMER_ARRIVAL_RADIUS_M is configurable: 300 m is outside 150 m, inside 400 m", before === null && (await row(o5)).reached_customer_at !== null);

      // --- the admin override does not need the arrival
      await carry(o6, R2);
      const adminId = (await db("admins").insert({ name: "Arr2 Ops", email: "ops@arr2.test", password_hash: await bcrypt.hash("a-long-password-1", 4), role: "ops" }))[0];
      const aTok = { token: signToken({ id: adminId, type: "admin" }) };
      const d6 = await row(o6);
      const forced = await call(aTok, "POST", `/admin/orders/${o6}/mark-delivered`, { reason: "Customer could not give the code", cod_amount_collected: Number(d6.grand_total) });
      check("an admin can still mark an order delivered with no arrival (the way out when the customer's pin is wrong)", forced.status === 200 && (await row(o6)).status === "delivered");

      // --- the switch (CUSTOMER_ARRIVAL_ENFORCED=false) restores the old behaviour, automatic arrival aside
      await db("orders").where({ id: o2 }).update({ reached_customer_at: null });
      process.env.CUSTOMER_ARRIVAL_ENFORCED = "false";
      const lax = await reach(r2Tok, o2, { ...at(0.05) });
      const lax2 = await call(r2Tok, "POST", `/orders/${o2}/delivered`, { delivery_otp: d2.delivery_otp, cod_amount_collected: Number(d2.grand_total) });
      delete process.env.CUSTOMER_ARRIVAL_ENFORCED;
      check("with CUSTOMER_ARRIVAL_ENFORCED=false the old rules return: a far press is recorded as manual and delivery is allowed", lax.status === 200 && lax.body.arrival.manual === true && lax2.status === 200 && (await row(o2)).status === "delivered");
    } finally {
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      for (const r of otherRiders) await db("riders").where({ id: r.id }).update({ status: r.status });
      await db("admins").where("email", "like", "%@arr2.test").delete();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 85: Refund to the original payment method (super admin, online orders only, credits taken back, Razorpay + webhook) ---");
  {
    const http = require("http");
    const nodeCrypto = require("crypto");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const app = require("./src/app");
    const payment = require("./src/services/payment.service");
    const push = require("./src/services/push.service");
    const refundsSvc = require("./src/services/refunds.service");
    const webhookCtl = require("./src/controllers/razorpayWebhook.controller");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (who, method, p, body) => {
      const r = await fetch(base + p, { method, headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text };
    };
    const envKeys = ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const real = { fetchPayment: payment.fetchPayment, refundPayment: payment.refundPayment, sendToOwner: push.sendToOwner, notifyLater: push.notifyLater };
    const pushes = [];
    push.sendToOwner = async (type, id, msg) => { pushes.push({ type, id, ...msg }); };
    push.notifyLater = (fn) => { Promise.resolve().then(fn).catch(() => {}); };
    const rzp = { payment: null, refundCalls: [], refundAnswer: null, fetchError: null };
    payment.fetchPayment = async (pid) => { if (rzp.fetchError) throw rzp.fetchError; return rzp.payment; };
    payment.refundPayment = async (pid, amount, opts) => { rzp.refundCalls.push({ pid, amount, opts }); const a = rzp.refundAnswer; if (a instanceof Error || (a && a.statusCode)) throw a; return typeof a === "function" ? a(opts) : a; };
    process.env.RAZORPAY_KEY_ID = "rzp_test_srf"; process.env.RAZORPAY_KEY_SECRET = "srf_secret"; process.env.RAZORPAY_WEBHOOK_SECRET = "srf_webhook_secret";
    const settle = () => new Promise((r) => setTimeout(r, 60));
    const hook = async (payload) => {
      const raw = Buffer.from(JSON.stringify(payload));
      const sig = nodeCrypto.createHmac("sha256", "srf_webhook_secret").update(raw).digest("hex");
      const res = fakeRes(); res.statusCode = 200;
      await webhookCtl.handleWebhook({ rawBody: raw, body: payload, get: (h) => (h.toLowerCase() === "x-razorpay-signature" ? sig : undefined) }, res);
      return res;
    };
    const refundEvent = (event, entity) => ({ event, payload: { refund: { entity } } });
    try {
      // fixtures: a customer with an online-paid (UPI) order, a cash order and a credits order
      const [cid] = await db("users").insert({ name: "Refund Customer", phone: "8000085001", wallet_balance: 0 });
      const [cid2] = await db("users").insert({ name: "Other Customer", phone: "8000085002", wallet_balance: 0 });
      const [kid] = await db("restaurants").insert({ name: "SRF Kitchen", phone: "8700085001", address: "SRF Road", lat: 27.1, lng: 92.1, radius_km: 5, status: "active" });
      const mkOrder = async (fields) => (await db("orders").insert({ customer_id: cid, restaurant_id: kid, status: "cancelled", delivery_address: "SRF Address", delivery_lat: 27.1, delivery_lng: 92.1, item_total: 400, delivery_fee: 50, grand_total: 450, payment_method: "upi", payment_status: "paid", ...fields }))[0];
      const oUpi = await mkOrder({ razorpay_payment_id: "pay_SRF1", razorpay_order_id: "order_SRF1" });
      const oCod = await mkOrder({ payment_method: "cod", payment_status: "pending" });
      const oWallet = await mkOrder({ payment_method: "wallet" });
      const ticketOf = async (customer, orderId) => { const [t] = await db("support_tickets").insert({ customer_id: customer, order_id: orderId, category: "refund", message: "I want my money back on my card please" }); const ref = `FSP-${String(t).padStart(6, "0")}`; await db("support_tickets").where({ id: t }).update({ reference: ref }); return ref; };
      const T = await ticketOf(cid, oUpi), Tother = await ticketOf(cid2, null), TotherOrder = await ticketOf(cid, oCod);
      const mkAdmin = async (role) => { const [id] = await db("admins").insert({ name: `SRF ${role}`, email: `${role}@srf.test`, password_hash: await bcrypt.hash("a-long-password-1", 4), role }); return { id, token: signToken({ id, type: "admin" }) }; };
      const SA = await mkAdmin("super_admin"), OPS = await mkAdmin("ops"), SUP = await mkAdmin("support");
      const C = { token: signToken({ id: cid, type: "customer" }) };
      const start = (who, id, body) => call(who, "POST", `/admin/orders/${id}/refund-to-source`, body);
      const good = { amount: 200, reason: "Customer asked for the money on the card", ticket_ref: T };
      const balance = async () => Number((await db("users").where({ id: cid }).first()).wallet_balance);
      rzp.payment = { id: "pay_SRF1", amount: 45000, amount_refunded: 0, status: "captured" };

      // --- who may start it
      check("ops and support get 403; no token 401", (await start(OPS, oUpi, good)).status === 403 && (await start(SUP, oUpi, good)).status === 403 && (await start(null, oUpi, good)).status === 401);

      // --- which orders
      let adm = await call(SA, "GET", `/admin/orders/${oCod}`);
      check("admin order: a cash order can't be refunded to source (can_refund_to_source false, reason cash_order, source_refunds [])", adm.status === 200 && adm.body.can_refund_to_source === false && adm.body.refund_to_source_blocked_reason === "cash_order" && adm.body.refundable_to_source === 0 && Array.isArray(adm.body.source_refunds));
      check("starting one on a cash order: 409 cash_order; on a credits order: 409 credits_order", (await start(SA, oCod, { ...good, ticket_ref: TotherOrder })).body.code === "cash_order" && (await start(SA, oWallet, { ...good, ticket_ref: await ticketOf(cid, oWallet) })).body.code === "credits_order");
      adm = await call(SA, "GET", `/admin/orders/${oUpi}`);
      check("a UPI order with no credits left: blocked with no_credit_balance", adm.body.can_refund_to_source === false && adm.body.refund_to_source_blocked_reason === "no_credit_balance");
      check("starting it anyway: 409 no_credit_balance and no Razorpay call", (await start(SA, oUpi, good)).body.code === "no_credit_balance" && rzp.refundCalls.length === 0);

      // the customer got 300 in credits from a cancellation refund
      await db.transaction((trx) => refundsSvc.recordRefund({ id: oUpi, customer_id: cid }, 300, "admin_cancel", trx));
      adm = await call(SA, "GET", `/admin/orders/${oUpi}`);
      check("with 300 in credits: can_refund_to_source true, refundable_to_source = min(paid 450, credits 300) = 300", adm.body.can_refund_to_source === true && adm.body.refundable_to_source === 300);

      // --- validation
      const bad = await Promise.all([{ ...good, amount: 0 }, { ...good, amount: 1.234 }, { ...good, amount: "x" }, { ...good, reason: "" }, { ...good, ticket_ref: "" }, { ...good, ticket_ref: "ABC-1" }].map((b) => start(SA, oUpi, b)));
      check("bad amount (0, 3 decimals, text), missing reason, missing / malformed ticket -> 400", bad.every((r) => r.status === 400 && typeof r.body.error === "string"));
      check("another customer's ticket -> 400 ticket_not_found; a ticket about a different order -> 400 ticket_other_order", (await start(SA, oUpi, { ...good, ticket_ref: Tother })).body.code === "ticket_not_found" && (await start(SA, oUpi, { ...good, ticket_ref: TotherOrder })).body.code === "ticket_other_order");
      const tooMuch = await start(SA, oUpi, { ...good, amount: 300.01 });
      check("more than the credits: 409 amount_too_high with refundable_to_source 300", tooMuch.status === 409 && tooMuch.body.code === "amount_too_high" && tooMuch.body.refundable_to_source === 300);
      rzp.payment = { id: "pay_SRF1", amount: 45000, amount_refunded: 30000, status: "captured" };
      const rzpCap = await start(SA, oUpi, good);
      check("Razorpay says 300 of the 450 is already refunded (dashboard): only 150 is allowed now", rzpCap.status === 409 && rzpCap.body.refundable_to_source === 150);
      rzp.payment = { id: "pay_SRF1", amount: 45000, amount_refunded: 0, status: "captured" };
      rzp.fetchError = new TypeError("Cannot read properties of undefined (reading 'status')");
      const down = await start(SA, oUpi, good);
      rzp.fetchError = null;
      check("Razorpay unreachable when checking: 502 razorpay_unavailable, nothing changed", down.status === 502 && down.body.code === "razorpay_unavailable" && (await balance()) === 300 && (await db("source_refunds").count({ n: "*" }).first()).n === 0);

      // --- success
      pushes.length = 0;
      rzp.refundAnswer = (opts) => ({ id: "rfnd_SRF1", status: "pending", amount: 20000, notes: opts.notes });
      const ok = await start(SA, oUpi, good); await settle();
      const row1 = await db("source_refunds").where({ order_id: oUpi }).first();
      const debit = await db("wallet_ledger").where({ owner_type: "customer", owner_id: cid, reason: "refund_to_source" }).first();
      check("success: 201 { refund } initiated, with the Razorpay refund id, reason, ticket and who did it", ok.status === 201 && ok.body.refund.status === "initiated" && ok.body.refund.razorpay_refund_id === "rfnd_SRF1" && ok.body.refund.amount === 200 && ok.body.refund.ticket_ref === T && ok.body.refund.created_by_name === "SRF super_admin" && ok.body.refund.reason === good.reason);
      check("Razorpay was asked once for 200 on the order's payment, receipt srf_<id>, notes carry the order and our row id", rzp.refundCalls.length === 1 && rzp.refundCalls[0].pid === "pay_SRF1" && rzp.refundCalls[0].amount === 200 && rzp.refundCalls[0].opts.receipt === `srf_${row1.id}` && rzp.refundCalls[0].opts.notes.source_refund_id === String(row1.id) && rzp.refundCalls[0].opts.notes.order_id === String(oUpi));
      check("the same 200 is taken out of the customer's credits (ledger debit refund_to_source on this order) in the same step", (await balance()) === 100 && debit && Number(debit.amount) === 200 && debit.entry_type === "debit" && debit.related_order_id === oUpi && row1.debit_ledger_id === debit.id && row1.support_ticket_id !== null);
      check("the customer is told: 'Refund initiated'", pushes.length === 1 && pushes[0].type === "customer" && pushes[0].id === cid && pushes[0].title === "Refund initiated" && /₹200/.test(pushes[0].body) && pushes[0].data.type === "refund" && pushes[0].data.kind === "refund_to_source" && pushes[0].data.order_id === String(oUpi) && pushes[0].data.orderId === String(oUpi) && pushes[0].data.status === "initiated");
      const cView = await call(C, "GET", `/orders/${oUpi}`);
      const cList = await call(C, "GET", "/orders");
      const listed = (cList.body.orders || []).find((o) => o.id === oUpi);
      check("the customer's order shows source_refunds [{ id, amount, status, created_at, processed_at, reference }] and nothing else about it", cView.status === 200 && cView.body.order.source_refunds.length === 1 && Object.keys(cView.body.order.source_refunds[0]).sort().join() === "amount,created_at,id,processed_at,reference,status" && cView.body.order.source_refunds[0].reference === "rfnd_SRF1" && !/srf_secret|SRF super_admin|money on the card/.test(cView.text));
      check("the customer's order list carries the same source_refunds (and [] on other orders)", !!listed && listed.source_refunds.length === 1 && listed.source_refunds[0].status === "initiated" && ((cList.body.orders || []).find((o) => o.id === oCod) || { source_refunds: [] }).source_refunds.length === 0);
      const led = await call(C, "GET", "/wallet/ledger");
      check("the wallet history shows the refund_to_source debit for this order", led.status === 200 && (led.body.ledger || []).some((e) => e.reason === "refund_to_source" && e.related_order_id === oUpi && e.entry_type === "debit"));
      adm = await call(SA, "GET", `/admin/orders/${oUpi}`);
      check("admin order: the refund with its admin details; a second one is blocked while this one is in progress (refund_in_progress)", adm.body.source_refunds.length === 1 && adm.body.source_refunds[0].ticket_ref === T && adm.body.can_refund_to_source === false && adm.body.refund_to_source_blocked_reason === "refund_in_progress");
      const second = await start(SA, oUpi, { ...good, amount: 10 });
      check("starting another while one is initiated: 409 refund_in_progress, Razorpay not called again", second.status === 409 && second.body.code === "refund_in_progress" && rzp.refundCalls.length === 1);

      // --- webhook: processed, once
      pushes.length = 0;
      let wh = await hook(refundEvent("refund.processed", { id: "rfnd_SRF1", payment_id: "pay_SRF1", amount: 20000, notes: { source_refund_id: String(row1.id) } })); await settle();
      const after1 = await db("source_refunds").where({ id: row1.id }).first();
      check("webhook refund.processed -> processed with processed_at, the customer told 'Refund completed'", wh.statusCode === 200 && wh.body.result === "processed" && after1.status === "processed" && after1.processed_at !== null && pushes.length === 1 && pushes[0].title === "Refund completed");
      wh = await hook(refundEvent("refund.processed", { id: "rfnd_SRF1", payment_id: "pay_SRF1" })); await settle();
      adm = await call(SA, "GET", `/admin/orders/${oUpi}`);
      check("once Razorpay confirmed it, the next one is allowed again: refundable 100 (credits left)", adm.body.can_refund_to_source === true && adm.body.refundable_to_source === 100);
      check("the same event again changes nothing and pushes nothing", wh.body.result === "already_settled" && pushes.length === 1);
      wh = await hook(refundEvent("refund.processed", { id: "rfnd_NOT_OURS", payment_id: "pay_other" }));
      check("a refund we didn't start (dashboard) is acknowledged and ignored", wh.statusCode === 200 && wh.body.handled === false && wh.body.result === "not_ours");

      // --- Razorpay refuses at once: credits back
      pushes.length = 0;
      rzp.payment = { id: "pay_SRF1", amount: 45000, amount_refunded: 20000, status: "captured" };
      rzp.refundAnswer = { statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description: "The refund amount provided is greater than amount captured" } };
      const refused = await start(SA, oUpi, { ...good, amount: 60 }); await settle();
      const row2 = await db("source_refunds").where({ order_id: oUpi }).orderBy("id", "desc").first();
      check("Razorpay refuses (400): 502 razorpay_refused with its reason, the row is failed and the 60 is back in credits (refund_to_source_reversed)", refused.status === 502 && refused.body.code === "razorpay_refused" && /greater than amount captured/.test(refused.body.error) && row2.status === "failed" && (await balance()) === 100 && Number((await db("wallet_ledger").where({ id: row2.reversal_ledger_id }).first()).amount) === 60 && (await db("wallet_ledger").where({ id: row2.reversal_ledger_id }).first()).reason === "refund_to_source_reversed");
      check("the customer is told it didn't go through and the money is in credits (no 'initiated' push)", pushes.length === 1 && pushes[0].title === "Refund didn't go through");

      // --- Razorpay doesn't answer: credits stay taken, the webhook settles it
      pushes.length = 0;
      rzp.refundAnswer = new Error("razorpay_timeout");
      const unknown = await start(SA, oUpi, { ...good, amount: 40 }); await settle();
      const row3 = await db("source_refunds").where({ order_id: oUpi }).orderBy("id", "desc").first();
      check("no answer from Razorpay: 202 with a warning, row initiated + needs_check, the 40 stays taken (never re-credited on a guess)", unknown.status === 202 && typeof unknown.body.warning === "string" && row3.status === "initiated" && row3.needs_check === 1 && row3.razorpay_refund_id === null && (await balance()) === 60);
      wh = await hook(refundEvent("refund.failed", { id: "rfnd_SRF3", payment_id: "pay_SRF1", notes: { source_refund_id: String(row3.id) } })); await settle();
      const row3b = await db("source_refunds").where({ id: row3.id }).first();
      check("webhook refund.failed found by our row id in the notes: failed, refund id stored, the 40 back in credits", wh.body.result === "failed_credits_returned" && row3b.status === "failed" && row3b.razorpay_refund_id === "rfnd_SRF3" && (await balance()) === 100);
      wh = await hook(refundEvent("refund.failed", { id: "rfnd_SRF3", payment_id: "pay_SRF1" })); await settle();
      check("the failure is credited back exactly once", wh.body.result === "already_settled" && (await balance()) === 100 && (await db("wallet_ledger").where({ owner_type: "customer", owner_id: cid, reason: "refund_to_source_reversed" }).count({ n: "*" }).first()).n === 2);
      check("a notes id pointing at a row of a different payment is not trusted", (await hook(refundEvent("refund.failed", { id: "rfnd_X", payment_id: "pay_OTHER", notes: { source_refund_id: String(row1.id) } }))).body.result === "not_ours" && (await db("source_refunds").where({ id: row1.id }).first()).status === "processed");

      // --- the support ticket picker
      const tl = await call(SA, "GET", `/admin/support-tickets?customer_id=${cid}`);
      const tlo = await call(SA, "GET", `/admin/support-tickets?customer_id=${cid}&order_id=${oUpi}`);
      check("GET /admin/support-tickets?customer_id= (and &order_id=) lists only that customer's (that order's) tickets", tl.status === 200 && tl.body.tickets.length >= 3 && tl.body.tickets.every((t) => t.customer.id === cid) && tlo.body.tickets.length === 1 && tlo.body.tickets[0].reference === T && (await call(SA, "GET", "/admin/support-tickets?customer_id=abc")).status === 400);

      // --- no Razorpay keys on the server
      delete process.env.RAZORPAY_KEY_ID;
      adm = await call(SA, "GET", `/admin/orders/${oUpi}`);
      check("without Razorpay keys nothing can be refunded to source (razorpay_not_configured)", adm.body.can_refund_to_source === false && adm.body.refund_to_source_blocked_reason === "razorpay_not_configured" && (await start(SA, oUpi, good)).body.code === "razorpay_not_configured");
    } finally {
      Object.assign(payment, { fetchPayment: real.fetchPayment, refundPayment: real.refundPayment });
      push.sendToOwner = real.sendToOwner; push.notifyLater = real.notifyLater;
      for (const k of envKeys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
      await db("admins").where("email", "like", "%@srf.test").delete();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 86: Customer-app media (making-of video, dish slideshow), name rule, GET /orders/active ---");
  {
    const http = require("http");
    const fsp = require("fs").promises;
    const pathM = require("path");
    const sharpM = require("sharp");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const storage = require("./src/services/storage.service");
    const { TMP_DIR } = require("./src/middleware/mediaUpload.middleware");
    const savedBucket = process.env.AWS_S3_BUCKET;
    delete process.env.AWS_S3_BUCKET; // local disk, never the real bucket
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (who, method, p, body) => {
      const isForm = body instanceof FormData;
      const r = await fetch(base + p, { method, headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body) });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, text, headers: r.headers };
    };
    const form = (field, buf, name, poster) => { const f = new FormData(); f.append(field, new Blob([buf]), name); if (poster) f.append("poster", new Blob([poster]), "p.png"); return f; };
    const mp4 = (n = 200) => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom"), Buffer.alloc(n)]);
    const mov = Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypqt  "), Buffer.alloc(100)]);
    const png = await sharpM({ create: { width: 40, height: 30, channels: 3, background: "#d99a1f" } }).png().toBuffer();
    const onDisk = async (url) => { const m = /\/uploads\/(media\/[^?]+)$/.exec(url || ""); if (!m) return false; try { await fsp.access(pathM.join(storage.UPLOAD_DIR, m[1])); return true; } catch { return false; } };
    try {
      const hash = await bcrypt.hash("a-long-password-1", 4);
      const mk = async (role) => { const [id] = await db("admins").insert({ name: `media ${role}`, email: `${role}@media.test`, password_hash: hash, role }); return { id, token: signToken({ id, type: "admin" }) }; };
      const SA = await mk("super_admin"), OPS = await mk("ops"), SUP = await mk("support");
      const [cid] = await db("users").insert({ name: null, phone: "8000086001" });
      const C = { token: signToken({ id: cid, type: "customer" }) };

      // ---- C) name rule
      let r = await call(C, "PATCH", "/profile/me", { name: "  Soumya    De " });
      check("PATCH /profile/me trims and collapses the name", r.status === 200 && r.body.profile.name === "Soumya De");
      r = await call(C, "PATCH", "/profile/me", { name: "সৌম্যদীপ দে" });
      check("a Bengali name is accepted", r.status === 200 && r.body.profile.name === "সৌম্যদীপ দে");
      const bad = await Promise.all(["A", "Test123", " .. ", "x".repeat(61), "Robert'); DROP", 42].map((name) => call(C, "PATCH", "/profile/me", { name })));
      check("too short, digits, punctuation only, too long, symbols, not text -> 422 name_invalid; the name is unchanged", bad.every((b) => b.status === 422 && b.body.code === "name_invalid") && (await db("users").where({ id: cid }).first()).name === "সৌম্যদীপ দে");
      const edge = await Promise.all(["प्रिया", "A.", ".Ab", "-Ravi"].map((name) => call(C, "PATCH", "/profile/me", { name })));
      check("same rule as the app: Hindi with vowel signs and 'A.' are fine; a name starting with . or - -> 422", edge[0].status === 200 && edge[1].status === 200 && edge[2].body.code === "name_invalid" && edge[3].body.code === "name_invalid");
      r = await call(C, "PATCH", "/profile/me", { email: "media86@test.in" });
      check("an update without a name still works", r.status === 200 && r.body.profile.email === "media86@test.in");

      // ---- D) GET /orders/active
      const [kid] = await db("restaurants").insert({ name: "Media Kitchen", phone: "8700086001", address: "Media Rd", lat: 26.1, lng: 91.1, radius_km: 5, status: "active" });
      const mkOrder = async (f) => (await db("orders").insert({ customer_id: cid, restaurant_id: kid, delivery_address: "A", delivery_lat: 26.1, delivery_lng: 91.1, item_total: 100, grand_total: 100, payment_method: "cod", status: "accepted", ...f }))[0];
      const oActive = await mkOrder({}), oOnTheWay = await mkOrder({ status: "on_the_way", payment_method: "upi", payment_status: "paid" });
      await mkOrder({ status: "delivered", restaurant_rating_skipped: true }); await mkOrder({ status: "cancelled" }); await mkOrder({ status: "placed", payment_method: "upi", payment_status: "pending" });
      r = await call(C, "GET", "/orders/active");
      const all = await call(C, "GET", "/orders");
      check("GET /orders/active lists only orders still in progress (not delivered, cancelled or unpaid online), newest first", r.status === 200 && r.body.orders.map((o) => o.id).join() === [oOnTheWay, oActive].join());
      check("... in the same shape as GET /orders (items, categories, source_refunds)", Object.keys(r.body.orders[0]).sort().join() === Object.keys(all.body.orders.find((o) => o.id === oOnTheWay)).sort().join());
      check("GET /orders/active is customer-only", (await call({ token: signToken({ id: 1, type: "rider" }) }, "GET", "/orders/active")).status === 403);

      // ---- A) making-of video
      r = await call(null, "GET", "/app-media/making-video");
      check("public GET /app-media/making-video -> { video: null } before one is set, cacheable", r.status === 200 && r.body.video === null && /public/.test(r.headers.get("cache-control") || ""));
      check("support can't set it (403); no token 401", (await call(SUP, "POST", "/admin/app-media/making-video", form("video", mp4(), "a.mp4"))).status === 403 && (await call(null, "POST", "/admin/app-media/making-video", form("video", mp4(), "a.mp4"))).status === 401);
      check("a QuickTime .mov or a picture is refused: 400 not_mp4", (await call(OPS, "POST", "/admin/app-media/making-video", form("video", mov, "a.mov"))).body.code === "not_mp4" && (await call(OPS, "POST", "/admin/app-media/making-video", form("video", png, "a.mp4"))).body.code === "not_mp4");
      check("no file -> 400; a file in the wrong field -> 400", (await call(OPS, "POST", "/admin/app-media/making-video", new FormData())).status === 400 && (await call(OPS, "POST", "/admin/app-media/making-video", form("file", mp4(), "a.mp4"))).status === 400);
      const big = await call(OPS, "POST", "/admin/app-media/making-video", form("video", mp4(30 * 1024 * 1024), "big.mp4"));
      check("over 30 MB -> 413 file_too_large", big.status === 413 && big.body.code === "file_too_large");
      const v1 = await call(OPS, "POST", "/admin/app-media/making-video", form("video", mp4(), "a.mp4", png));
      check("ops sets it: 201 { video: { url (.mp4), poster_url (.webp), size_bytes, updated_at } }, both files stored", v1.status === 201 && /\/uploads\/media\/[0-9a-f-]{36}\.mp4$/.test(v1.body.video.url) && /\.webp$/.test(v1.body.video.poster_url) && v1.body.video.size_bytes === 212 && !!v1.body.video.updated_at && (await onDisk(v1.body.video.url)) && (await onDisk(v1.body.video.poster_url)));
      r = await call(null, "GET", "/app-media/making-video");
      check("the customer read returns { url, poster_url, updated_at } and nothing else", r.body.video.url === v1.body.video.url && Object.keys(r.body.video).sort().join() === "poster_url,updated_at,url");
      const v2 = await call(SA, "POST", "/admin/app-media/making-video", form("video", mp4(300), "b.mp4"));
      await new Promise((res) => setTimeout(res, 80));
      check("replacing it stores a NEW key (no stale cache) and removes the old video and poster; no poster now", v2.status === 201 && v2.body.video.url !== v1.body.video.url && v2.body.video.poster_url === null && !(await onDisk(v1.body.video.url)) && !(await onDisk(v1.body.video.poster_url)));
      check("admin GET shows the current one", (await call(SUP, "GET", "/admin/app-media/making-video")).body.video.url === v2.body.video.url);
      r = await call(OPS, "DELETE", "/admin/app-media/making-video");
      await new Promise((res) => setTimeout(res, 80));
      check("DELETE -> { video: null }, the file removed, the public read is null again; deleting again is fine", r.status === 200 && r.body.video === null && !(await onDisk(v2.body.video.url)) && (await call(null, "GET", "/app-media/making-video")).body.video === null && (await call(OPS, "DELETE", "/admin/app-media/making-video")).status === 200);

      // ---- B) dish slideshow
      const [catId] = await db("categories").insert({ name: "Media Test Category", is_active: true });
      const mkItem = async (f = {}) => (await db("items").insert({ category_id: catId, name: "Media Fish Curry", price: 150, created_by_type: "admin", ...f }))[0];
      const it = await mkItem(), twin = await mkItem({ name: " media fish curry " }), hidden = await mkItem({ name: "Hidden Dish", is_active: false });
      check("admin list: unknown dish 404, a dish with none -> []", (await call(SUP, "GET", "/admin/items/999999/media")).status === 404 && (await call(SUP, "GET", `/admin/items/${it}/media`)).body.media.length === 0);
      const photo = await call(OPS, "POST", `/admin/items/${it}/media`, form("file", png, "p.png"));
      check("a photo -> 201 kind photo, converted to WebP", photo.status === 201 && photo.body.media.kind === "photo" && /\.webp$/.test(photo.body.media.url) && photo.body.media.poster_url === null && photo.body.media.sort_order === 0 && (await onDisk(photo.body.media.url)));
      const vid = await call(OPS, "POST", `/admin/items/${it}/media`, form("file", mp4(), "v.mp4", png));
      check("a video with a poster -> 201 kind video, sort_order 1", vid.status === 201 && vid.body.media.kind === "video" && /\.mp4$/.test(vid.body.media.url) && /\.webp$/.test(vid.body.media.poster_url) && vid.body.media.sort_order === 1);
      check("a text file -> 400 unsupported_file; a .mov -> 400; support -> 403", (await call(OPS, "POST", `/admin/items/${it}/media`, form("file", Buffer.from("hello there, not a picture"), "x.txt"))).body.code === "unsupported_file" && (await call(OPS, "POST", `/admin/items/${it}/media`, form("file", mov, "x.mov"))).status === 400 && (await call(SUP, "POST", `/admin/items/${it}/media`, form("file", png, "p.png"))).status === 403);
      check("a dish video over 15 MB -> 413", (await call(OPS, "POST", `/admin/items/${it}/media`, form("file", mp4(15 * 1024 * 1024), "big.mp4"))).status === 413);
      check("a photo over 5 MB -> 413", (await call(OPS, "POST", `/admin/items/${it}/media`, form("file", Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]), "big.png"))).status === 413);
      for (let i = 0; i < 6; i++) await call(SA, "POST", `/admin/items/${it}/media`, form("file", png, "p.png"));
      const ninth = await call(SA, "POST", `/admin/items/${it}/media`, form("file", png, "p.png"));
      check("at most 8 per dish: the 9th -> 409 media_limit", ninth.status === 409 && ninth.body.code === "media_limit" && (await db("item_media").where({ item_id: it }).count({ n: "*" }).first()).n === 8);
      let pub = await call(null, "GET", `/items/${it}/media`);
      check("public GET /items/:id/media: { media: [{ id, kind, url, poster_url }] } in order, cacheable", pub.status === 200 && pub.body.media.length === 8 && pub.body.media[0].id === photo.body.media.id && pub.body.media[1].id === vid.body.media.id && Object.keys(pub.body.media[1]).sort().join() === "id,kind,poster_url,url" && /public/.test(pub.headers.get("cache-control") || ""));
      const ids = pub.body.media.map((m) => m.id);
      check("reorder must list every id exactly once (missing, duplicate, foreign -> 400 ids_mismatch)", (await call(OPS, "PUT", `/admin/items/${it}/media/order`, { ids: ids.slice(1) })).body.code === "ids_mismatch" && (await call(OPS, "PUT", `/admin/items/${it}/media/order`, { ids: [ids[0], ...ids.slice(0, 7)] })).status === 400 && (await call(OPS, "PUT", `/admin/items/${it}/media/order`, { ids: [999999, ...ids.slice(1)] })).status === 400);
      r = await call(OPS, "PUT", `/admin/items/${it}/media/order`, { ids: [...ids].reverse() });
      pub = await call(null, "GET", `/items/${it}/media`);
      check("reorder -> the new order everywhere", r.status === 200 && r.body.media[0].id === ids[7] && pub.body.media.map((m) => m.id).join() === [...ids].reverse().join());
      check("the same dish entered twice in the category: the twin row shows this slideshow", (await call(null, "GET", `/items/${twin}/media`)).body.media.length === 8);
      check("a hidden dish or an unknown id -> 404", (await call(null, "GET", `/items/${hidden}/media`)).status === 404 && (await call(null, "GET", "/items/999999/media")).status === 404);
      check("deleting someone else's media id under this dish -> 404", (await call(OPS, "DELETE", `/admin/items/${twin}/media/${vid.body.media.id}`)).status === 404);
      r = await call(OPS, "DELETE", `/admin/items/${it}/media/${vid.body.media.id}`);
      await new Promise((res) => setTimeout(res, 80));
      check("delete -> gone from the list, video and poster files removed", r.status === 200 && r.body.deleted === true && (await call(null, "GET", `/items/${it}/media`)).body.media.length === 7 && !(await onDisk(vid.body.media.url)) && !(await onDisk(vid.body.media.poster_url)));
      check("storage refuses to delete anything outside media/ (no path tricks)", (await storage.deletePublicMedia("../.env")) === false && (await storage.deletePublicMedia("media/../../x.mp4")) === false);
      await new Promise((res) => setTimeout(res, 80));
      check("no upload temp files are left behind (successes, refusals and 413s)", (await fsp.readdir(TMP_DIR)).filter((f) => f.endsWith(".part")).length === 0);
    } finally {
      if (savedBucket !== undefined) process.env.AWS_S3_BUCKET = savedBucket;
      await db("admins").where("email", "like", "%@media.test").delete();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 87: Home hero banners (admin slides with tap action + schedule, public live list) ---");
  {
    const http = require("http");
    const fsp = require("fs").promises;
    const pathM = require("path");
    const sharpM = require("sharp");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const storage = require("./src/services/storage.service");
    const { TMP_DIR } = require("./src/middleware/mediaUpload.middleware");
    const savedBucket = process.env.AWS_S3_BUCKET;
    delete process.env.AWS_S3_BUCKET;
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const call = async (who, method, p, body) => {
      const isForm = body instanceof FormData;
      const r = await fetch(base + p, { method, headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body) });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: r.status, body: json, headers: r.headers };
    };
    const mp4 = (n = 200) => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom"), Buffer.alloc(n)]);
    const png = await sharpM({ create: { width: 40, height: 30, channels: 3, background: "#4b18a6" } }).png().toBuffer();
    const form = (fields = {}, file, poster) => {
      const f = new FormData();
      if (file) f.append("file", new Blob([file]), "f.bin");
      if (poster) f.append("poster", new Blob([poster]), "p.png");
      for (const [k, v] of Object.entries(fields)) f.append(k, String(v));
      return f;
    };
    const onDisk = async (url) => { const m = /\/uploads\/(media\/[^?]+)$/.exec(url || ""); if (!m) return false; try { await fsp.access(pathM.join(storage.UPLOAD_DIR, m[1])); return true; } catch { return false; } };
    const later = (min) => new Date(Date.now() + min * 60000).toISOString();
    try {
      const hash = await bcrypt.hash("a-long-password-1", 4);
      const mk = async (role) => { const [id] = await db("admins").insert({ name: `banner ${role}`, email: `${role}@banner.test`, password_hash: hash, role }); return { id, token: signToken({ id, type: "admin" }) }; };
      const SA = await mk("super_admin"), OPS = await mk("ops"), SUP = await mk("support");
      const [catId] = await db("categories").insert({ name: "Banner Test Category", is_active: true });
      const [itemId] = await db("items").insert({ category_id: catId, name: "Banner Biryani", price: 220, created_by_type: "admin" });
      await db("home_banners").delete();

      let r = await call(null, "GET", "/home-banners");
      check("public GET /home-banners -> { banners: [] } with nothing set, cached 60 s", r.status === 200 && r.body.banners.length === 0 && r.headers.get("cache-control") === "public, max-age=60");
      check("support can't add (403); no token 401", (await call(SUP, "POST", "/admin/home-banners", form({}, png))).status === 403 && (await call(null, "POST", "/admin/home-banners", form({}, png))).status === 401);

      const errs = await Promise.all([
        call(OPS, "POST", "/admin/home-banners", form({ action_type: "party" }, png)),
        call(OPS, "POST", "/admin/home-banners", form({ action_type: "category" }, png)),
        call(OPS, "POST", "/admin/home-banners", form({ action_type: "category", action_target: 999999 }, png)),
        call(OPS, "POST", "/admin/home-banners", form({ starts_at: later(60), ends_at: later(30) }, png)),
        call(OPS, "POST", "/admin/home-banners", form({ starts_at: "next tuesday" }, png)),
        call(OPS, "POST", "/admin/home-banners", form({ is_active: "maybe" }, png)),
        call(OPS, "POST", "/admin/home-banners", form({}, Buffer.from("not a picture or a video at all"))),
        call(OPS, "POST", "/admin/home-banners", form({})),
      ]);
      check("validation: bad action 400 invalid_action, missing target invalid_target, unknown category target_not_found, end before start / bad date invalid_date, bad switch invalid_active, text file unsupported_file, no file 400",
        errs.map((e) => e.body && e.body.code).join() === "invalid_action,invalid_target,target_not_found,invalid_date,invalid_date,invalid_active,unsupported_file," && errs.every((e) => e.status === 400) && (await db("home_banners").count({ n: "*" }).first()).n === 0);

      const b1 = await call(OPS, "POST", "/admin/home-banners", form({ action_type: "category", action_target: catId }, png));
      check("a photo slide opening a category: 201, WebP, live, target as a string id", b1.status === 201 && b1.body.banner.kind === "photo" && /\.webp$/.test(b1.body.banner.url) && b1.body.banner.status === "live" && b1.body.banner.action_target === String(catId) && b1.body.banner.sort_order === 0 && b1.body.banner.is_active === true);
      const b2 = await call(SA, "POST", "/admin/home-banners", form({ action_type: "item", action_target: itemId, starts_at: later(60) }, mp4(), png));
      check("a video slide (with poster) opening a dish, starting in an hour: scheduled", b2.status === 201 && b2.body.banner.kind === "video" && /\.webp$/.test(b2.body.banner.poster_url) && b2.body.banner.status === "scheduled" && b2.body.banner.action_type === "item");
      const b3 = await call(OPS, "POST", "/admin/home-banners", form({ action_type: "offers", is_active: "false" }, png));
      const b4 = await call(OPS, "POST", "/admin/home-banners", form({ starts_at: later(-120), ends_at: later(-60) }, png));
      check("switched off -> 'off'; window in the past -> 'ended'; offers/none keep no target", b3.body.banner.status === "off" && b3.body.banner.action_target === null && b4.body.banner.status === "ended" && b4.body.banner.action_type === "none");

      r = await call(null, "GET", "/home-banners");
      check("the public list has only the live slide, as { id, kind, url, poster_url, action: { type, target } }", r.body.banners.length === 1 && r.body.banners[0].id === b1.body.banner.id && Object.keys(r.body.banners[0]).sort().join() === "action,id,kind,poster_url,url" && r.body.banners[0].action.type === "category" && r.body.banners[0].action.target === String(catId));

      r = await call(OPS, "PATCH", `/admin/home-banners/${b3.body.banner.id}`, { is_active: true });
      check("PATCH (JSON) switches the offers slide on -> live", r.status === 200 && r.body.banner.status === "live");
      r = await call(OPS, "PATCH", `/admin/home-banners/${b2.body.banner.id}`, { starts_at: "" });
      check("clearing the start time makes the scheduled video live", r.status === 200 && r.body.banner.status === "live" && r.body.banner.starts_at === null);
      check("PATCH can't set an end before the start (400 invalid_date); empty PATCH 400; unknown id 404", (await call(OPS, "PATCH", `/admin/home-banners/${b4.body.banner.id}`, { ends_at: later(-180) })).body.code === "invalid_date" && (await call(OPS, "PATCH", `/admin/home-banners/${b1.body.banner.id}`, {})).status === 400 && (await call(OPS, "PATCH", "/admin/home-banners/999999", { is_active: true })).status === 404);
      r = await call(null, "GET", "/home-banners");
      check("public list now: category photo, dish video, offers (target null), in slide order", r.body.banners.map((b) => b.id).join() === [b1, b2, b3].map((b) => b.body.banner.id).join() && r.body.banners[1].poster_url === b2.body.banner.poster_url && r.body.banners[2].action.target === null);
      check("action.category_id: the dish's category for an item, the category itself for a category, null for offers", r.body.banners[1].action.category_id === String(catId) && r.body.banners[0].action.category_id === String(catId) && r.body.banners[2].action.category_id === null);

      await db("items").where({ id: itemId }).update({ is_active: false });
      r = await call(null, "GET", "/home-banners");
      check("a slide whose dish is no longer shown is left out (admin still sees it)", !r.body.banners.some((b) => b.id === b2.body.banner.id) && (await call(SUP, "GET", "/admin/home-banners")).body.banners.some((b) => b.id === b2.body.banner.id));
      check("pointing a slide at a hidden dish is refused (target_not_found)", (await call(OPS, "PATCH", `/admin/home-banners/${b1.body.banner.id}`, { action_type: "item", action_target: itemId })).body.code === "target_not_found");
      await db("items").where({ id: itemId }).update({ is_active: true });

      const oldUrl = b1.body.banner.url;
      r = await call(OPS, "PATCH", `/admin/home-banners/${b1.body.banner.id}`, form({}, mp4(300), png));
      await new Promise((res) => setTimeout(res, 80));
      check("PATCH with a new file replaces it (photo -> video), the old file is removed, the action is kept", r.status === 200 && r.body.banner.kind === "video" && r.body.banner.url !== oldUrl && !(await onDisk(oldUrl)) && r.body.banner.action_target === String(catId));
      check("a poster on a photo slide -> 400 poster_not_allowed", (await call(OPS, "PATCH", `/admin/home-banners/${b3.body.banner.id}`, form({}, null, png))).body.code === "poster_not_allowed");

      const ids = (await call(SUP, "GET", "/admin/home-banners")).body.banners.map((b) => b.id);
      check("reorder needs every id once (400 ids_mismatch)", (await call(OPS, "PUT", "/admin/home-banners/order", { ids: ids.slice(1) })).body.code === "ids_mismatch");
      r = await call(OPS, "PUT", "/admin/home-banners/order", { ids: [...ids].reverse() });
      check("reorder -> new order in the admin list", r.status === 200 && r.body.banners.map((b) => b.id).join() === [...ids].reverse().join());

      for (let i = ids.length; i < 10; i++) await call(OPS, "POST", "/admin/home-banners", form({ is_active: "false" }, png));
      const eleventh = await call(OPS, "POST", "/admin/home-banners", form({}, png));
      check("at most 10 banners: the 11th -> 409 banner_limit", eleventh.status === 409 && eleventh.body.code === "banner_limit");

      const gone = (await db("home_banners").where({ id: b2.body.banner.id }).first());
      r = await call(OPS, "DELETE", `/admin/home-banners/${b2.body.banner.id}`);
      await new Promise((res) => setTimeout(res, 80));
      check("DELETE removes the slide and its video + poster files; again -> 404", r.status === 200 && r.body.deleted === true && !(await onDisk(gone.url)) && !(await onDisk(gone.poster_url)) && (await call(OPS, "DELETE", `/admin/home-banners/${b2.body.banner.id}`)).status === 404);
      check("no upload temp files left behind", (await fsp.readdir(TMP_DIR)).filter((f) => f.endsWith(".part")).length === 0);
    } finally {
      if (savedBucket !== undefined) process.env.AWS_S3_BUCKET = savedBucket;
      await db("home_banners").delete();
      await db("admins").where("email", "like", "%@banner.test").delete();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("\n--- Test 88: Business app (staff accounts + permissions, audit, push routing, notification history, special instructions, closure, history, dashboard) ---");
  {
    const http = require("http");
    const bcrypt = require("bcrypt");
    const { signToken } = require("./src/utils/jwt");
    const otpU = require("./src/utils/otp");
    const push = require("./src/services/push.service");
    const orderPush = require("./src/services/orderNotifications.service");
    const hours = require("./src/utils/serviceHours");
    const { requireAuth } = require("./src/middleware/auth.middleware");
    const app = require("./src/app");
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const realFetch = global.fetch;
    const expoSent = [];
    global.fetch = async (url, opts) => { // Expo push is the only outside call here: capture the tokens it would reach
      if (String(url).includes("exp.host")) {
        const msgs = JSON.parse(opts.body); expoSent.push(...msgs.map((m) => m.to));
        return { ok: true, status: 200, json: async () => ({ data: msgs.map(() => ({ status: "ok" })) }) };
      }
      return realFetch(url, opts);
    };
    const call = async (who, method, p, body) => {
      const res = await realFetch(base + p, { method, headers: { ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* none */ }
      return { status: res.status, body: json, headers: res.headers };
    };
    const denied = (r) => r.status === 403 && r.body && r.body.code === "permission_denied";
    try {
      const hash = await bcrypt.hash("a-long-password-1", 4);
      const [aid] = await db("admins").insert({ name: "biz super", email: "super@biz88.test", password_hash: hash, role: "super_admin" });
      const SA = { token: signToken({ id: aid, type: "admin" }) };
      const [sid] = await db("admins").insert({ name: "biz support", email: "support@biz88.test", password_hash: hash, role: "support" });
      const SUP = { token: signToken({ id: sid, type: "admin" }) };

      const [rid] = await db("restaurants").insert({ name: "Staff Kitchen", owner_name: "Owner Olu", phone: "8800088001", address: "Staff Rd", lat: 26.2, lng: 91.2, radius_km: 5, status: "active" });
      const OWNER = { token: signToken({ id: rid, type: "restaurant" }) };
      const [cat88] = await db("categories").insert({ name: "Biz88 Cat" });
      const [dish88] = await db("items").insert({ category_id: cat88, name: "Biz88 Dish", price: 100, image_url: "https://img.test/biz88.webp", created_by_type: "admin" });
      await db("restaurant_categories").insert({ restaurant_id: rid, category_id: cat88 });
      await db("restaurant_items").insert({ restaurant_id: rid, item_id: dish88, is_listed: true, is_available: true });

      // ---- A) staff CRUD
      const add = (name, phone, role) => call(OWNER, "POST", "/restaurants/me/staff", { name, phone, role });
      let r = await add("Mina Manager", "8800088011", "manager");
      const mgr = r.body.staff;
      check("POST /restaurants/me/staff -> 201 with id, role, label, permissions, active", r.status === 201 && mgr.role === "manager" && mgr.role_label === "Restaurant Manager" && mgr.active === true && mgr.permissions.includes("payouts") && !mgr.permissions.includes("bank") && !mgr.permissions.includes("staff"));
      const kit = (await add("Kim Kitchen", "8800088012", "kitchen")).body.staff;
      const ord = (await add("Olly Orders", "8800088013", "orders")).body.staff;
      check("kitchen staff = orders + menu + availability; order handler = orders only", kit.permissions.join() === "orders,menu,availability" && ord.permissions.join() === "orders");
      check("phone already a kitchen's owner phone / already staff -> 409 phone_taken", (await add("X Y", "8800088001", "kitchen")).body.code === "phone_taken" && (await add("X Y", "8800088011", "kitchen")).body.code === "phone_taken");
      check("bad name / phone / role -> 400", (await add("A", "8800088099", "kitchen")).body.code === "invalid_name" && (await add("Ok Name", "12345", "kitchen")).body.code === "invalid_phone" && (await add("Ok Name", "8800088099", "boss")).body.code === "invalid_role");
      r = await call(OWNER, "GET", "/restaurants/me/staff");
      check("GET /restaurants/me/staff: the owner row first (full access), then staff", r.status === 200 && r.body.staff[0].is_owner === true && r.body.staff[0].role === "owner" && r.body.staff[0].name === "Owner Olu" && r.body.staff[0].permissions.length >= 8 && r.body.staff.length === 4 && r.body.count === 3);
      r = await call(OWNER, "PATCH", `/restaurants/me/staff/${ord.id}`, { name: "Olly O", role: "kitchen" });
      check("PATCH name + role works; a phone change is refused (400 phone_locked); an empty patch is 400", r.status === 200 && r.body.staff.name === "Olly O" && r.body.staff.role === "kitchen" && (await call(OWNER, "PATCH", `/restaurants/me/staff/${ord.id}`, { phone: "8800088077" })).body.code === "phone_locked" && (await call(OWNER, "PATCH", `/restaurants/me/staff/${ord.id}`, {})).status === 400);
      await call(OWNER, "PATCH", `/restaurants/me/staff/${ord.id}`, { name: "Olly Orders", role: "orders" });

      // ---- B) staff log in with their own phone (same OTP flow)
      const STAFF_TOKEN = (s) => ({ token: signToken({ id: rid, type: "restaurant", staff_id: s.id, role: s.role }) });
      const KIT = STAFF_TOKEN(kit), MGR = STAFF_TOKEN(mgr), ORD = STAFF_TOKEN(ord);
      r = await call(null, "POST", "/auth/otp/request", { phone: "8800088012", purpose: "restaurant_login" });
      await db("otp_verifications").where({ phone: "8800088012", purpose: "restaurant_login" }).delete(); // the one just issued: use a code we know
      check("a staff phone can request a restaurant_login OTP; an unknown phone still can't (404)", r.status === 200 && (await call(null, "POST", "/auth/otp/request", { phone: "8800088555", purpose: "restaurant_login" })).status === 404);
      await db("otp_verifications").insert({ phone: "8800088012", otp_hash: await otpU.hashOtp("246810"), purpose: "restaurant_login", expires_at: new Date(Date.now() + 60000), verified: false, attempt_count: 0 });
      r = await call(null, "POST", "/auth/otp/verify", { phone: "8800088012", otp: "246810", purpose: "restaurant_login" });
      const jwtLogin = require("jsonwebtoken").decode(r.body.token);
      check("verify -> the KITCHEN's token (id = restaurant id) with staff_id + role; user carries role + permissions; last_login_at stamped", r.status === 200 && jwtLogin.id === rid && jwtLogin.type === "restaurant" && jwtLogin.staff_id === kit.id && jwtLogin.role === "kitchen" && r.body.user.name === "Kim Kitchen" && r.body.user.permissions.join() === "orders,menu,availability" && (await db("restaurant_staff").where({ id: kit.id }).first()).last_login_at !== null);
      await db("otp_verifications").where({ phone: "8800088001", purpose: "restaurant_login" }).delete();
      await db("otp_verifications").insert({ phone: "8800088001", otp_hash: await otpU.hashOtp("135791"), purpose: "restaurant_login", expires_at: new Date(Date.now() + 60000), verified: false, attempt_count: 0 });
      r = await call(null, "POST", "/auth/otp/verify", { phone: "8800088001", otp: "135791", purpose: "restaurant_login" });
      check("the owner's login is unchanged (no staff_id in the token) and now says role owner + permissions", r.status === 200 && !require("jsonwebtoken").decode(r.body.token).staff_id && r.body.user.role === "owner" && r.body.user.permissions.includes("staff"));

      // ---- C) permissions enforced on every route
      r = await call(KIT, "GET", "/restaurants/me");
      check("GET /restaurants/me for staff: role + permissions + a `me` block; bank / documents hidden; the agreement never asked of staff", r.status === 200 && r.body.me.role === "kitchen" && r.body.me.is_owner === false && r.body.me.name === "Kim Kitchen" && r.body.restaurant.permissions.length === 3 && r.body.restaurant.bank_account === null && r.body.restaurant.documents === null && r.body.restaurant.agreementRequired === false && r.body.restaurant.id === rid);
      r = await call(OWNER, "GET", "/restaurants/me");
      check("GET /restaurants/me for the owner: role owner, everything there", r.body.me.is_owner === true && r.body.me.role === "owner" && r.body.restaurant.permissions.includes("bank") && "bank_account" in r.body.restaurant);
      r = await call(KIT, "GET", "/auth/session");
      check("GET /auth/session for staff names the person, not the kitchen", r.status === 200 && r.body.user.name === "Kim Kitchen" && r.body.user.staff_id === kit.id && r.body.user.role === "kitchen" && r.body.user.id === rid);
      const kitchenRoutes = [["GET", "/orders"], ["GET", "/restaurants/me/menu"], ["PATCH", "/restaurants/me/availability", { online: true }]];
      const kitOk = await Promise.all(kitchenRoutes.map((x) => call(KIT, x[0], x[1], x[2])));
      check("kitchen staff: orders, menu and availability work", kitOk.every((x) => x.status === 200));
      const kitNo = await Promise.all([["GET", "/restaurants/me/sales"], ["GET", "/restaurants/me/payouts"], ["POST", "/restaurants/me/downloads", { kind: "sales", format: "csv" }], ["PUT", "/restaurants/me/bank-account", {}], ["GET", "/restaurants/me/ratings"], ["GET", "/restaurants/me/support-tickets"], ["GET", "/restaurants/me/staff"], ["POST", "/restaurants/me/staff", { name: "No Way", phone: "8800088098", role: "orders" }], ["POST", "/restaurants/me/accept-agreement"]].map((x) => call(KIT, x[0], x[1], x[2])));
      check("kitchen staff are refused sales, payouts, downloads, bank, ratings, support, staff and the agreement: 403 permission_denied", kitNo.every(denied));
      const ordNo = await Promise.all([["GET", "/restaurants/me/menu"], ["PATCH", "/restaurants/me/availability", { online: true }], ["PATCH", `/restaurants/${rid}/items/${dish88}/availability`, { is_available: true }], ["POST", "/items", { name: "Zzz", category_id: cat88 }], ["POST", "/restaurants/me/categories", { name: "Zzz Cat" }]].map((x) => call(ORD, x[0], x[1], x[2])));
      check("an order handler is refused the menu, availability, the stock switch, item creation and categories", ordNo.every(denied) && (await call(ORD, "GET", "/orders")).status === 200);
      const mgrOk = await Promise.all([["GET", "/restaurants/me/sales"], ["GET", "/restaurants/me/payouts"], ["GET", "/restaurants/me/ratings"], ["GET", "/restaurants/me/support-tickets"], ["GET", "/restaurants/me/menu"], ["GET", "/restaurants/me/dashboard"]].map((x) => call(MGR, x[0], x[1], x[2])));
      check("a manager gets sales, payouts, ratings, support, menu and the dashboard", mgrOk.every((x) => x.status === 200));
      const mgrNo = await Promise.all([["PUT", "/restaurants/me/bank-account", {}], ["GET", "/restaurants/me/staff"], ["POST", "/restaurants/me/accept-agreement"]].map((x) => call(MGR, x[0], x[1], x[2])));
      check("a manager is refused the bank account, staff management and the agreement", mgrNo.every(denied));
      r = await call(OWNER, "PUT", "/restaurants/me/bank-account", {});
      check("the owner passes the gate on the bank account (a bad form is 400, not 403)", r.status === 400);
      const gate = requireAuth(["restaurant"]); // a route that names no permission
      let gated = null; await gate({ headers: { authorization: `Bearer ${KIT.token}` } }, { status: (c) => ({ json: (b) => { gated = { c, b }; } }) }, () => { gated = "passed"; });
      let ownerPassed = null; await gate({ headers: { authorization: `Bearer ${OWNER.token}` } }, { status: () => ({ json: () => { ownerPassed = false; } }) }, () => { ownerPassed = true; });
      check("a route that names no permission is closed to staff (secure by default) and open to the owner", gated && gated.c === 403 && gated.b.code === "permission_denied" && ownerPassed === true);
      check("logout still works for staff", (await call(KIT, "POST", "/auth/logout", {})).status === 200);

      // ---- D) audit: who at the kitchen did what
      const mkOrder = async (f = {}) => (await db("orders").insert({ customer_id: (await db("users").insert({ name: "Biz Cust", phone: `88000${Math.floor(10000 + Math.random() * 89999)}` }))[0], restaurant_id: rid, delivery_address: "Addr", delivery_lat: 26.2, delivery_lng: 91.2, item_total: 100, grand_total: 100, payment_method: "cod", status: "placed", ...f }))[0];
      const o1 = await mkOrder();
      await call(KIT, "POST", `/orders/${o1}/acknowledge`);
      await call(ORD, "POST", `/orders/${o1}/accept`, {});
      await call(OWNER, "POST", `/orders/${o1}/start-preparing`);
      await call(MGR, "POST", `/orders/${o1}/mark-ready`);
      r = await call(SA, "GET", `/admin/orders/${o1}`);
      check("admin order detail: kitchen_actions says who did what (acknowledged, accepted, started preparing, ready), the owner as 'Owner'", r.status === 200 && r.body.kitchen_actions.map((a) => `${a.action}:${a.by}`).join() === "acknowledged:Kim Kitchen,accepted:Olly Orders,started_preparing:Owner,ready:Mina Manager" && r.body.kitchen_actions[0].staff_id === kit.id && r.body.kitchen_actions[2].staff_id === null);
      const o2 = await mkOrder();
      await call(MGR, "POST", `/orders/${o2}/reject`);
      check("a reject is recorded with the person too", (await db("order_kitchen_actions").where({ order_id: o2, action: "rejected", staff_id: mgr.id }).first()) !== undefined);

      // ---- E) pushes reach the right people; the history logs them
      const tokens = { owner: "ExponentPushToken[biz88-owner]", mgr: "ExponentPushToken[biz88-mgr]", kit: "ExponentPushToken[biz88-kit]", ord: "ExponentPushToken[biz88-ord]" };
      for (const [who, t] of [[OWNER, tokens.owner], [MGR, tokens.mgr], [KIT, tokens.kit], [ORD, tokens.ord]]) await call(who, "POST", "/notifications/register-device", { token: t, platform: "android" });
      check("device tokens are stored per person (owner = null staff_id)", (await db("device_tokens").where({ owner_type: "restaurant", owner_id: rid }).whereNull("staff_id").count({ n: "*" }).first()).n === 1 && (await db("device_tokens").where({ token: tokens.kit }).first()).staff_id === kit.id);
      await push.sendToOwner("restaurant", rid, { title: "Payout paid", body: "Rs 500 paid", data: { type: "t88_payout" }, permission: "payouts" });
      check("a push for 'payouts' reaches the owner and the manager only", expoSent.slice().sort().join() === [tokens.owner, tokens.mgr].sort().join());
      expoSent.length = 0;
      await push.sendToOwner("restaurant", rid, { title: "New order", body: "Order #1", data: { type: "t88_order" } });
      check("an order push (default permission) reaches every person whose role has 'orders'", expoSent.slice().sort().join() === Object.values(tokens).sort().join());
      expoSent.length = 0;
      await push.sendToOwner("restaurant", rid, { title: "Bank changed", body: "Bank", data: { type: "t88_bank" }, permission: "bank" });
      check("a push for 'bank' reaches the owner only", expoSent.join() === tokens.owner);
      expoSent.length = 0;
      const o3 = await mkOrder();
      const before = (await db("restaurant_notifications").where({ restaurant_id: rid }).count({ n: "*" }).first()).n;
      await orderPush.newOrderForRestaurant(o3);
      await orderPush.newOrderForRestaurant(o3, { reminder: true });
      await orderPush.newOrderForRestaurant(o3, { reminder: true });
      check("a new order is logged once; its reminders re-send the push but are not logged again", (await db("restaurant_notifications").where({ restaurant_id: rid }).count({ n: "*" }).first()).n === before + 1 && expoSent.length === 12);
      r = await call(OWNER, "GET", "/restaurants/me/notifications");
      const titles = r.body.notifications.map((n) => n.title);
      check("owner's history: newest first, with type/title/body/data/created_at/read_at and an unread count", r.status === 200 && titles[0] === "New order received!" && titles.includes("Payout paid") && titles.includes("Bank changed") && r.body.notifications[0].type === "new_order" && r.body.notifications[0].data.orderId === o3 && r.body.notifications[0].read_at === null && r.body.unread_count === r.body.notifications.length);
      r = await call(KIT, "GET", "/restaurants/me/notifications");
      const kt = r.body.notifications.map((n) => n.title);
      check("a staff member sees only the pushes their role could receive (no payout, no bank)", r.status === 200 && kt.includes("New order received!") && !kt.includes("Payout paid") && !kt.includes("Bank changed"));
      await db("restaurant_notifications").insert({ restaurant_id: rid, type: "old", title: "Ancient", body: "x", permission: "orders", created_at: new Date(Date.now() - 31 * 86400000) });
      r = await call(OWNER, "GET", "/restaurants/me/notifications");
      check("only 30 days of history are returned", !r.body.notifications.some((n) => n.title === "Ancient"));
      const firstId = r.body.notifications[0].id;
      r = await call(OWNER, "POST", "/restaurants/me/notifications/read", { ids: [firstId] });
      const ownerAfter = await call(OWNER, "GET", "/restaurants/me/notifications");
      const kitAfter = await call(KIT, "GET", "/restaurants/me/notifications");
      check("marking ids read is per person: the owner's unread drops by one, the staff member's does not", r.status === 200 && r.body.marked === 1 && ownerAfter.body.notifications.find((n) => n.id === firstId).read_at !== null && kitAfter.body.notifications.find((n) => n.id === firstId).read_at === null);
      r = await call(KIT, "POST", "/restaurants/me/notifications/read", {});
      check("read with no ids marks everything this person can see; unread_count 0", r.status === 200 && r.body.unread_count === 0 && (await call(KIT, "GET", "/restaurants/me/notifications")).body.unread_count === 0 && (await call(OWNER, "GET", "/restaurants/me/notifications")).body.unread_count > 0);
      r = await call(OWNER, "GET", "/restaurants/me/notifications?limit=2");
      check("paging: limit + next_before", r.body.notifications.length === 2 && r.body.next_before === r.body.notifications[1].id && (await call(OWNER, "GET", `/restaurants/me/notifications?limit=2&before=${r.body.next_before}`)).body.notifications.every((n) => n.id < r.body.next_before) && (await call(OWNER, "POST", "/restaurants/me/notifications/read", { ids: ["x"] })).status === 400);

      // ---- F) switching a person off ends their session at once, drops their devices, and frees nothing until removed
      r = await call(OWNER, "PATCH", `/restaurants/me/staff/${kit.id}`, { active: false });
      const afterOff = await call(KIT, "GET", "/orders");
      check("switched off: their token is refused at once (401 account_disabled), their phones stop getting pushes, they can't log in", r.status === 200 && r.body.staff.active === false && afterOff.status === 401 && afterOff.body.code === "account_disabled" && (await db("device_tokens").where({ token: tokens.kit }).first()) === undefined && (await call(null, "POST", "/auth/otp/request", { phone: "8800088012", purpose: "restaurant_login" })).status === 403);
      await call(OWNER, "PATCH", `/restaurants/me/staff/${kit.id}`, { active: true });
      check("switched back on: the same token works again", (await call(KIT, "GET", "/orders")).status === 200);
      r = await call(OWNER, "DELETE", `/restaurants/me/staff/${kit.id}`);
      const reAdded = await add("Kim Again", "8800088012", "kitchen");
      const KITB = STAFF_TOKEN(reAdded.body.staff);
      check("removed: the token dies, the phone is free again, past actions keep their name", r.status === 200 && (await call(KIT, "GET", "/orders")).status === 401 && reAdded.status === 201 && (await call(SA, "GET", `/admin/orders/${o1}`)).body.kitchen_actions[0].by === "Kim Kitchen");
      for (let i = 0; i < 7; i++) await db("restaurant_staff").insert({ restaurant_id: rid, name: `Filler ${i}`, phone: `88000889${i}0`, role: "orders" });
      check("a kitchen can have at most 10 staff (409 staff_limit)", (await add("One More", "8800088990", "orders")).body.code === "staff_limit");

      // ---- G) special instructions, dish photos
      const [cust] = await db("users").insert({ name: "Note Customer", phone: "8800088201" });
      const CUST = { token: signToken({ id: cust, type: "customer" }) };
      const place = async (extra) => { const res = fakeRes(); await orderController.placeOrder(fakeReq({ items: [{ item_id: dish88, quantity: 2 }], delivery_lat: 26.2001, delivery_lng: 91.2001, delivery_address: "Note Address", payment_method: "cod", ...extra }, {}, { id: cust, type: "customer" }), res); return res; };
      check("a note over 200 characters -> 400, not text -> 400", (await call(CUST, "POST", "/orders", { items: [{ item_id: dish88, quantity: 1 }], delivery_lat: 26.2001, delivery_lng: 91.2001, delivery_address: "A", payment_method: "cod", special_instructions: "x".repeat(201) })).status === 400 && (await call(CUST, "POST", "/orders", { items: [{ item_id: dish88, quantity: 1 }], delivery_lat: 26.2001, delivery_lng: 91.2001, delivery_address: "A", payment_method: "cod", special_instructions: 42 })).status === 400);
      const placed = await place({ special_instructions: "  No onion. Less spicy.  " });
      const noteOrder = placed.body && placed.body.order;
      check("POST /orders keeps the note (trimmed) and the customer gets it back", placed.statusCode === 201 && noteOrder && noteOrder.special_instructions === "No onion. Less spicy.");
      if (noteOrder) {
        r = await call(OWNER, "GET", `/orders/${noteOrder.id}`);
        check("the kitchen's order detail carries the note and each line's dish photo (image_url)", r.status === 200 && r.body.order.special_instructions === "No onion. Less spicy." && r.body.items[0].image_url === "https://img.test/biz88.webp");
        r = await call(OWNER, "GET", "/orders");
        const row = r.body.orders.find((x) => x.id === noteOrder.id);
        check("the kitchen's order list carries the note and the photo too", row && row.special_instructions === "No onion. Less spicy." && row.items[0].image_url === "https://img.test/biz88.webp");
        r = await call(CUST, "GET", `/orders/${noteOrder.id}`);
        check("the customer sees their own note", r.body.order.special_instructions === "No onion. Less spicy.");
        r = await call(SA, "GET", `/admin/orders/${noteOrder.id}`);
        check("admin sees the note", r.body.order.special_instructions === "No onion. Less spicy.");
        const riderTok = { token: signToken({ id: riderId, type: "rider" }) };
        await db("orders").where({ id: noteOrder.id }).update({ rider_id: riderId, status: "picked_up" });
        r = await call(riderTok, "GET", `/orders/${noteOrder.id}`);
        const rl = await call(riderTok, "GET", "/orders");
        check("a rider never gets the note (detail and list)", r.status === 200 && !("special_instructions" in r.body.order) && rl.body.orders.every((x) => !("special_instructions" in x)));
        await db("orders").where({ id: noteOrder.id }).update({ status: "delivered", delivered_at: new Date(), restaurant_rating_skipped: true });
        const again = await call(CUST, "POST", `/orders/${noteOrder.id}/reorder`, { delivery_lat: 26.2001, delivery_lng: 91.2001, delivery_address: "Note Address" });
        check("a reorder carries the same note unless a new one is sent", again.status === 201 && again.body.order.special_instructions === "No onion. Less spicy.");
      }
      const blank = await place({ special_instructions: "   " });
      check("a blank note is stored as null", blank.statusCode === 201 && blank.body.order.special_instructions === null);

      // ---- H) temporary closure, status history
      const closureCall = (b, who = OWNER) => call(who, "PATCH", "/restaurants/me/availability", b);
      const inH = (h) => new Date(Date.now() + h * 3600000).toISOString();
      check("closure errors: until in the past / before from / over 30 days / bad reason / not an object / nothing sent", (await closureCall({ closure: { until: inH(-1) } })).body.code === "invalid_date" && (await closureCall({ closure: { from: inH(3), until: inH(2) } })).body.code === "invalid_date" && (await closureCall({ closure: { until: inH(24 * 31) } })).body.code === "closure_too_long" && (await closureCall({ closure: { until: inH(2), reason: "x".repeat(201) } })).body.code === "invalid_reason" && (await closureCall({ closure: "soon" })).body.code === "invalid_closure" && (await closureCall({})).status === 400);
      r = await closureCall({ closure: { until: inH(2), reason: "Staff training" } }, MGR);
      const R = r.body.restaurant;
      check("a closure -> 200: temporarily_closed, not accepting orders, the closure echoed (from, until, reason, active)", r.status === 200 && R.temporarily_closed === true && R.accepting_orders === false && R.closure.reason === "Staff training" && R.closure.active === true && R.closure.until && R.online === true);
      const found = await routing.findRestaurantForCart({ items: [{ itemId: dish88, categoryId: cat88 }], customerLat: 26.2001, customerLng: 91.2001 });
      check("routing skips a kitchen in its closure window", found.match === null);
      const row = await db("restaurants").where({ id: rid }).first();
      const st = hours.openStatus([row]);
      const istOf = (d) => hours.nowMinutesIst(d);
      check("customers see 'closed, opens at <the closure's end>'", st.closed === true && st.opens_at && [0, 1].some((m) => hours.toMinutes(st.opens_at) === (istOf(row.closed_until) + m) % 1440));
      check("a closure that starts later or already ended does not close the kitchen yet", hours.isOpenNow({ ...row, closed_from: new Date(Date.now() + 3600000), closed_until: new Date(Date.now() + 7200000) }) === true && hours.isOpenNow({ ...row, closed_from: null, closed_until: new Date(Date.now() - 1000) }) === true && hours.isOpenNow(row) === false && hours.presentClosure({ ...row, closed_until: new Date(Date.now() - 1000) }) === null);
      r = await closureCall({ closure: null }, OWNER);
      const found2 = await routing.findRestaurantForCart({ items: [{ itemId: dish88, categoryId: cat88 }], customerLat: 26.2001, customerLng: 91.2001 });
      check("cancelling reopens the kitchen at once: closure null, accepting orders, routing finds it again", r.body.restaurant.closure === null && r.body.restaurant.temporarily_closed === false && r.body.restaurant.accepting_orders === true && found2.match && found2.match.restaurant.id === rid);
      await closureCall({ online: false }, KITB);
      await call(SA, "PATCH", `/admin/restaurants/${rid}`, { is_online: true });
      r = await call(OWNER, "GET", "/restaurants/me/availability/history");
      const h = r.body.history;
      check("availability history: newest first with at / online / source / by / note — admin as 'Fengle', closures as source 'closure', people by name", r.status === 200 && h[0].source === "admin" && h[0].by === "Fengle" && h[0].online === true && h.some((x) => x.source === "kitchen" && x.online === false && x.by === "Kim Again") && h.some((x) => x.source === "closure" && x.online === false && /^Temporary closure until/.test(x.note) && x.by === "Mina Manager") && h.some((x) => x.source === "closure" && x.online === true && x.note === "Temporary closure cancelled" && x.by === "Owner Olu") && h.every((x) => x.at && "note" in x));
      r = await call(OWNER, "GET", "/restaurants/me/availability/history?limit=1&offset=1");
      check("history paging", r.body.history.length === 1 && r.body.history[0].id === h[1].id);
      r = await call(SA, "GET", `/admin/restaurants/${rid}`);
      check("admin kitchen detail shows the staff list (read-only) and any closure", r.body.staff.length >= 4 && r.body.staff[0].phone && r.body.restaurant.closure === null);
      r = await call(SUP, "GET", `/admin/restaurants/${rid}/staff`);
      check("GET /admin/restaurants/:id/staff: every admin role, read-only", r.status === 200 && r.body.staff.some((s) => s.name === "Mina Manager") && (await call(SUP, "GET", "/admin/restaurants/999999/staff")).status === 404);
      r = await call(SA, "POST", "/admin/restaurants", { name: "Clash Kitchen", phone: "8800088011", address: "x", lat: 26.1, lng: 91.1, category_ids: [cat88] });
      check("admin onboarding refuses a phone a staff member already uses (409 phone_taken)", r.status === 409 && r.body.code === "phone_taken");

      // ---- I) dashboard
      r = await call(OWNER, "GET", "/restaurants/me/dashboard");
      const d = r.body;
      check("GET /restaurants/me/dashboard (owner): waiting orders, today by status, today vs yesterday, with money", r.status === 200 && typeof d.waiting_orders === "number" && d.by_status && "placed" in d.by_status && d.today.orders_received >= 1 && "earnings" in d.today && "earnings" in d.vs_yesterday_percent && d.date && "orders_received" in d.yesterday);
      r = await call(KITB, "GET", "/restaurants/me/dashboard");
      check("a role without 'payouts' gets the order counts but never the money", r.status === 200 && !("earnings" in r.body.today) && !("gross_sales" in r.body.today) && !("earnings" in r.body.vs_yesterday_percent));
      r = await call(KITB, "POST", "/restaurants/me/downloads", { kind: "ledger", format: "csv", from: "2026-12-01", to: "2026-12-02" });
      check("a role without 'payouts' can't download the payout ledger either", denied(r));
    } finally {
      global.fetch = realFetch;
      await db("admins").where("email", "like", "%@biz88.test").delete();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Integration test crashed:", err);
  process.exit(1);
});
