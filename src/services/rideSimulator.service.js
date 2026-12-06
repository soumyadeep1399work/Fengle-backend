// STAGING-ONLY ride simulator (behind /dev/orders/:id/ride, which needs the X-Dev-Key). It moves an order's assigned rider along the road from the
// kitchen to the customer (or, before pickup, from where the rider is to the kitchen) by writing a position ping every few seconds through the
// REAL PATCH /riders/me/location handler, so the stored fields, the out-of-order rule and the dispatch side effects are exactly what the Rider app
// causes. Nothing about the tracking endpoint changes: it simply reads these positions.
//
//   to_pickup   order `accepted`, rider assigned: from the rider's last position to the kitchen (the customer sees no position yet, only the phase
//               and ETA; at <= 100 m from the kitchen the phase becomes "at_pickup")
//   to_customer order `picked_up` / `on_the_way`: from the kitchen to the delivery address (the customer sees the moving rider and the route line)
//
// It stops by itself at the destination (the last ping lands exactly on it), when the order leaves the expected status (delivered, cancelled,
// picked up...), when the rider changes, after MAX_RUN_MS, or on request. A second start for the same order is a no-op unless restart=true.
// While a ride runs, real pings from that rider's phone are ignored (utils/simulatedRiders), otherwise the phone would drag the dot back.
//
// REFUSES TO RUN unless APP_ENV=staging. The live server never sets that, and dev routes are not mounted there either.
const db = require("../config/db");
const appEnv = require("../utils/appEnv");
const routeDistance = require("./routeDistance.service");
const polyline = require("../utils/polyline");
const simulatedRiders = require("../utils/simulatedRiders");

const DEFAULT_SPEED_KMH = 25;
const DEFAULT_INTERVAL_MS = 3000;
const MAX_RUN_MS = 3 * 60 * 60 * 1000;
const PICKUP_STATUSES = ["accepted"];
const CARRIED_STATUSES = ["picked_up", "on_the_way"];

const runs = new Map(); // order id -> run state (kept after it ends, so status can say why it stopped)

class SimError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}

const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;
const km = (a, b) => routeDistance.straightKm(a, b);
const round7 = (n) => Number(n.toFixed(7));

/** Compass bearing 0-360 from a to b. */
function bearing(a, b) {
  const y = Math.sin(toRad(b.lng - a.lng)) * Math.cos(toRad(b.lat));
  const x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lng - a.lng));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function requireStaging() {
  if (!appEnv.isStaging()) throw new SimError("The ride simulator only runs on the staging server (APP_ENV=staging)", 403);
}

function num(v, name, { min, max, fallback }) {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new SimError(`${name} must be a number between ${min} and ${max}`, 400);
  return n;
}

/** Points along the way (with cumulative metres) from `from` to `to`: the Google road path when there is a key and an answer, else a straight line. */
async function buildPath(from, to) {
  let source = "straight";
  let points = [from, to];
  const road = await routeDistance.fetchPath(from, to); // null without a key / on any failure; never throws
  if (road && road.polyline) {
    const decoded = polyline.decode(road.polyline);
    if (decoded.length >= 2) { points = [from, ...decoded, to]; source = "road"; }
  }
  const cum = [0];
  for (let i = 1; i < points.length; i++) cum.push(cum[i - 1] + km(points[i - 1], points[i]) * 1000);
  return { points, cum, total_m: cum[cum.length - 1], source };
}

/** Position and heading at `d` metres along the path; `state.cursor` only moves forward, so the scan is cheap. */
function pointAt(path, d, state) {
  const { points, cum, total_m } = path;
  const at = Math.max(0, Math.min(d, total_m));
  let i = state.cursor;
  while (i + 1 < cum.length - 1 && cum[i + 1] <= at) i++;
  state.cursor = i;
  const a = points[i], b = points[i + 1];
  const seg = cum[i + 1] - cum[i];
  const t = seg > 0 ? (at - cum[i]) / seg : 0;
  const pos = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
  // heading of the segment we are on; a zero-length segment looks one further ahead
  let j = i;
  while (j + 1 < points.length - 1 && km(points[j], points[j + 1]) === 0) j++;
  const heading = km(points[j], points[j + 1]) === 0 ? state.heading : bearing(points[j], points[j + 1]);
  return { pos, heading };
}

/** One position ping through the real rider handler. */
async function ping(state, pos, heading) {
  const riderController = require("../controllers/rider.controller"); // lazy: the controller is big and this module is staging-only
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(p) { this.body = p; return this; } };
  await riderController.updateLocation({
    body: { lat: round7(pos.lat), lng: round7(pos.lng), heading: Math.round(heading * 10) / 10, speed: Number((state.speed_kmh / 3.6).toFixed(2)), accuracy: 5, recorded_at: Date.now() },
    auth: { id: state.rider_id, type: "rider" },
    simulated: true,
  }, res);
  state.pings += 1;
  state.last_ping_at = new Date().toISOString();
}

function finish(state, reason) {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.running = false;
  state.stopped_reason = reason;
  state.stopped_at = new Date().toISOString();
  simulatedRiders.delete(state.rider_id);
}

function present(state) {
  const total = state.path ? state.path.total_m : 0;
  return {
    order_id: state.order_id, rider_id: state.rider_id, phase: state.phase, running: state.running,
    speed_kmh: state.speed_kmh, interval_ms: state.interval_ms, route_source: state.path ? state.path.source : null,
    total_km: Number((total / 1000).toFixed(2)), remaining_km: Number((Math.max(0, total - state.distance_m) / 1000).toFixed(2)),
    progress_percent: total > 0 ? Math.min(100, Math.round((state.distance_m / total) * 100)) : 100,
    pings: state.pings, started_at: state.started_at, last_ping_at: state.last_ping_at,
    stopped_reason: state.stopped_reason, stopped_at: state.stopped_at,
  };
}

async function tick(state) {
  if (!state.running) return;
  try {
    const order = await db("orders").where({ id: state.order_id }).first("status", "rider_id");
    const expected = state.phase === "to_pickup" ? PICKUP_STATUSES : CARRIED_STATUSES;
    if (!order) return finish(state, "order_gone");
    if (order.rider_id !== state.rider_id) return finish(state, "rider_changed");
    if (!expected.includes(order.status)) return finish(state, `order_is_${order.status}`);
    if (Date.now() - state.started_ms > MAX_RUN_MS) return finish(state, "time_limit");

    const { pos, heading } = pointAt(state.path, state.distance_m, state);
    state.heading = heading;
    await ping(state, pos, heading);

    if (state.distance_m >= state.path.total_m) return finish(state, "arrived");
    state.distance_m = Math.min(state.path.total_m, state.distance_m + (state.speed_kmh / 3.6) * (state.interval_ms / 1000));
  } catch (err) {
    console.error("[ride-sim] tick failed for order", state.order_id, err.message);
    return finish(state, `error: ${err.message}`);
  }
  if (state.running) {
    state.timer = setTimeout(() => tick(state), state.interval_ms);
    if (state.timer.unref) state.timer.unref();
  }
}

/**
 * Start (or report) a simulated ride for an order.
 * opts: { speed_kmh = 25, interval_ms = 3000, last_km, restart }
 *   last_km  start with only this many km left (a quick way to reach "arrived" without riding the whole route)
 *   restart  stop a ride that is already running for this order and begin again (otherwise a second start changes nothing)
 */
async function start(orderId, opts = {}) {
  requireStaging();
  const id = Number(orderId);
  if (!Number.isInteger(id) || id <= 0) throw new SimError("Order id must be a number", 400);
  const speed = num(opts.speed_kmh, "speed_kmh", { min: 1, max: 300, fallback: DEFAULT_SPEED_KMH });
  const interval = num(opts.interval_ms, "interval_ms", { min: 500, max: 10000, fallback: DEFAULT_INTERVAL_MS });
  const lastKm = num(opts.last_km, "last_km", { min: 0.01, max: 1000, fallback: null });
  const restart = ["1", "true", "yes"].includes(String(opts.restart).toLowerCase());

  const existing = runs.get(id);
  if (existing && existing.running) {
    if (!restart) return { ...present(existing), already_running: true };
    finish(existing, "restarted");
  }

  const order = await db("orders").where({ id }).first();
  if (!order) throw new SimError(`Order ${id} not found`, 404);
  if (!order.rider_id) throw new SimError("This order has no rider yet: accept it and let a rider be assigned first");
  let phase;
  if (PICKUP_STATUSES.includes(order.status)) phase = "to_pickup";
  else if (CARRIED_STATUSES.includes(order.status)) phase = "to_customer";
  else throw new SimError(`Order is '${order.status}'. The rider must be heading to the kitchen (status accepted) or carrying it (picked_up / on_the_way)`);

  // one simulated ride per rider at a time
  for (const other of runs.values()) {
    if (other.running && other.rider_id === order.rider_id && other.order_id !== id) throw new SimError(`Rider ${order.rider_id} is already being simulated for order ${other.order_id}: stop that one first`);
  }

  const kitchen = await db("restaurants").where({ id: order.restaurant_id }).first("lat", "lng");
  if (!kitchen || kitchen.lat == null || kitchen.lng == null) throw new SimError("The kitchen has no coordinates");
  const kitchenPoint = { lat: Number(kitchen.lat), lng: Number(kitchen.lng) };
  const customerPoint = { lat: Number(order.delivery_lat), lng: Number(order.delivery_lng) };
  let from, to;
  if (phase === "to_customer") { from = kitchenPoint; to = customerPoint; }
  else {
    const rider = await db("riders").where({ id: order.rider_id }).first("last_known_lat", "last_known_lng");
    if (!rider || rider.last_known_lat == null || rider.last_known_lng == null) throw new SimError("The rider has no known position yet: open the Rider app and go online once, then start again");
    from = { lat: Number(rider.last_known_lat), lng: Number(rider.last_known_lng) };
    to = kitchenPoint;
  }

  const path = await buildPath(from, to);
  const state = {
    order_id: id, rider_id: order.rider_id, phase, speed_kmh: speed, interval_ms: interval, path,
    distance_m: lastKm ? Math.max(0, path.total_m - lastKm * 1000) : 0, cursor: 0, heading: bearing(from, to),
    pings: 0, started_at: new Date().toISOString(), started_ms: Date.now(), last_ping_at: null, stopped_reason: null, stopped_at: null, running: true, timer: null,
  };
  runs.set(id, state);
  simulatedRiders.add(state.rider_id);
  await tick(state); // the first ping goes out now; the rest follow every interval
  return present(state);
}

/** Stop a ride. Safe when nothing is running. */
function stop(orderId) {
  requireStaging();
  const state = runs.get(Number(orderId));
  if (!state) return { order_id: Number(orderId), running: false, stopped: false };
  const was = state.running;
  if (was) finish(state, "stopped");
  return { ...present(state), stopped: was };
}

function status(orderId) {
  requireStaging();
  const state = runs.get(Number(orderId));
  return state ? present(state) : { order_id: Number(orderId), running: false };
}

/** For tests: forget everything (stops all timers). */
function _reset() {
  for (const s of runs.values()) if (s.running) finish(s, "reset");
  runs.clear();
  simulatedRiders.clear();
}

module.exports = { start, stop, status, SimError, _reset, DEFAULT_SPEED_KMH, DEFAULT_INTERVAL_MS };
