// Push notifications, sent straight to Firebase Cloud Messaging (HTTP v1 API)
// with the project's service account — the apps register their native FCM
// token. No Firebase SDK: the OAuth token is a JWT signed with Node's crypto,
// so there's no extra dependency on the 1 GB instance.
//
// Tokens in Expo's format (ExponentPushToken[...]) still go through the Expo
// Push Service, so either kind of token can be stored in device_tokens.
//
// Everything here is best-effort: callers use notifyLater(), so a push failure
// is logged and never fails or slows the API request that triggered it.
const crypto = require("crypto");
const fs = require("fs");
const db = require("../config/db");
const { permissionsFor } = require("../utils/staffRoles");
const kitchenLog = require("./restaurantNotifications.service");

const CHANNEL_ID = "orders"; // must match the Android channel the apps create
const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_MAX_BATCH = 100;
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

// Delivery counters for the admin System health page. In memory only: they start at zero when the server restarts, and the
// page says so. A "dead token" (app uninstalled) is not a failure of the push system, so it is counted apart.
const WINDOW_MS = 24 * 60 * 60 * 1000;
const stats = { startedAt: Date.now(), events: [], lastError: null, lastErrorAt: null }; // events: [timestamp, "sent"|"failed"|"dead"]
function record(kind, n = 1) {
  const now = Date.now();
  for (let i = 0; i < n; i += 1) stats.events.push([now, kind]);
  if (stats.events.length > 20000) stats.events.splice(0, stats.events.length - 20000);
}
function recordError(message) {
  stats.lastError = String(message || "unknown").slice(0, 160);
  stats.lastErrorAt = new Date().toISOString();
}
/** Pushes accepted / rejected / dead-token in the last 24 h (or since this process started, if that is shorter). */
function deliveryStats() {
  const cutoff = Date.now() - WINDOW_MS;
  while (stats.events.length && stats.events[0][0] < cutoff) stats.events.shift();
  const count = (kind) => stats.events.filter((e) => e[1] === kind).length;
  return {
    sent: count("sent"), failed: count("failed"), dead_tokens: count("dead"),
    window_hours: Math.min(24, Math.round(((Date.now() - stats.startedAt) / 3600000) * 10) / 10),
    last_error: stats.lastError, last_error_at: stats.lastErrorAt,
  };
}

const isExpoToken = (token) => token.startsWith("ExponentPushToken[") || token.startsWith("ExpoPushToken[");

async function deleteTokens(tokens) {
  if (tokens.length) await db("device_tokens").whereIn("token", tokens).delete();
}

// ---------------------------------------------------------------------------
// FCM HTTP v1
// ---------------------------------------------------------------------------

let serviceAccount; // { project_id, client_email, private_key }, loaded once
function getServiceAccount() {
  if (serviceAccount === undefined) {
    const file = process.env.FCM_SERVICE_ACCOUNT_FILE;
    serviceAccount = file ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    if (!serviceAccount) console.warn("[push] FCM_SERVICE_ACCOUNT_FILE not set — FCM pushes are skipped");
  }
  return serviceAccount;
}

const base64url = (input) => Buffer.from(input).toString("base64url");

let cachedAccessToken = null; // { token, expiresAt }
async function getAccessToken(sa) {
  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now() + 60_000) return cachedAccessToken.token;

  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({ iss: sa.client_email, scope: FCM_SCOPE, aud: GOOGLE_TOKEN_URL, iat: now, exp: now + 3600 }));
  const signature = crypto.createSign("RSA-SHA256").update(`${header}.${claims}`).sign(sa.private_key, "base64url");

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${header}.${claims}.${signature}` }),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok || !payload.access_token) throw new Error(`FCM auth failed (${res.status}): ${payload.error_description || payload.error || "no token"}`);

  cachedAccessToken = { token: payload.access_token, expiresAt: Date.now() + payload.expires_in * 1000 };
  return cachedAccessToken.token;
}

// FCM says the token will never work again (app uninstalled, data cleared) or
// isn't a token at all.
function isDeadTokenError(status, error) {
  const codes = ((error && error.details) || []).map((d) => d.errorCode);
  if (status === 404 || codes.includes("UNREGISTERED")) return true;
  return status === 400 && /registration token/i.test((error && error.message) || "");
}

/** The FCM HTTP v1 message for one token. FCM data values must be strings. Exported so the payload shape can be tested. */
function buildFcmMessage(token, { title, body, data = {}, alert }) {
  return {
    token,
    notification: { title, body },
    data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
    android: {
      priority: "HIGH",
      notification: alert
        ? { channel_id: alert.channelId, sound: "default", tag: alert.tag, notification_priority: "PRIORITY_MAX", visibility: "PUBLIC" }
        : { channel_id: CHANNEL_ID, sound: "default" },
    },
  };
}

/**
 * `alert` ({ channelId, tag }) marks a LOUD push (the kitchen's new-order alarm): it goes to that Android channel (which the app creates
 * with a siren sound and max importance) at maximum priority, shown on the lock screen, and a later push with the same `tag`
 * REPLACES the earlier one instead of stacking (so each reminder re-alerts). An old app build without that channel falls back to
 * its default channel, so nothing breaks.
 */
async function sendFcm(tokens, { title, body, data, alert }) {
  const sa = getServiceAccount();
  if (!tokens.length) return { sent: 0, failed: 0 };
  if (!sa) { record("failed", tokens.length); recordError("FCM is not configured on this server"); return { sent: 0, failed: tokens.length }; } // FCM isn't configured on this server
  let sent = 0;
  const accessToken = await getAccessToken(sa);
  const url = `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`;
  const dead = [];
  await Promise.all(
    tokens.map(async (token) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ message: buildFcmMessage(token, { title, body, data, alert }) }),
      });
      if (res.ok) { sent += 1; record("sent"); return; }
      const { error } = await res.json().catch(() => ({}));
      if (isDeadTokenError(res.status, error)) { dead.push(token); record("dead"); }
      else { console.error("[push] FCM send failed", res.status, error && error.message); record("failed"); recordError(`FCM ${res.status} ${(error && error.message) || ""}`); }
    })
  );
  await deleteTokens(dead);
  return { sent, failed: tokens.length - sent };
}

// ---------------------------------------------------------------------------
// Expo Push Service (for Expo-format tokens)
// ---------------------------------------------------------------------------

async function sendExpo(tokens, { title, body, data, alert }) {
  let sent = 0;
  const messages = tokens.map((to) => ({ to, title, body, data, channelId: alert ? alert.channelId : CHANNEL_ID, sound: "default", priority: "high" }));
  for (let i = 0; i < messages.length; i += EXPO_MAX_BATCH) {
    const batch = messages.slice(i, i + EXPO_MAX_BATCH);
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    if (process.env.EXPO_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;

    const res = await fetch(EXPO_PUSH_URL, { method: "POST", headers, body: JSON.stringify(batch) });
    const payload = await res.json().catch(() => null);
    if (!res.ok || !payload || !Array.isArray(payload.data)) {
      console.error("[push] Expo push request failed", res.status, payload && payload.errors);
      record("failed", batch.length); recordError(`Expo push request failed (${res.status})`);
      continue; // this whole batch counts as failed (sent is only incremented for accepted tickets)
    }

    // Tickets come back in message order.
    const dead = [];
    payload.data.forEach((ticket, idx) => {
      if (ticket.status !== "error") { sent += 1; record("sent"); return; }
      if (ticket.details && ticket.details.error === "DeviceNotRegistered") { dead.push(batch[idx].to); record("dead"); }
      else { console.error("[push] Expo ticket error", ticket.message); record("failed"); recordError(`Expo: ${ticket.message || "ticket error"}`); }
    });
    await deleteTokens(dead);
  }
  return { sent, failed: tokens.length - sent };
}

// ---------------------------------------------------------------------------

// Customers can switch order updates off in the app; riders and kitchens can't
// (their pushes are how they learn about work).
async function customerWantsOrderUpdates(customerId) {
  const user = await db("users").where({ id: customerId }).select("notification_prefs").first();
  if (!user || !user.notification_prefs) return true;
  const prefs = typeof user.notification_prefs === "string" ? JSON.parse(user.notification_prefs) : user.notification_prefs;
  return prefs.order_updates !== false;
}

/**
 * notification_prefs.promotions === false is the only opt-OUT signal;
 * unset/true/null means opted in. A different toggle from order_updates
 * above — this one gates promotional pushes (coupons), not order status.
 */
function promoOptIn(notificationPrefsRaw) {
  if (!notificationPrefsRaw) return true;
  const prefs = typeof notificationPrefsRaw === "string" ? JSON.parse(notificationPrefsRaw) : notificationPrefsRaw;
  return prefs.promotions !== false;
}

/**
 * Broadcasts one notification to every device belonging to the given
 * customer ids, skipping anyone who's turned "Offers & news" off. Used for
 * coupon-creation pushes — order-update pushes go through sendToOwner()'s
 * own (different) preference check, never this one.
 */
async function sendPromoBroadcast(customerIds, { title, body, data = {} }) {
  if (!customerIds.length) return;
  const customers = await db("users").whereIn("id", customerIds).select("id", "notification_prefs");
  const optedIn = customers.filter((c) => promoOptIn(c.notification_prefs)).map((c) => c.id);
  if (!optedIn.length) return;

  const rows = await db("device_tokens").where({ owner_type: "customer" }).whereIn("owner_id", optedIn).select("token");
  const tokens = rows.map((r) => r.token);
  if (!tokens.length) return;

  const notification = { title, body, data };
  await Promise.all([
    sendFcm(tokens.filter((t) => !isExpoToken(t)), notification),
    sendExpo(tokens.filter(isExpoToken), notification),
  ]);
}

/**
 * Pushes one notification to every device of the given customers and reports how it went.
 * No opt-out filtering here — the caller decides who is targeted (see campaign.service.js).
 * Returns { devices, sent, failed } where sent/failed count device pushes accepted / rejected.
 * Throws if FCM authentication itself fails, so a campaign can be marked failed instead of "sent to 0".
 */
async function sendToCustomerDevices(customerIds, { title, body, data = {} }) {
  if (!customerIds.length) return { devices: 0, sent: 0, failed: 0 };
  const tokens = [];
  for (let i = 0; i < customerIds.length; i += 1000) {
    const rows = await db("device_tokens").where({ owner_type: "customer" }).whereIn("owner_id", customerIds.slice(i, i + 1000)).select("token");
    for (const r of rows) tokens.push(r.token);
  }
  const unique = [...new Set(tokens)];
  const notification = { title, body, data };
  const [fcm, expo] = await Promise.all([
    sendFcm(unique.filter((t) => !isExpoToken(t)), notification),
    sendExpo(unique.filter(isExpoToken), notification),
  ]);
  return { devices: unique.length, sent: fcm.sent + expo.sent, failed: fcm.failed + expo.failed };
}

/**
 * Send one notification to every device registered to an account.
 * @param {'customer'|'restaurant'|'rider'} ownerType
 * @param {number} ownerId
 * @param {{ title: string, body: string, data?: object, alert?: object, permission?: string, log?: boolean }} notification
 *
 * A KITCHEN is several people (Business app, 2026-12-09): the push goes to the owner's phones and to every ACTIVE staff member whose role has
 * `permission` (default "orders"), and it is written to the kitchen's notification history once (`log: false` for repeats such as the
 * new-order reminders, which re-send the same alert).
 */
async function sendToOwner(ownerType, ownerId, { title, body, data = {}, alert, permission = "orders", log = true }) {
  if (!ownerId) return;
  if (ownerType === "customer" && !(await customerWantsOrderUpdates(ownerId))) return;

  if (ownerType === "restaurant" && log) await kitchenLog.record(ownerId, { type: data.type, title, body, data, permission });

  let rows;
  if (ownerType === "restaurant") {
    const all = await db("device_tokens as d").leftJoin("restaurant_staff as s", "s.id", "d.staff_id")
      .where({ "d.owner_type": ownerType, "d.owner_id": ownerId }).select("d.token", "d.staff_id", "s.role", "s.is_active");
    rows = all.filter((r) => !r.staff_id || (r.role && r.is_active && permissionsFor(r.role).includes(permission)));
  } else {
    rows = await db("device_tokens").where({ owner_type: ownerType, owner_id: ownerId }).select("token");
  }
  const tokens = rows.map((r) => r.token);
  if (!tokens.length) return;

  const notification = { title, body, data, alert };
  await Promise.all([
    sendFcm(tokens.filter((t) => !isExpoToken(t)), notification),
    sendExpo(tokens.filter(isExpoToken), notification),
  ]);
}

/** Run a push job after the current request finishes; errors are only logged. */
function notifyLater(job) {
  setImmediate(() => {
    Promise.resolve()
      .then(job)
      .catch((err) => console.error("[push] notification failed:", err.message));
  });
}

/**
 * What the System health page needs: is FCM configured, can we still get an OAuth token (the cached one when there is one, so this is
 * almost always free), and the delivery counters. Never returns key material.
 */
async function health() {
  let fcm = { configured: false, auth_ok: false, error: null };
  try {
    const sa = getServiceAccount();
    if (sa) {
      fcm.configured = true;
      try { await getAccessToken(sa); fcm.auth_ok = true; } catch (err) { fcm.error = String(err.message).slice(0, 160); }
    }
  } catch (err) {
    fcm.error = "The FCM service account file could not be read";
  }
  return { fcm, expo_access_token_set: Boolean(process.env.EXPO_ACCESS_TOKEN), stats: deliveryStats() };
}

module.exports = { health, deliveryStats, buildFcmMessage, sendToOwner, notifyLater, CHANNEL_ID, promoOptIn, sendPromoBroadcast, sendToCustomerDevices };
