// In dev (or whenever RAZORPAY_KEY_ID is unset), payments auto-succeed so the
// order flow can be built and tested end-to-end without waiting on Razorpay
// Route eligibility approval — swap to real credentials in .env when ready,
// no code changes needed.

const isConfigured = () => Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);

let razorpayClient = null;
function getClient() {
  if (!isConfigured()) return null;
  if (!razorpayClient) {
    // Lazy-required so the `razorpay` package is only needed once real keys exist.
    const Razorpay = require("razorpay");
    razorpayClient = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
  }
  return razorpayClient;
}

/**
 * Creates a payment order. Amount in rupees (converted to paise internally
 * for the real Razorpay API).
 */
async function createPaymentOrder(amountRupees, receiptId) {
  const client = getClient();

  if (!client) {
    // Dev stub — looks like a Razorpay order object, good enough for the
    // frontend to build against, and clearly marked so nobody mistakes it
    // for a real transaction.
    return {
      id: `dev_order_${receiptId}_${Date.now()}`,
      amount: Math.round(amountRupees * 100),
      currency: "INR",
      status: "created",
      dev_stub: true,
    };
  }

  const order = await client.orders.create({
    amount: Math.round(amountRupees * 100),
    currency: "INR",
    receipt: String(receiptId),
  });
  return { ...order, dev_stub: false };
}

/** The public key_id — safe to send to the client (unlike the secret). null when not configured. */
function getPublicKeyId() {
  return isConfigured() ? process.env.RAZORPAY_KEY_ID : null;
}

/**
 * Verifies a payment signature. Always "verified" in dev-stub mode.
 */
function verifyPaymentSignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
  if (!isConfigured()) {
    return true;
  }
  if (typeof razorpaySignature !== "string") return false;
  const crypto = require("crypto");
  const expected = Buffer.from(
    crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(`${razorpayOrderId}|${razorpayPaymentId}`).digest("hex")
  );
  const given = Buffer.from(razorpaySignature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/**
 * Verifies a Razorpay webhook: X-Razorpay-Signature must be the HMAC-SHA256 of
 * the exact raw request body, keyed with the webhook's own secret (set when
 * the webhook is created in the Razorpay dashboard — not the API key secret).
 * False when no webhook secret is configured.
 */
function verifyWebhookSignature(rawBody, signature) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !rawBody || typeof signature !== "string") return false;
  const crypto = require("crypto");
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(rawBody).digest("hex"));
  const given = Buffer.from(signature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/**
 * Master switch for ONLINE payment (UPI / card / netbanking). On by default. Set ONLINE_PAYMENTS_ENABLED=false in .env to turn it
 * off without an app update: /payments/methods then lists UPI and Card as unavailable (the apps grey them out and fall back to
 * Cash on delivery), and placing an order with an online method is refused here too, so an old cached screen can't get around it.
 * Cash on delivery and Fengle credits are never affected.
 */
const onlinePaymentsEnabled = () => String(process.env.ONLINE_PAYMENTS_ENABLED ?? "true").trim().toLowerCase() !== "false";

/** What customers are told while online payment is switched off; it goes into the UPI and Card labels the apps already show.
 *  Change it with ONLINE_PAYMENTS_MESSAGE in .env (no code change, no app update). */
const DEFAULT_ONLINE_PAYMENTS_MESSAGE = "Coming soon. To pay online, use fengle.in/shop";
const onlinePaymentsMessage = () => String(process.env.ONLINE_PAYMENTS_MESSAGE || "").trim().slice(0, 200) || DEFAULT_ONLINE_PAYMENTS_MESSAGE;

/**
 * The web store (https://fengle.in/shop) is exempt from the master switch above: online payment is always available there,
 * even while the mobile apps have it switched off. Browsers always send an Origin header on cross-origin requests and the
 * native apps don't, so the request's Origin tells the two apart. Extra origins can be added with WEB_STORE_ORIGINS
 * (comma-separated) in .env. This is a business switch, not a security boundary: a hand-made request can send any Origin.
 */
const webStoreOrigins = () =>
  String(process.env.WEB_STORE_ORIGINS || "https://fengle.in,https://www.fengle.in")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, "").toLowerCase())
    .filter(Boolean);

const isWebStoreRequest = (req) => {
  const origin = String((req && req.get && req.get("origin")) || "").trim().replace(/\/$/, "").toLowerCase();
  return origin !== "" && webStoreOrigins().includes(origin);
};

/** Is online payment offered to THIS request: always for the web store, otherwise whatever the master switch says. */
const onlinePaymentsEnabledFor = (req) => isWebStoreRequest(req) || onlinePaymentsEnabled();

/**
 * Refunds (2026-12-08, refund to the original payment method). Both need real keys (no dev stub: nothing may pretend money went back).
 * The razorpay SDK rejects with { statusCode, error: { code, description } } when Razorpay answered, and with anything else (a TypeError from
 * its error normalizer, or our timeout) when it did not: callers tell "Razorpay said no" from "we don't know" by `statusCode`.
 */
const REFUND_TIMEOUT_MS = 20000;
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("razorpay_timeout")), ms); })])
    .finally(() => clearTimeout(timer));
}

/** The payment as Razorpay has it: { id, amount (paise), amount_refunded (paise), status, method, order_id }. */
async function fetchPayment(paymentId) {
  const client = getClient();
  if (!client) throw new Error("Razorpay is not configured");
  return withTimeout(client.payments.fetch(paymentId), REFUND_TIMEOUT_MS);
}

/** Starts a refund of `amountRupees` on a captured payment: { id, status, amount, ... } from Razorpay. */
async function refundPayment(paymentId, amountRupees, { receipt, notes } = {}) {
  const client = getClient();
  if (!client) throw new Error("Razorpay is not configured");
  return withTimeout(client.payments.refund(paymentId, { amount: Math.round(Number(amountRupees) * 100), speed: "normal", receipt, notes }), REFUND_TIMEOUT_MS);
}

module.exports = { fetchPayment, refundPayment, createPaymentOrder, verifyPaymentSignature, verifyWebhookSignature, isConfigured, getPublicKeyId, onlinePaymentsEnabled, onlinePaymentsEnabledFor, isWebStoreRequest, onlinePaymentsMessage };
