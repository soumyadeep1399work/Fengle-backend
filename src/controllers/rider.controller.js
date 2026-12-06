const db = require("../config/db");
const riderPay = require("../services/riderPay.service");
const riderBank = require("../services/riderBank.service");
const { CURRENT_AGREEMENT_VERSION, agreementRequired } = require("../utils/agreement");
const storage = require("../services/storage.service");
const partnerDocuments = require("../services/partnerDocuments.service");
const riderDispatch = require("../services/riderDispatch.service");
const riderArrival = require("../services/riderArrival.service");
const customerDetails = require("../services/customerDetails.service");
const { stripInternalOrderFields } = require("../utils/orderPrivacy");
const simulatedRiders = require("../utils/simulatedRiders");

const VEHICLE_TYPES = ["bike", "scooter", "bicycle", "car"];

/**
 * GET /riders/me/rate — the live settlement rate, so a client-side earnings
 * estimate (there's no per-delivery earnings endpoint yet) never silently
 * drifts from what settleRider() actually pays once these placeholders are
 * confirmed with the client and the env vars change.
 */
async function getMyRate(req, res) {
  // The simple numbers while the admin-managed rider rules are the simple shape; otherwise just the explanation
  // (the real figure for an order is estimated_rider_payout on the order).
  const c = await riderPay.simpleConfig();
  if (!c) return res.json({ simple: false, formula: riderPay.FORMULA });
  // rate_per_km / min_earning_per_delivery are the original keys (older Rider app builds read them);
  // base_payout and incentive_per_delivery are new. The formula is on riderPay.FORMULA.
  res.json({ simple: true,
    rate_per_km: c.per_km_rate, min_earning_per_delivery: c.min_payout,
    base_payout: c.base_payout, incentive_per_delivery: c.incentive_per_delivery,
    tier_km: c.tier_km, per_km_rate_after_tier: c.per_km_rate_after_tier, // null = a single rate
    formula: riderPay.FORMULA,
  });
}

/**
 * GET /riders/me — profile + status + wallet balance in one shot, mirroring
 * GET /restaurants/me. The onboarding flow collects name/vehicle in a step
 * AFTER the OTP verify that creates the account (which only ever gets a
 * name, and only if passed on that first verify) — this is what the app
 * reads back to know whether that step still needs doing (name === null).
 */
async function getMyProfile(req, res) {
  const rider = await db("riders").where({ id: req.auth.id }).first();
  if (!rider) return res.status(404).json({ error: "Rider not found" });
  res.json({
    rider: {
      id: rider.id,
      name: rider.name,
      phone: rider.phone,
      vehicle_type: rider.vehicle_type,
      vehicle_number: rider.vehicle_number,
      status: rider.status,
      wallet_balance: Number(rider.wallet_balance),
      agreementRequired: agreementRequired(rider),
      verificationStatus: rider.verification_status,
      verificationDeniedReason: rider.verification_denied_reason,
      documents: (await partnerDocuments.summariesFor("rider", [rider.id])).get(rider.id),
      documentsPortalUrl: partnerDocuments.PORTAL_URL,
      // The payout account, masked: the app only ever gets the last 4 digits back.
      bank_account: riderBank.presentMasked(await riderBank.getRow(db, rider.id)),
    },
  });
}

/**
 * PUT /riders/me/bank-account { account_holder_name, account_number, ifsc, bank_name?, upi_id? } -> 200 { rider } (the GET /riders/me
 * shape, with the masked bank_account). The whole form is sent each time. 400 { error } with a readable message on bad input; 503
 * bank_details_unavailable if the server has no encryption key (nothing is stored in plaintext). Behind the verification gate.
 */
async function putBankAccount(req, res) {
  const v = riderBank.validateInput(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    await riderBank.saveForRider(req.auth.id, v.value);
  } catch (err) {
    if (err instanceof riderBank.BankError) return res.status(err.status).json({ error: err.message, code: err.code });
    throw err;
  }
  return getMyProfile(req, res);
}

/**
 * POST /riders/me/accept-agreement — same contract as the restaurant
 * counterpart (POST /restaurants/me/accept-agreement): multipart field
 * `selfie` + `agreement_version` (409 on mismatch), server clock only.
 */
async function acceptRiderAgreement(req, res) {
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
  const current = await db("riders").where({ id: req.auth.id }).select("verification_status").first();
  const stillApproved = current && current.verification_status === "approved";
  await db("riders").where({ id: req.auth.id }).update({
    agreement_accepted_at: acceptedAt,
    agreement_version: version,
    agreement_selfie_path: selfiePath,
    // Same rule as restaurants: a new/re-taken selfie awaits review; a bumped-version
    // re-accept by an already-approved rider stays approved.
    ...(stillApproved ? {} : { verification_status: "pending", verification_denied_reason: null }),
  });

  res.json({ agreementAcceptedAt: acceptedAt.toISOString(), verificationStatus: stillApproved ? "approved" : "pending" });
}

/**
 * PATCH /riders/me
 * body: any of { name, vehicle_type, vehicle_number }
 * Fills in what the self-serve OTP signup never collects — the onboarding
 * step right after first verify. Phone isn't editable (it's the login
 * identity, same rule as PATCH /profile/me for customers).
 */
async function updateMyProfile(req, res) {
  const { name, vehicle_type, vehicle_number } = req.body || {};
  const updates = {};

  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 120) {
      return res.status(400).json({ error: "name must be a non-empty string of at most 120 characters" });
    }
    updates.name = name.trim();
  }
  if (vehicle_type !== undefined) {
    if (vehicle_type !== null && !VEHICLE_TYPES.includes(vehicle_type)) {
      return res.status(400).json({ error: `vehicle_type must be one of: ${VEHICLE_TYPES.join(", ")}` });
    }
    updates.vehicle_type = vehicle_type;
  }
  if (vehicle_number !== undefined) {
    if (vehicle_number !== null && (typeof vehicle_number !== "string" || vehicle_number.trim().length > 30)) {
      return res.status(400).json({ error: "vehicle_number must be a string of at most 30 characters" });
    }
    updates.vehicle_number = vehicle_number === null ? null : vehicle_number.trim();
  }

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: "Send at least one of: name, vehicle_type, vehicle_number" });
  }

  await db("riders").where({ id: req.auth.id }).update(updates);
  return getMyProfile(req, res);
}

/**
 * PATCH /riders/me/availability
 * body: { status: 'active' | 'inactive' }
 * The online/offline toggle from the Rider Portal design.
 */
async function setAvailability(req, res) {
  const { status } = req.body;
  if (!["active", "inactive"].includes(status)) {
    return res.status(400).json({ error: "status must be 'active' or 'inactive'" });
  }
  await db("riders").where({ id: req.auth.id }).update({ status });
  // Going online: hand this rider the longest-waiting accepted order right away (the app polls GET /orders and sees it).
  if (status === "active") await riderDispatch.assignWaitingOrdersSafe();
  res.json({ message: `Rider marked ${status}` });
}

// A ping may trigger the waiting-order dispatch at most this often per rider (the 30 s dispatch tick and the delivery events cover the rest).
const PING_DISPATCH_GAP_MS = 15 * 1000;
const lastPingDispatch = new Map(); // rider id -> ms
// An older device timestamp is ignored only while the newer one is recent, so a phone whose clock jumped back is not stuck forever.
const OUT_OF_ORDER_WINDOW_MS = 2 * 60 * 1000;

/** The optional ping fields. Anything unusable (Android reports heading -1 when unknown) becomes null; it never fails the ping. */
function parsePingExtras(body, now) {
  const heading = Number(body.heading);
  const rawTime = body.recorded_at;
  let recordedAt = null;
  if (rawTime !== undefined && rawTime !== null && rawTime !== "") {
    const t = new Date(typeof rawTime === "number" || /^\d+$/.test(String(rawTime)) ? Number(rawTime) : rawTime).getTime();
    if (Number.isFinite(t)) recordedAt = new Date(Math.min(t, now + 60 * 1000)); // a fast phone clock can't run ahead by more than a minute
  }
  return { heading: body.heading !== null && body.heading !== undefined && body.heading !== "" && Number.isFinite(heading) && heading >= 0 && heading <= 360 ? heading : null, recordedAt };
}

/**
 * PATCH /riders/me/location
 * body: { lat, lng, heading?, speed?, accuracy?, recorded_at? }   (older apps send only lat/lng)
 * The rider app pings while it has a delivery (every few seconds for the customer's live map) and when it is open. Stores the position, when
 * the server received it (its age on the map), the device time (a ping that arrives out of order is ignored) and the heading. speed and
 * accuracy are accepted and not stored.
 */
async function updateLocation(req, res) {
  const body = req.body || {};
  if (body.lat == null || body.lng == null) {
    return res.status(400).json({ error: "lat and lng are required" });
  }
  const lat = Number(body.lat), lng = Number(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: "lat and lng must be real coordinates" });
  }
  // Staging only in practice: while the ride simulator drives this rider, the phone's own pings are ignored (the set is empty on the live server).
  if (!req.simulated && simulatedRiders.has(req.auth.id)) return res.json({ message: "Location updated", ignored: true });
  const now = Date.now();
  const { heading, recordedAt } = parsePingExtras(body, now);
  const rider = await db("riders").where({ id: req.auth.id }).first("status", "last_known_lat", "last_location_at", "last_location_recorded_at");
  if (recordedAt && rider && rider.last_location_recorded_at && recordedAt < new Date(rider.last_location_recorded_at)
    && rider.last_location_at && now - new Date(rider.last_location_at).getTime() < OUT_OF_ORDER_WINDOW_MS) {
    return res.json({ message: "Location updated", ignored: true }); // a newer position is already stored
  }
  await db("riders").where({ id: req.auth.id }).update({
    last_known_lat: lat, last_known_lng: lng, last_location_at: new Date(now), last_location_recorded_at: recordedAt || new Date(now), last_location_heading: heading,
  });
  // Arrival at the customer is recorded here, from the rider's own position: the order's "reached customer" is never a button the rider can press anywhere.
  await riderArrival.autoArriveAtCustomer(req.auth.id, { lat, lng, accuracy_m: body.accuracy !== undefined && body.accuracy !== null && body.accuracy !== "" && Number.isFinite(Number(body.accuracy)) ? Number(body.accuracy) : null });
  // A rider who was online without a known position only becomes assignable now; and a waiting order may be nearer to this ping.
  // Not on every ping: a rider with a delivery cannot be given another, and a free one at most once per PING_DISPATCH_GAP_MS.
  if (rider && rider.status === "active") {
    const firstFix = rider.last_known_lat == null;
    if (firstFix || now - (lastPingDispatch.get(req.auth.id) || 0) >= PING_DISPATCH_GAP_MS) {
      const busy = await db("orders").where({ rider_id: req.auth.id }).whereIn("status", riderDispatch.BUSY_STATUSES).first("id");
      if (!busy) {
        lastPingDispatch.set(req.auth.id, now);
        await riderDispatch.assignWaitingOrdersSafe();
      }
    }
  }
  res.json({ message: "Location updated" });
}

/**
 * GET /riders/me/orders — currently assigned active deliveries. Bare order
 * rows (no items) — for the pickup/dropoff screens the shared GET /orders/:id
 * has both items and the pickup-kitchen contact below; this is a lighter list.
 */
async function getMyAssignedOrders(req, res) {
  const orders = await db("orders")
    .join("restaurants", "restaurants.id", "orders.restaurant_id")
    .where("orders.rider_id", req.auth.id)
    .whereIn("orders.status", ["accepted", "picked_up", "on_the_way"])
    .orderBy("orders.created_at", "desc")
    .select(
      "orders.*",
      "restaurants.name as restaurant_name", "restaurants.address as restaurant_address",
      "restaurants.lat as restaurant_lat", "restaurants.lng as restaurant_lng"
    );
  // The same privacy as every other order read: no internal settlement fields and never the delivery code, and the customer's details only
  // once the order is picked up (customerDetails.forRider: before that, the area only).
  const customerIds = [...new Set(orders.map((o) => o.customer_id))];
  const customers = customerIds.length ? await db("users").whereIn("id", customerIds).select("id", "name", "phone") : [];
  const customerById = Object.fromEntries(customers.map((c) => [c.id, c]));
  res.json({
    orders: orders.map((o) => {
      const { delivery_otp, ...visible } = stripInternalOrderFields(o);
      return { ...visible, ...riderArrival.visibleTo(o, "rider"), ...customerDetails.forRider(o, customerById[o.customer_id]) };
    }),
  });
}

module.exports = { getMyProfile, putBankAccount, updateMyProfile, getMyRate, setAvailability, updateLocation, getMyAssignedOrders, acceptRiderAgreement };
