const db = require("../config/db");
const { haversineDistanceKm } = require("../utils/geo");

/**
 * "Reached Restaurant" / "Reached Customer". We stamp OUR clock, and keep the GPS plus the distance from it to the place, so support can see
 * delays. Recorded once per order and kind; a repeat returns what was stored.
 *
 * RESTAURANT: the rider taps; it never blocks on distance (the client wants manual exceptions): a far or missing fix just marks it `manual`.
 *
 * CUSTOMER (owner's decision 2026-12-06, after a rider ended an order at the wrong place and could not be reached): it is recorded
 * AUTOMATICALLY by the rider's own location pings (autoArriveAtCustomer, called from PATCH /riders/me/location) the moment they are within
 * CUSTOMER_ARRIVAL_RADIUS_M (150 m) of the delivery point with a usable GPS accuracy (<= 100 m). The manual endpoint stays for older apps but
 * only works from inside that radius (409 not_at_customer otherwise), and POST /orders/:id/delivered needs the arrival to exist. Switch:
 * CUSTOMER_ARRIVAL_ENFORCED=false returns to "never blocks" (the admin "mark delivered" override works in both cases).
 */

const KINDS = {
  restaurant: { prefix: "reached_restaurant", statuses: ["accepted"], label: "the restaurant" },
  customer: { prefix: "reached_customer", statuses: ["picked_up", "on_the_way"], label: "the customer" },
};

const radiusMeters = () => {
  const n = Number(process.env.ARRIVAL_RADIUS_M);
  return Number.isFinite(n) && n > 0 ? n : 300;
};
// The customer's drop-off is strict: the rider must really be there.
const customerRadiusMeters = () => {
  const n = Number(process.env.CUSTOMER_ARRIVAL_RADIUS_M);
  return Number.isFinite(n) && n > 0 ? n : 150;
};
const customerEnforced = () => String(process.env.CUSTOMER_ARRIVAL_ENFORCED ?? "true").trim().toLowerCase() !== "false";
const MAX_ACCURACY_M = 100; // a fix reported as less accurate than this proves nothing about where the rider is

/** Validates { lat?, lng?, accuracy_m?, manual? }. Returns { error } or { value }. */
function validate(body) {
  const b = body || {};
  const given = (v) => v !== undefined && v !== null && v !== "";
  const hasLat = given(b.lat), hasLng = given(b.lng);
  if (hasLat !== hasLng) return { error: "Send lat and lng together, or neither" };
  let lat = null, lng = null, accuracy = null;
  if (hasLat) {
    lat = Number(b.lat); lng = Number(b.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return { error: "lat and lng must be real coordinates" };
  }
  if (given(b.accuracy_m)) {
    accuracy = Number(b.accuracy_m);
    if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000) return { error: "accuracy_m must be a number of metres (0 or more)" };
  }
  if (b.manual !== undefined && typeof b.manual !== "boolean") return { error: "manual must be true or false" };
  return { value: { lat, lng, accuracy_m: accuracy, manual: b.manual === true } };
}

function present(row, prefix, kind) {
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  return {
    kind, reached_at: new Date(row[`${prefix}_at`]).toISOString(), lat: num(row[`${prefix}_lat`]), lng: num(row[`${prefix}_lng`]),
    accuracy_m: num(row[`${prefix}_accuracy_m`]), distance_m: num(row[`${prefix}_distance_m`]), manual: Boolean(row[`${prefix}_manual`]),
  };
}

const distanceM = (value, place) => (value.lat !== null && place && place.lat != null
  ? Math.round(haversineDistanceKm(value.lat, value.lng, Number(place.lat), Number(place.lng)) * 1000) : null);

/** Writes the arrival once (a concurrent writer wins quietly). */
async function stamp(order, prefix, kind, value, distance, manual) {
  const changed = await db("orders").where({ id: order.id }).whereNull(`${prefix}_at`).update({
    [`${prefix}_at`]: new Date(), [`${prefix}_lat`]: value.lat, [`${prefix}_lng`]: value.lng, [`${prefix}_accuracy_m`]: value.accuracy_m,
    [`${prefix}_distance_m`]: distance, [`${prefix}_manual`]: manual,
  });
  const fresh = await db("orders").where({ id: order.id }).first();
  return { arrival: present(fresh, prefix, kind), already_recorded: changed === 0 };
}

/**
 * Records the arrival of the order's assigned rider. Returns { arrival, already_recorded } or { status, code?, error } for the caller to send.
 * `order` is the row already checked to belong to this rider.
 */
async function record(order, kind, value) {
  const { prefix, statuses, label } = KINDS[kind];
  if (order[`${prefix}_at`]) return { arrival: present(order, prefix, kind), already_recorded: true };
  if (!statuses.includes(order.status)) {
    return { status: 409, error: `You can only mark arrival at ${label} while the order is ${statuses.join(" or ").replace(/_/g, " ")} (it is ${order.status.replace(/_/g, " ")})` };
  }

  const place = kind === "restaurant"
    ? await db("restaurants").where({ id: order.restaurant_id }).select("lat", "lng").first()
    : { lat: order.delivery_lat, lng: order.delivery_lng };
  const distance = distanceM(value, place);

  if (kind === "customer" && customerEnforced()) {
    const radius = customerRadiusMeters();
    if (distance === null) return { status: 409, code: "location_required", error: "Your location is needed to confirm you reached the customer. Turn on location; this is recorded automatically when you arrive." };
    if (value.accuracy_m !== null && value.accuracy_m > MAX_ACCURACY_M) return { status: 409, code: "location_not_accurate", error: "Your GPS is not accurate enough yet. Wait a moment outside; arrival is recorded automatically." };
    if (distance > radius) return { status: 409, code: "not_at_customer", distance_m: distance, error: `You are ${distance} m from the customer's location. Arrival is recorded automatically when you are within ${radius} m, so move ${Math.max(1, distance - radius)} m closer.` };
    return stamp(order, prefix, kind, value, distance, false);
  }

  const manual = value.manual || value.lat === null || distance === null || distance > radiusMeters();
  return stamp(order, prefix, kind, value, distance, manual);
}

/**
 * Called with every location ping of a rider: stamps "reached customer" on each order they carry (picked_up / on_the_way, not yet arrived)
 * whose drop-off is within CUSTOMER_ARRIVAL_RADIUS_M of the ping, with a usable accuracy. Never throws and never touches an order that is not
 * the rider's. Returns the order ids newly marked.
 */
async function autoArriveAtCustomer(riderId, ping) {
  try {
    if (ping.accuracy_m !== null && ping.accuracy_m !== undefined && ping.accuracy_m > MAX_ACCURACY_M) return [];
    const orders = await db("orders").where({ rider_id: riderId }).whereIn("status", KINDS.customer.statuses).whereNull("reached_customer_at");
    const marked = [];
    for (const order of orders) {
      const distance = distanceM(ping, { lat: order.delivery_lat, lng: order.delivery_lng });
      if (distance === null || distance > customerRadiusMeters()) continue;
      const r = await stamp(order, "reached_customer", "customer", { lat: ping.lat, lng: ping.lng, accuracy_m: ping.accuracy_m ?? null }, distance, false);
      if (!r.already_recorded) marked.push(order.id);
    }
    return marked;
  } catch (err) {
    console.error("[arrival] automatic arrival check failed:", err.message);
    return [];
  }
}

/** What a requester may see of the arrival fields on an order read (the GPS detail is admin-only and stripped everywhere else). */
function visibleTo(row, type) {
  if (type === "rider") return { reached_restaurant_at: row.reached_restaurant_at || null, reached_customer_at: row.reached_customer_at || null };
  if (type === "restaurant") return { rider_arrived_at: row.reached_restaurant_at || null };
  return {};
}

module.exports = { KINDS, validate, record, autoArriveAtCustomer, visibleTo, radiusMeters, customerRadiusMeters, customerEnforced };
