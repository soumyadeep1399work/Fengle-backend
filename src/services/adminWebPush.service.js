const https = require("https");
const db = require("../config/db");
const push = require("./push.service");

/**
 * Browser Web Push to Fengle admins (standard Web Push + VAPID, delivered by the admin panel's service worker, so it arrives even when
 * the panel is closed). Sent on NEW support activity: a customer complaint (FSP-), a partner ticket (FPS-) and a new PARTNER message on an
 * existing partner ticket. Never on an admin's own reply.
 *
 * Everything outbound is fire-and-forget (push.notifyLater): a push failure is logged and never fails or slows the request that caused it.
 * Config: WEB_PUSH_PUBLIC_KEY, WEB_PUSH_PRIVATE_KEY, WEB_PUSH_SUBJECT ("mailto:..."). Unset = the whole thing is a no-op and the public-key
 * endpoint answers null. The payload carries only a short preview (title, body <= 80 chars of the message, url, tag), no other personal data.
 */

const TTL_SECONDS = 24 * 60 * 60; // support alerts
const ORDER_TTL_SECONDS = 60 * 60; // a stale new-order alert is useless
const PREVIEW_CHARS = 80;
const MAX_ENDPOINT = 700;

// Where a push endpoint may point. The server POSTs to the stored endpoint, so an arbitrary URL would let a signed-in admin make the
// server call any address; only the real browsers' push services are accepted (Chrome/Edge/Opera/Brave, Firefox, Safari, legacy Edge).
const ENDPOINT_HOST_SUFFIXES = [
  "fcm.googleapis.com", "android.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com",
];
function endpointAllowed(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return false;
  const host = u.hostname.toLowerCase();
  return ENDPOINT_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

// ---- config -----------------------------------------------------------------
const publicKey = () => process.env.WEB_PUSH_PUBLIC_KEY || null;
const configured = () => Boolean(process.env.WEB_PUSH_PUBLIC_KEY && process.env.WEB_PUSH_PRIVATE_KEY);

// Push services are reached over IPv4 only, on purpose. Node 20 tries each address for just 250 ms before moving on; Apple's service
// (web.push.apple.com: iPhone / Safari admins) takes ~800 ms to connect from our server, and the IPv6 attempts fail outright (the server has no
// IPv6 route), so every Apple alert died with an AggregateError. A single family turns that racing off. Found on prod 2026-12-04.
const pushAgent = new https.Agent({ family: 4 });
const SEND_TIMEOUT_MS = 10000;

/** The only place that talks to the web-push library; the tests replace `sender.send`. */
const sender = {
  async send(subscription, payload, options) {
    const webpush = require("web-push");
    webpush.setVapidDetails(process.env.WEB_PUSH_SUBJECT || "mailto:support@fengle.in", process.env.WEB_PUSH_PUBLIC_KEY, process.env.WEB_PUSH_PRIVATE_KEY);
    return webpush.sendNotification(subscription, payload, { ...options, agent: pushAgent, timeout: SEND_TIMEOUT_MS });
  },
};

// ---- subscriptions ----------------------------------------------------------
/** Validates a subscription body. Returns { error } or { value: { endpoint, p256dh, auth, user_agent } }. */
function validateSubscription(body) {
  const b = body || {};
  const k = b.keys || {};
  if (typeof b.endpoint !== "string" || !b.endpoint || b.endpoint.length > MAX_ENDPOINT) return { error: "endpoint is required (a push service URL)" };
  if (!endpointAllowed(b.endpoint)) return { error: "endpoint is not a supported browser push service address" };
  if (typeof k.p256dh !== "string" || !k.p256dh || k.p256dh.length > 255 || typeof k.auth !== "string" || !k.auth || k.auth.length > 255) {
    return { error: "keys.p256dh and keys.auth are required" };
  }
  const ua = typeof b.user_agent === "string" ? b.user_agent.slice(0, 255) : null;
  return { value: { endpoint: b.endpoint, p256dh: k.p256dh, auth: k.auth, user_agent: ua } };
}

/** Upsert by endpoint and bind it to this admin (a browser that signs in as someone else follows them). */
async function subscribe(adminId, v) {
  const existing = await db("admin_push_subscriptions").where({ endpoint: v.endpoint }).first("id");
  if (existing) await db("admin_push_subscriptions").where({ id: existing.id }).update({ admin_id: adminId, p256dh: v.p256dh, auth: v.auth, user_agent: v.user_agent });
  else await db("admin_push_subscriptions").insert({ admin_id: adminId, ...v });
}

/** Idempotent. Only this admin's own row is removed (an endpoint is a capability: nobody else can unsubscribe it). */
async function unsubscribe(adminId, endpoint) {
  if (typeof endpoint !== "string" || !endpoint) return;
  await db("admin_push_subscriptions").where({ endpoint, admin_id: adminId }).delete();
}

async function countFor(adminId) {
  const { n } = await db("admin_push_subscriptions").where({ admin_id: adminId }).count({ n: "*" }).first();
  return Number(n);
}

// ---- sending ----------------------------------------------------------------
/** Sends one payload to a list of subscription rows. 404 / 410 = the browser is gone: delete the row. Never throws. Returns { sent, failed }. */
/** Why a send failed, for the log: network failures arrive as an AggregateError whose own message is empty, so name the codes and the push host. */
function failureDetail(err, endpoint) {
  let host = "?";
  try { host = new URL(endpoint).hostname; } catch { /* keep "?" */ }
  const codes = Array.isArray(err && err.errors) ? [...new Set(err.errors.map((e) => e && (e.code || e.message)).filter(Boolean))].join(",") : "";
  const what = codes || (err && (err.code || err.message || err.name)) || String(err);
  return `${host}: ${String(what).slice(0, 160)}`;
}

async function deliver(rows, payload, { ttl = TTL_SECONDS, urgency = "high" } = {}) {
  const body = JSON.stringify(payload);
  let sent = 0;
  let failed = 0;
  await Promise.all(rows.map(async (row) => {
    try {
      await sender.send({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, body, { TTL: ttl, urgency });
      sent += 1;
      await db("admin_push_subscriptions").where({ id: row.id }).update({ last_success_at: new Date() });
    } catch (err) {
      failed += 1;
      if (err && (err.statusCode === 404 || err.statusCode === 410)) await db("admin_push_subscriptions").where({ id: row.id }).delete();
      else console.error(`[web-push] ${new Date().toISOString()} send failed (${(err && err.statusCode) || "error"}) ${failureDetail(err, row.endpoint)}`);
    }
  }));
  return { sent, failed };
}

/** Every subscription of every ACTIVE admin (all roles). */
async function sendToAllAdmins(payload, opts) {
  if (!configured()) return { sent: 0, failed: 0 };
  const rows = await db("admin_push_subscriptions as s").join("admins as a", "a.id", "s.admin_id").where("a.is_active", true).select("s.*");
  return deliver(rows, payload, opts);
}

/** The test button: only the CURRENT admin's browsers. */
async function sendToAdmin(adminId, payload) {
  if (!configured()) return { sent: 0, failed: 0 };
  const rows = await db("admin_push_subscriptions").where({ admin_id: adminId });
  return deliver(rows, payload);
}

// ---- the events -------------------------------------------------------------
const CUSTOMER_CATEGORY_LABEL = {
  order_issue: "Order issue", missing_item: "Missing item", payment_failed: "Payment failed", refund: "Refund", delivery_delay: "Delivery delay", general: "General",
};
const PARTNER_CATEGORY_LABEL = {
  not_receiving_orders: "Not receiving orders", login_problem: "Login problem", payment_settlement: "Payment / settlement", order_cancelled: "Order cancelled",
  technical: "Technical problem", menu_or_prices: "Menu or prices", documents: "Documents", other: "Other", order_issue: "Order issue", complaint: "Complaint",
};
const partnerWord = (type) => (type === "rider" ? "rider" : "kitchen");

/** The first 80 characters of a message on one line, "…" when cut. */
function preview(text) {
  const one = String(text || "").replace(/\s+/g, " ").trim();
  return one.length > PREVIEW_CHARS ? `${one.slice(0, PREVIEW_CHARS).trimEnd()}…` : one;
}

/** A new customer complaint. `ticket` = the row / presented ticket { id, reference, category, message }. */
function notifyNewCustomerTicket(ticket) {
  if (!configured()) return;
  push.notifyLater(() => sendToAllAdmins({
    title: `New complaint ${ticket.reference}`,
    body: `${CUSTOMER_CATEGORY_LABEL[ticket.category] || ticket.category} · ${preview(ticket.message)}`,
    url: `/support?ticket=${ticket.id}`,
    tag: ticket.reference,
  }));
}

async function partnerName(type, id) {
  const row = await db(type === "rider" ? "riders" : "restaurants").where({ id }).first("name");
  return (row && row.name) || (type === "rider" ? "Rider" : "Kitchen");
}

/** A new partner ticket. `ticket` = { id, reference, category, partner_type, partner_id }, `message` = its first message. */
function notifyNewPartnerTicket(ticket, message) {
  if (!configured()) return;
  push.notifyLater(async () => sendToAllAdmins({
    title: `New ${partnerWord(ticket.partner_type)} request ${ticket.reference}`,
    body: `${await partnerName(ticket.partner_type, ticket.partner_id)} · ${PARTNER_CATEGORY_LABEL[ticket.category] || ticket.category} · ${preview(message)}`,
    url: `/partner-support?ticket=${ticket.id}`,
    tag: ticket.reference,
  }));
}

/** A new PARTNER message on an existing partner ticket (never an admin reply). */
function notifyPartnerReply(ticket, message) {
  if (!configured()) return;
  push.notifyLater(async () => sendToAllAdmins({
    title: `Reply on ${ticket.reference}`,
    body: `${await partnerName(ticket.partner_type, ticket.partner_id)}: ${preview(message)}`,
    url: `/partner-support?ticket=${ticket.id}`,
    tag: ticket.reference,
  }));
}

const PAYMENT_LABEL = { cod: "COD", upi: "UPI", card: "Card", netbanking: "Net banking", wallet: "Fengle credits" };
const rupees = (n) => `₹${Number(n).toFixed(2).replace(/\.00$/, "")}`;

/**
 * A NEW ORDER, announced once, the moment it becomes a real order: COD / Fengle-credits orders at placement, online (UPI / card) orders only after
 * the payment is confirmed. The callers fire it exactly where the kitchen is told (placement, confirm-payment, the Razorpay webhook, the dev card
 * stub), and each of those paths only reaches it on the single transition that flips the order to paid (a conditional update), so verify + webhook
 * can never both send. NOT called for a reject-cascade to another kitchen or any re-assignment. Re-checks the order is real and not cancelled.
 * Payload: no customer phone, address or delivery code; TTL 1 hour.
 */
function notifyNewOrder(orderId) {
  if (!configured()) return;
  push.notifyLater(async () => {
    const o = await db("orders").where({ id: orderId }).first("id", "status", "grand_total", "payment_method", "payment_status", "restaurant_id");
    if (!o || o.status === "cancelled") return;
    if (o.payment_method !== "cod" && o.payment_status !== "paid") return; // an unpaid / abandoned online checkout is not an order yet
    const kitchen = o.restaurant_id ? await db("restaurants").where({ id: o.restaurant_id }).first("name") : null;
    const { n } = await db("order_items").where({ order_id: o.id, status: "confirmed" }).sum({ n: "quantity" }).first();
    const items = Number(n || 0);
    await sendToAllAdmins({
      title: `New order #${o.id} · ${rupees(o.grand_total)}`,
      body: `${(kitchen && kitchen.name) || "Finding a kitchen"} · ${items} item${items === 1 ? "" : "s"} · ${PAYMENT_LABEL[o.payment_method] || o.payment_method}`,
      url: `/orders/${o.id}`,
      tag: `order-${o.id}`,
    }, { ttl: ORDER_TTL_SECONDS });
  });
}

/**
 * A bank / UPI refund is waiting to be paid by hand: tell the admins once, when the row becomes (method bank, status pending) - a new bank
 * refund, or a credited one moved to the bank. Call it only AFTER the transaction has committed. The payload never carries the account
 * number, the UPI id or the phone. TTL 24 h (still actionable), normal urgency.
 */
function notifyPendingRefund(refundId) {
  if (!configured()) return;
  push.notifyLater(async () => {
    const r = await db("order_refunds").where({ id: refundId }).first("id", "order_id", "customer_id", "amount", "method", "status", "account_type", "account_number_last4");
    if (!r || r.method !== "bank" || r.status !== "pending") return;
    const customer = await db("users").where({ id: r.customer_id }).first("name");
    // A name that is only a phone number must not put the phone in the alert.
    const name = customer && customer.name && !/\d{6,}/.test(customer.name) ? customer.name.slice(0, 40) : "Customer";
    const destination = r.account_type === "upi" ? "UPI" : `Bank account ending ${r.account_number_last4}`;
    await sendToAllAdmins({
      title: `Refund to pay · ${rupees(r.amount)}`,
      body: `Order #${r.order_id} · ${name} · ${destination}`,
      url: "/refunds",
      tag: `refund-${r.id}`,
    }, { ttl: TTL_SECONDS, urgency: "normal" });
  });
}

module.exports = {
  notifyPendingRefund,
  notifyNewOrder, ORDER_TTL_SECONDS,
  sender, configured, publicKey, endpointAllowed, validateSubscription, subscribe, unsubscribe, countFor, deliver, sendToAllAdmins, sendToAdmin, preview,
  notifyNewCustomerTicket, notifyNewPartnerTicket, notifyPartnerReply, TTL_SECONDS, PREVIEW_CHARS,
};
