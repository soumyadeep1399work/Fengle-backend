const webPush = require("../services/adminWebPush.service");

/**
 * Admin browser Web Push (service worker). Every admin role may subscribe their own browser; nothing here is role-restricted beyond
 * "an admin" because it only ever concerns the caller's own subscriptions (the support queue itself is open to every role).
 */

/** GET /admin/push/public-key -> { public_key } (null when web push is not configured on this server). */
function getPublicKey(req, res) {
  res.json({ public_key: webPush.configured() ? webPush.publicKey() : null });
}

/** POST /admin/push/subscriptions { endpoint, keys: { p256dh, auth }, user_agent? } -> 201 { ok: true }. Upsert by endpoint, bound to the caller. */
async function subscribe(req, res) {
  const v = webPush.validateSubscription(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  await webPush.subscribe(req.auth.id, v.value);
  res.status(201).json({ ok: true });
}

/** DELETE /admin/push/subscriptions { endpoint } -> { ok: true }. Idempotent (unknown endpoint, or someone else's, is still ok). */
async function unsubscribe(req, res) {
  await webPush.unsubscribe(req.auth.id, (req.body || {}).endpoint);
  res.json({ ok: true });
}

/** GET /admin/push/subscriptions/me -> { count } = how many of this admin's browsers are subscribed. */
async function myCount(req, res) {
  res.json({ count: await webPush.countFor(req.auth.id) });
}

/** POST /admin/push/test -> { sent, failed }: a test notification to the CALLER's browsers only. 503 when web push is not configured. */
async function test(req, res) {
  if (!webPush.configured()) return res.status(503).json({ error: "Web push is not configured on this server", code: "web_push_not_configured" });
  const result = await webPush.sendToAdmin(req.auth.id, { title: "Fengle test notification", body: "Web push is working on this browser.", url: "/", tag: "fengle-test" });
  res.json(result);
}

module.exports = { getPublicKey, subscribe, unsubscribe, myCount, test };
