const db = require("../config/db");
const wallet = require("./wallet.service");
const bank = require("./riderBank.service"); // the same encryption and key (BANK_DATA_KEY) as the rider / kitchen payout accounts
const push = require("./push.service");
const adminWebPush = require("./adminWebPush.service");

/**
 * Customer refunds. Every order refund goes through recordRefund() (the one seam): Fengle credits by default, or a bank / UPI transfer
 * when the customer chose that, saved an account AND the money was actually paid online. A bank refund is `pending` until an admin sends
 * it by hand and marks it paid with the transfer reference. Money paid with Fengle credits always goes back to credits (our terms:
 * credits are not refundable to a bank). The account number is encrypted; a customer only ever sees its last 4 digits.
 */
const ONLINE_METHODS = ["upi", "card", "netbanking"]; // paid with real money through the gateway
const NOTE_BY_KIND = {
  dropped_items: wallet.DROPPED_ITEMS_REFUND_NOTE,
  customer_cancel: "Customer cancellation",
  admin_cancel: "Admin cancellation",
  no_kitchen: "No restaurant available to fulfil order",
  late_payment: "Payment received after the order was cancelled",
};

class RefundError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

const rupees = (amount) => `₹${Number(amount).toFixed(2).replace(/\.00$/, "")}`;

// ---------------------------------------------------------------------------
// The customer's choice
// ---------------------------------------------------------------------------

/** Validates the account object of PUT /profile/refund-settings. Returns { error } or { value }. */
function validateAccount(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) return { error: "account must be an object" };
  if (a.type !== "upi" && a.type !== "bank") return { error: "account.type must be 'upi' or 'bank'" };
  const holder = typeof a.account_holder_name === "string" ? a.account_holder_name.trim() : "";
  if (holder.length < 2 || holder.length > 100) return { error: "Account holder name must be 2 to 100 characters" };
  if (a.type === "upi") {
    const upi = typeof a.upi_id === "string" ? a.upi_id.trim() : "";
    if (!/^[\w.\-]{2,256}@[A-Za-z]{2,64}$/.test(upi)) return { error: "UPI id must look like name@bank" };
    return { value: { account_type: "upi", account_holder_name: holder, upi_id: upi, account_number: null, ifsc: null } };
  }
  const number = typeof a.account_number === "string" || typeof a.account_number === "number" ? String(a.account_number).replace(/[\s-]/g, "") : "";
  if (!/^\d{9,18}$/.test(number)) return { error: "Account number must be 9 to 18 digits" };
  const ifsc = typeof a.ifsc === "string" ? a.ifsc.trim().toUpperCase() : "";
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return { error: "IFSC must look like HDFC0001234 (4 letters, a 0, then 6 letters or digits)" };
  return { value: { account_type: "bank", account_holder_name: holder, upi_id: null, account_number: number, ifsc } };
}

const presentAccount = (row) => (row && row.account_type
  ? { type: row.account_type, account_holder_name: row.account_holder_name, upi_id: row.upi_id || null, account_number_last4: row.account_number_last4 || null, ifsc: row.ifsc || null }
  : null);
const presentSettings = (row) => ({ method: row ? row.method : "credits", account: presentAccount(row) });

const settingsRow = (customerId, conn = db) => conn("customer_refund_settings").where({ customer_id: customerId }).first();

async function getSettings(customerId) {
  return presentSettings(await settingsRow(customerId));
}

/** PUT: `account` omitted keeps the saved one; method 'bank' needs one (saved or sent). */
async function saveSettings(customerId, body) {
  const b = body || {};
  if (b.method !== "credits" && b.method !== "bank") throw new RefundError(400, "method must be 'credits' or 'bank'");
  let account = null;
  if (b.account !== undefined && b.account !== null) {
    const v = validateAccount(b.account);
    if (v.error) throw new RefundError(400, v.error);
    account = v.value;
  }
  const existing = await settingsRow(customerId);
  if (b.method === "bank" && !account && !(existing && existing.account_type)) throw new RefundError(400, "Add your UPI id or bank account first", "account_required");

  const fields = { method: b.method, updated_at: new Date() };
  let changedAccount = false;
  if (account) {
    const enc = bank.encrypt(account.account_number === null ? "" : account.account_number); // throws 503 without the key, before anything is written
    Object.assign(fields, {
      account_type: account.account_type, account_holder_name: account.account_holder_name, upi_id: account.upi_id,
      account_number_enc: account.account_number === null ? null : enc,
      account_number_last4: account.account_number === null ? null : account.account_number.slice(-4), ifsc: account.ifsc,
    });
    changedAccount = Boolean(existing && existing.account_type) && !(existing.account_type === account.account_type && existing.account_holder_name === account.account_holder_name
      && (existing.upi_id || null) === account.upi_id && (existing.ifsc || null) === account.ifsc
      && (account.account_number === null || bank.decrypt(existing.account_number_enc) === account.account_number));
  }
  if (existing) await db("customer_refund_settings").where({ customer_id: customerId }).update(fields);
  else await db("customer_refund_settings").insert({ customer_id: customerId, ...fields });
  // Changing where money goes is worth telling the customer about (account-takeover safeguard, as for riders).
  if (changedAccount) {
    push.notifyLater(() => push.sendToOwner("customer", customerId, {
      title: "Refund account updated", body: "Your bank / UPI details for refunds were changed. If this wasn't you, contact Fengle right away.", data: { type: "refund_account_updated" },
    }));
  }
  return getSettings(customerId);
}

/** DELETE /profile/refund-settings/account: the account is removed and refunds go to credits again. Pending bank refunds keep their own copy. */
async function removeAccount(customerId) {
  await db("customer_refund_settings").where({ customer_id: customerId }).update({
    method: "credits", account_type: null, account_holder_name: null, upi_id: null, account_number_enc: null, account_number_last4: null, ifsc: null, updated_at: new Date(),
  });
  return getSettings(customerId);
}

const snapshotOf = (s) => ({
  account_type: s.account_type, account_holder_name: s.account_holder_name, upi_id: s.upi_id, account_number_enc: s.account_number_enc, account_number_last4: s.account_number_last4, ifsc: s.ifsc,
});

// ---------------------------------------------------------------------------
// The seam
// ---------------------------------------------------------------------------

/**
 * Records a refund for an order inside the caller's transaction. `order` needs id, customer_id and payment_method.
 * `kind` is one of NOTE_BY_KIND's keys; `note` overrides the wording (an admin's reason). Returns { method, status }.
 */
async function recordRefund(order, amount, kind, trx, note) {
  const reason = String(note || NOTE_BY_KIND[kind] || "Refund").slice(0, 255);
  const settings = ONLINE_METHODS.includes(order.payment_method) ? await settingsRow(order.customer_id, trx) : null;
  const toBank = Boolean(settings && settings.method === "bank" && settings.account_type);
  if (!toBank) await wallet.recordCustomerRefund(order.customer_id, order.id, amount, reason, trx);
  const row = {
    order_id: order.id, customer_id: order.customer_id, amount, method: toBank ? "bank" : "credits", status: toBank ? "pending" : "credited", kind, reason,
    ...(toBank ? snapshotOf(settings) : {}),
  };
  const [refundId] = await trx("order_refunds").insert(row);
  // The admins are told only once the whole cancel / accept has committed (a rolled-back refund is never announced).
  if (toBank) trx.executionPromise.then(() => adminWebPush.notifyPendingRefund(refundId)).catch(() => {});
  return { method: row.method, status: row.status };
}

// ---------------------------------------------------------------------------
// Presenting
// ---------------------------------------------------------------------------

/** "UPI name@bank" | "bank account ending 1234" | null (credits). */
function destinationOf(r) {
  if (r.method !== "bank") return null;
  if (r.account_type === "upi") return `UPI ${r.upi_id}`;
  return r.account_number_last4 ? `bank account ending ${r.account_number_last4}` : null;
}

const iso = (v) => (v ? new Date(v).toISOString() : null);

/** What the customer sees on GET /orders/:id. */
const presentForCustomer = (r) => ({
  id: r.id, amount: Number(r.amount), method: r.method, status: r.status, destination: destinationOf(r), reference: r.reference || null, paid_at: iso(r.paid_at), created_at: iso(r.created_at),
});

async function forOrder(orderId) {
  return (await db("order_refunds").where({ order_id: orderId }).orderBy("id", "asc")).map(presentForCustomer);
}

/** The latest refund row of an order (for wording a message), or null. */
const latestFor = (orderId, conn = db) => conn("order_refunds").where({ order_id: orderId }).orderBy("id", "desc").first();

/** "refunded to your wallet." wording for an order's latest refund; bank ones say where it is going. */
async function whereItWent(orderId) {
  const r = await latestFor(orderId);
  return r && r.method === "bank" ? "will be sent to your bank / UPI account" : "was refunded to your wallet";
}

module.exports = {
  RefundError, ONLINE_METHODS, validateAccount, getSettings, saveSettings, removeAccount, settingsRow, snapshotOf, recordRefund, destinationOf,
  presentForCustomer, forOrder, latestFor, whereItWent, rupees, iso,
};
