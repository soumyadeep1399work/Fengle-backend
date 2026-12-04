const db = require("../config/db");
const routeDistance = require("./routeDistance.service");
const polyline = require("../utils/polyline");
const categoryService = require("./category.service");

/**
 * Live delivery tracking for the CUSTOMER (GET /orders/:id/tracking, Phase 2). The customer sees their rider's exact position FROM PICKUP until
 * delivery (owner's decision 2026-12-04, replacing "from acceptance": before pickup the app shows an animation, so a waiting rider never
 * reveals the kitchen). Never returned: the kitchen's name or coordinates, any position, route or distance before pickup; the road route is
 * only ever rider -> the customer's own address.
 *
 * Privacy limits on the position:
 *   - only while this order is accepted / picked_up / on_the_way, only the rider assigned to THIS order;
 *   - admin reassign can give one rider two active orders, so the position is withheld from an order while the rider is carrying a DIFFERENT
 *     one first (an order not yet picked up while another is being delivered, or the later-picked-up of two being carried);
 *   - a position older than LOCATION_STALE_S is not shown.
 *
 * Cost control: a poll never means a Google call. The route is fetched lazily (first poll after pickup), kept per order, refetched only when the
 * rider is more than OFF_ROUTE_M off it or it is ROUTE_MAX_AGE_MS old, at most once per ROUTE_MIN_GAP_MS and ROUTE_MAX_FETCHES times per
 * order. No key or any failure: route null and straight-line estimates. Nothing here ever fails a poll because of Google.
 */
const POLL_AFTER_MS = 3000;
const AT_PICKUP_M = 100;
const OFF_ROUTE_M = 100;
const ROUTE_MAX_AGE_MS = 3 * 60 * 1000;
const ROUTE_MIN_GAP_MS = 30 * 1000;
const ROUTE_MAX_FETCHES = 20;
const LOCATION_STALE_S = 10 * 60;
const DELAY_MARGIN_MS = 5 * 60 * 1000;
const ACTIVE = ["accepted", "picked_up", "on_the_way"];
const CARRIED = ["picked_up", "on_the_way"];

const num = (v) => (v === null || v === undefined ? null : Number(v));
const ms = (v) => (v ? new Date(v).getTime() : null);
const travelMinutes = (km) => routeDistance.minutesFor(km * routeDistance.fallbackFactor()); // road-ish estimate at the usual urban speed

/** Preparation minutes for an order: the slowest of its categories, each at the middle of its min-max range (defaults when unset). */
async function prepMinutes(orderId) {
  const rows = await db("order_items as oi")
    .join("categories as c", "c.id", "oi.category_id")
    .where({ "oi.order_id": orderId, "oi.status": "confirmed" })
    .select("c.prep_time_min_minutes as min", "c.prep_time_max_minutes as max");
  const each = rows.map((r) => (r.min != null && r.max != null ? (Number(r.min) + Number(r.max)) / 2 : (categoryService.DEFAULT_PREP_MIN_MINUTES + categoryService.DEFAULT_PREP_MAX_MINUTES) / 2));
  return each.length ? Math.max(...each) : (categoryService.DEFAULT_PREP_MIN_MINUTES + categoryService.DEFAULT_PREP_MAX_MINUTES) / 2;
}

/** True when this order's customer must not see the rider's position because the rider is busy delivering another order first. */
async function hiddenByAnotherOrder(order) {
  const others = await db("orders").where({ rider_id: order.rider_id }).whereIn("status", CARRIED).whereNot({ id: order.id }).select("id", "picked_up_at");
  if (others.length === 0) return false;
  if (!CARRIED.includes(order.status)) return true; // not picked up yet, while the rider is delivering another one
  const mine = ms(order.picked_up_at) || 0;
  return others.some((o) => (ms(o.picked_up_at) || 0) < mine || ((ms(o.picked_up_at) || 0) === mine && o.id < order.id)); // the one picked up first is delivered first
}

/** { lat, lng, heading, age_seconds } or null (never pinged since the timestamps exist, or too old). */
function positionOf(rider, now) {
  if (!rider || rider.last_known_lat == null || rider.last_known_lng == null || !rider.last_location_at) return null;
  const age = Math.max(0, Math.round((now - ms(rider.last_location_at)) / 1000));
  if (age > LOCATION_STALE_S) return null;
  return { lat: Number(rider.last_known_lat), lng: Number(rider.last_known_lng), heading: num(rider.last_location_heading), age_seconds: age };
}

const inFlight = new Set(); // order ids with a Routes call running (one at a time per order)

/** The stored route, refreshed from Google first when the rules allow and it is needed. `row` = the order_tracking row. */
async function currentRoute(order, row, position, now) {
  let route = row.route_polyline ? row : null;
  let where = route ? polyline.locate(polyline.decode(route.route_polyline), position) : null;
  const needed = !route || (where && where.off_m > OFF_ROUTE_M) || now - ms(route.route_fetched_at) >= ROUTE_MAX_AGE_MS;
  const allowed = routeDistance.hasKey() && row.route_attempts < ROUTE_MAX_FETCHES && (!row.route_attempted_at || now - ms(row.route_attempted_at) >= ROUTE_MIN_GAP_MS) && !inFlight.has(order.id);
  if (needed && allowed) {
    inFlight.add(order.id);
    try {
      // Claim the attempt first (conditional on the counter), so two polls racing never both pay for a call.
      const claimed = await db("order_tracking").where({ order_id: order.id, route_attempts: row.route_attempts })
        .update({ route_attempted_at: new Date(now), route_attempts: row.route_attempts + 1 });
      if (claimed) {
        const fresh = await routeDistance.fetchPath(position, { lat: order.delivery_lat, lng: order.delivery_lng });
        if (fresh) {
          const update = { route_polyline: fresh.polyline, route_distance_m: fresh.distance_m, route_duration_s: fresh.duration_s, route_fetched_at: new Date(now) };
          await db("order_tracking").where({ order_id: order.id }).update(update);
          route = { ...row, ...update };
          where = polyline.locate(polyline.decode(route.route_polyline), position);
        }
      }
    } catch (err) {
      console.error("[tracking] route refresh failed for order", order.id, err.message);
    } finally {
      inFlight.delete(order.id);
    }
  }
  return { route, where };
}

async function trackingRow(orderId) {
  await db("order_tracking").insert({ order_id: orderId }).onConflict("order_id").ignore();
  return db("order_tracking").where({ order_id: orderId }).first();
}

/** The response body of GET /orders/:id/tracking for an order row already checked to belong to the customer asking. */
async function snapshot(order, now = Date.now()) {
  const destination = { lat: Number(order.delivery_lat), lng: Number(order.delivery_lng) };
  const base = { status: order.status, destination, poll_after_ms: POLL_AFTER_MS };
  if (order.status === "delivered" || order.status === "cancelled") {
    return { ...base, phase: "ended", rider: null, route: null, distance_km: null, eta_minutes: null, delayed: false };
  }

  const carried = CARRIED.includes(order.status);
  const riderRow = ACTIVE.includes(order.status) && order.rider_id
    ? await db("riders").where({ id: order.rider_id }).first("name", "phone", "last_known_lat", "last_known_lng", "last_location_at", "last_location_heading")
    : null;
  const hidden = riderRow ? await hiddenByAnotherOrder(order) : false;
  const position = riderRow && !hidden ? positionOf(riderRow, now) : null;
  const kitchen = await db("restaurants").where({ id: order.restaurant_id }).first("lat", "lng"); // used for estimates only, never returned
  const kitchenKm = position && kitchen ? routeDistance.straightKm(position, kitchen) : null;
  const atKitchen = Boolean(order.reached_restaurant_at) || (kitchenKm !== null && kitchenKm * 1000 <= AT_PICKUP_M);

  let phase;
  if (order.status === "placed") phase = "placed";
  else if (order.status === "accepted") phase = !riderRow ? "finding_rider" : atKitchen ? "at_pickup" : "to_pickup";
  else phase = order.reached_customer_at ? "arrived" : "to_customer";

  const row = await trackingRow(order.id);
  let route = null;
  let distanceKm = null;
  let eta;

  if (carried) {
    let where = null;
    let stored = row.route_polyline ? row : null;
    if (position && phase === "to_customer") ({ route: stored, where } = await currentRoute(order, row, position, now));
    else if (position && stored) where = polyline.locate(polyline.decode(stored.route_polyline), position);
    if (position && stored) route = { polyline: stored.route_polyline };

    if (position) {
      const straight = routeDistance.straightKm(position, destination);
      distanceKm = where ? (where.remaining_m + where.off_m) / 1000 : straight;
      if (where && stored.route_duration_s != null && where.total_m > 0) eta = (stored.route_duration_s / 60) * Math.min(1, where.remaining_m / where.total_m) + (where.off_m > OFF_ROUTE_M ? travelMinutes(where.off_m / 1000) : 0);
      else eta = travelMinutes(straight);
    } else {
      // No position to measure from: the one-time pickup estimate, counted down.
      const total = order.eta_minutes != null ? Number(order.eta_minutes) : travelMinutes(kitchen ? routeDistance.straightKm(kitchen, destination) : 0);
      eta = total - (order.picked_up_at ? (now - ms(order.picked_up_at)) / 60000 : 0);
    }
    if (phase === "arrived") eta = 1;
  } else {
    // Before pickup the customer gets no position and no distance (an animation is shown instead, and a waiting rider must not show where
    // the kitchen is). The position is still used here for the phase and the ETA only.
    const prep = await prepMinutes(order.id);
    const startedAt = order.status === "accepted" ? ms(order.preparation_started_at) || ms(order.accepted_at) : null;
    const prepLeft = order.ready_at ? 0 : Math.max(0, prep - (startedAt ? (now - startedAt) / 60000 : 0));
    const toKitchen = atKitchen || kitchenKm === null ? 0 : travelMinutes(kitchenKm);
    const drop = kitchen ? await routeDistance.ensureForOrder(order, kitchen) : null;
    const dropMin = drop ? (drop.duration_min != null ? Number(drop.duration_min) : travelMinutes(drop.distance_km)) : 0;
    eta = Math.max(prepLeft, toKitchen) + dropMin;
  }
  const etaMinutes = Math.max(1, Math.ceil(eta - 1e-9));

  // "delayed": the arrival now predicted is more than 5 minutes later than the first estimate this order was given (first read once accepted).
  let delayed = false;
  if (order.status !== "placed") {
    const predicted = now + etaMinutes * 60000;
    let first = ms(row.first_arrival_at);
    if (first === null) {
      await db("order_tracking").where({ order_id: order.id }).whereNull("first_arrival_at").update({ first_arrival_at: new Date(predicted) });
      first = predicted;
    }
    delayed = phase !== "arrived" && predicted - first > DELAY_MARGIN_MS;
  }

  return {
    ...base,
    phase,
    rider: riderRow ? { name: riderRow.name, phone: riderRow.phone, location: carried ? position : null } : null,
    route,
    distance_km: distanceKm === null ? null : Number(distanceKm.toFixed(2)),
    eta_minutes: etaMinutes,
    delayed,
  };
}

module.exports = {
  snapshot, positionOf, POLL_AFTER_MS, AT_PICKUP_M, OFF_ROUTE_M, ROUTE_MAX_AGE_MS, ROUTE_MIN_GAP_MS, ROUTE_MAX_FETCHES, LOCATION_STALE_S, DELAY_MARGIN_MS,
};
