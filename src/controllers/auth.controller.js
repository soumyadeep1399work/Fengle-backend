const bcrypt = require("bcrypt");
const db = require("../config/db");
const { verifyOtpHash, MAX_ATTEMPTS } = require("../utils/otp");
const { issueOtp } = require("../services/otpDelivery.service");
const { signToken } = require("../utils/jwt");
const staffService = require("../services/restaurantStaff.service");
const { permissionsFor } = require("../utils/staffRoles");

// Maps an OTP "purpose" to the table we look up / create the user record in.
const PURPOSE_TABLE = {
  login: "users",           // customer
  signup: "users",          // customer
  restaurant_login: "restaurants",
  rider_login: "riders",
};

const RESTAURANT_NOT_REGISTERED = "This number is not registered as a partner restaurant. Please contact admin for onboarding.";
const NO_PARTNER_ACCOUNT = "No partner account uses this number. Sign up in the Fengle Rider app first, or contact Fengle.";
const ACCOUNT_SUSPENDED = "Your account has been suspended. Contact support.";
const STAFF_SWITCHED_OFF = "Your staff account has been switched off. Ask the kitchen owner.";

/**
 * POST /auth/otp/request
 * body: { phone, purpose, existing_only? }
 *
 * A number that can't log in gets no SMS (saves the cost and the confusing wait for a code that never works):
 *  - restaurant_login: no restaurants row -> 404, a suspended kitchen -> 403.
 *  - rider_login: riders are self-serve (the first OTP creates the account), so an unknown number is still sent a
 *    code UNLESS the caller sends existing_only: true (the partner portal does), then 404. A suspended rider -> 403.
 *  - customer login/signup: unchanged.
 * Same wording as verify. Rejected requests insert no otp_verifications row. This does reveal whether a number is a
 * registered kitchen (accepted trade-off). Demo phones follow the same rules: a demo number that isn't a restaurant can't
 * request restaurant_login.
 */
async function requestOtp(req, res) {
  const { phone, purpose = "login", existing_only: existingOnly } = req.body;

  if (!phone || !/^\d{10}$/.test(phone)) {
    return res.status(400).json({ error: "A valid 10-digit phone number is required" });
  }
  if (!PURPOSE_TABLE[purpose]) {
    return res.status(400).json({ error: "Invalid purpose" });
  }

  if (purpose === "restaurant_login" || purpose === "rider_login") {
    const partner = await db(PURPOSE_TABLE[purpose]).where({ phone }).select("status").first();
    if (!partner && purpose === "restaurant_login") {
      // Not a kitchen's own phone: it may be a staff member the owner added (Business app). Same rules: no SMS for a number that can't log in.
      const found = await staffService.findForLogin(phone);
      if (!found) return res.status(404).json({ error: RESTAURANT_NOT_REGISTERED });
      if (!found.staff.is_active) return res.status(403).json({ error: STAFF_SWITCHED_OFF });
      if (found.restaurant.status === "suspended") return res.status(403).json({ error: ACCOUNT_SUSPENDED });
    }
    if (!partner && existingOnly === true) return res.status(404).json({ error: NO_PARTNER_ACCOUNT });
    if (partner && partner.status === "suspended") return res.status(403).json({ error: ACCOUNT_SUSPENDED });
  }

  // Per-phone throttling, the stored code and the SMS all live in otpDelivery.service (shared with the change-phone flow).
  const issued = await issueOtp({ phone, purpose });
  if (issued.error) return res.status(issued.status).json({ error: issued.error });

  return res.json({ message: "OTP sent", expires_in_minutes: 5 });
}

/**
 * POST /auth/otp/verify
 * body: { phone, otp, purpose, name? }
 * On first-time login, a user/rider/restaurant record is created automatically (self-serve signup).
 */
async function verifyOtp(req, res) {
  const { phone, otp, purpose = "login", name, existing_only: existingOnly } = req.body;

  if (!phone || !otp) {
    return res.status(400).json({ error: "phone and otp are required" });
  }

  const record = await db("otp_verifications")
    .where({ phone, purpose, verified: false })
    .orderBy("created_at", "desc")
    .first();

  if (!record) {
    return res.status(400).json({ error: "No pending OTP request for this number" });
  }
  if (new Date(record.expires_at) < new Date()) {
    return res.status(400).json({ error: "OTP expired, please request a new one" });
  }
  if (record.attempt_count >= MAX_ATTEMPTS) {
    return res.status(429).json({ error: "Too many attempts, please request a new OTP" });
  }

  const isValid = await verifyOtpHash(otp, record.otp_hash);
  if (!isValid) {
    await db("otp_verifications").where({ id: record.id }).increment("attempt_count", 1);
    return res.status(400).json({ error: "Incorrect OTP" });
  }

  await db("otp_verifications").where({ id: record.id }).update({ verified: true });

  const table = PURPOSE_TABLE[purpose];
  const userType = table === "users" ? "customer" : table === "restaurants" ? "restaurant" : "rider";

  let userRow = await db(table).where({ phone }).first();

  if (!userRow && table === "restaurants") {
    // A staff member the owner added signs in with their own phone: the session is the KITCHEN's (id = restaurant id) plus staff_id, and the
    // role decides what it may do (requireAuth). A switched-off person or a suspended kitchen gets no session, like an owner.
    const found = await staffService.findForLogin(phone);
    if (found) {
      if (!found.staff.is_active) return res.status(403).json({ error: STAFF_SWITCHED_OFF });
      if (found.restaurant.status === "suspended") return res.status(403).json({ error: ACCOUNT_SUSPENDED });
      await db("restaurant_staff").where({ id: found.staff.id }).update({ last_login_at: new Date() });
      const token = signToken({ id: found.restaurant.id, type: "restaurant", staff_id: found.staff.id, role: found.staff.role });
      return res.json({
        token,
        user: { id: found.restaurant.id, phone: found.staff.phone, name: found.staff.name, type: "restaurant", staff_id: found.staff.id, role: found.staff.role, permissions: permissionsFor(found.staff.role) },
      });
    }
    // Restaurants are manually onboarded via Admin Panel only (confirmed business rule) —
    // an OTP verifying successfully for an unknown restaurant phone means it hasn't been
    // onboarded yet, not that we should create one on the fly.
    return res.status(404).json({ error: RESTAURANT_NOT_REGISTERED });
  }

  if (!userRow && existingOnly === true) {
    // The partner document portal (partner.fengle.in) logs in existing partners only —
    // rider self-signup stays in the Rider app, where the profile + selfie steps are.
    return res.status(404).json({ error: NO_PARTNER_ACCOUNT });
  }

  if (!userRow) {
    // Self-serve signup: first successful OTP verification creates the account.
    // Applies to customers and riders (confirmed: rider onboarding is self-serve).
    // A rider starts unverified: nothing but onboarding works until an admin approves the selfie.
    const [id] = await db(table).insert({ phone, name: name || null, ...(table === "riders" ? { verification_status: "pending", status: "inactive" } : {}) }); // a new rider starts OFFLINE: they go online themselves
    userRow = await db(table).where({ id }).first();
  }

  // Admin-imposed block: a blocked customer or a suspended rider/restaurant
  // must not be able to log back in (Admin Panel decision 2026-09-27). The
  // OTP itself is still consumed above — it just doesn't buy a session.
  const isBlocked = userType === "customer" ? userRow.status === "blocked" : userRow.status === "suspended";
  if (isBlocked) {
    return res.status(403).json({ error: ACCOUNT_SUSPENDED });
  }

  const token = signToken({ id: userRow.id, type: userType });

  return res.json({
    token,
    user: { id: userRow.id, phone: userRow.phone, name: userRow.name, type: userType, ...(userType === "restaurant" ? { staff_id: null, role: "owner", permissions: permissionsFor("owner") } : {}) },
  });
}

/**
 * POST /auth/admin/login
 * body: { email, password }
 *
 * Admins are never self-serve (same posture as restaurants — see CLAUDE.md).
 * There is no admin signup endpoint; accounts are created out-of-band via
 * `node scripts/create-admin.js`. Email+password rather than OTP because
 * admins aren't expected to be phone-first the way customers/riders are.
 */
async function adminLogin(req, res) {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: "email and password are required" });
  }

  const admin = await db("admins").where({ email }).first();
  if (!admin) {
    return res.status(401).json({ error: "Invalid email or password" });
  }

  const isValid = await bcrypt.compare(password, admin.password_hash);
  if (!isValid) {
    return res.status(401).json({ error: "Invalid email or password" });
  }

  if (!admin.is_active) {
    return res.status(403).json({ error: "This account has been disabled. Ask a super admin to re-enable it.", code: "account_disabled" });
  }

  await db("admins").where({ id: admin.id }).update({ last_login_at: new Date() });
  const token = signToken({ id: admin.id, type: "admin" });

  return res.json({
    token,
    user: { id: admin.id, name: admin.name, email: admin.email, role: admin.role, type: "admin" },
  });
}

const AUTH_TABLE_BY_TYPE = { customer: "users", restaurant: "restaurants", rider: "riders", admin: "admins" };

/**
 * GET /auth/session
 * Lets the app validate a persisted token on boot and skip straight past
 * Splash/Onboarding/Phone/OTP if it's still good — requireAuth already
 * rejects a missing/expired/invalid token with 401 before this runs, so
 * reaching this handler at all means the session is valid.
 */
async function getSession(req, res) {
  const { id, type } = req.auth;
  const table = AUTH_TABLE_BY_TYPE[type];
  const row = await db(table).where({ id }).first();
  if (!row) return res.status(401).json({ error: "Account no longer exists" });

  if (type === "admin") {
    return res.json({ user: { id: row.id, name: row.name, email: row.email, role: row.role, type } });
  }
  if (type === "restaurant") {
    // The owner, or the staff member behind this token (their name and phone, the kitchen's id): requireAuth has already set role/permissions.
    if (req.auth.staff_id) return res.json({ user: { id: row.id, phone: req.auth.staff_phone || row.phone, name: req.auth.staff_name, type, staff_id: req.auth.staff_id, role: req.auth.role, permissions: req.auth.permissions } });
    return res.json({ user: { id: row.id, phone: row.phone, name: row.name, type, staff_id: null, role: "owner", permissions: permissionsFor("owner") } });
  }
  return res.json({ user: { id: row.id, phone: row.phone, name: row.name, type } });
}

/**
 * POST /auth/logout
 * JWTs here are stateless (no server-side session/blocklist) — logout is
 * really the client discarding its token. This endpoint exists so the app
 * has a clean place to also deregister the device's push token, if it
 * sends one, rather than leaving stale device_tokens rows behind.
 * body: { device_token? }
 */
async function logout(req, res) {
  const { device_token } = req.body;
  // A rider who logs out is no longer reachable, so they go offline on the server too (otherwise they stay "active" and keep being
  // picked for deliveries). Only an active rider is touched: a suspended one stays suspended. Orders already assigned are unaffected.
  if (req.auth.type === "rider") {
    await db("riders").where({ id: req.auth.id, status: "active" }).update({ status: "inactive" });
  }
  if (device_token) {
    await db("device_tokens").where({ owner_type: req.auth.type, owner_id: req.auth.id, token: device_token }).delete();
  }
  res.json({ message: "Logged out" });
}

module.exports = { requestOtp, verifyOtp, adminLogin, getSession, logout };
