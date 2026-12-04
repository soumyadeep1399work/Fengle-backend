const db = require("../config/db");
const wallet = require("./wallet.service");

/**
 * Customer refunds. Every order refund goes through recordRefund() (the one seam) and goes to Fengle credits. Customers' bank / UPI
 * details are never asked for or stored (owner's decision 2026-12-04, privacy). order_refunds keeps the bank columns of that short-lived
 * feature, and the customer_refund_settings table still exists, but nothing writes or reads them.
 */
const NOTE_BY_KIND = {
  dropped_items: wallet.DROPPED_ITEMS_REFUND_NOTE,
  customer_cancel: "Customer cancellation",
  admin_cancel: "Admin cancellation",
  no_kitchen: "No restaurant available to fulfil order",
  late_payment: "Payment received after the order was cancelled",
};

const rupees = (amount) => `₹${Number(amount).toFixed(2).replace(/\.00$/, "")}`;

/**
 * Records a refund for an order inside the caller's transaction. `order` needs id and customer_id.
 * `kind` is one of NOTE_BY_KIND's keys; `note` overrides the wording (an admin's reason). Returns { method, status }.
 */
async function recordRefund(order, amount, kind, trx, note) {
  const reason = String(note || NOTE_BY_KIND[kind] || "Refund").slice(0, 255);
  await wallet.recordCustomerRefund(order.customer_id, order.id, amount, reason, trx);
  const row = { order_id: order.id, customer_id: order.customer_id, amount, method: "credits", status: "credited", kind, reason };
  await trx("order_refunds").insert(row);
  return { method: row.method, status: row.status };
}

const iso = (v) => (v ? new Date(v).toISOString() : null);

/** What the customer sees on GET /orders/:id. destination / reference / paid_at are always null (credits only). */
const presentForCustomer = (r) => ({
  id: r.id, amount: Number(r.amount), method: r.method, status: r.status, destination: null, reference: r.reference || null, paid_at: iso(r.paid_at), created_at: iso(r.created_at),
});

async function forOrder(orderId) {
  return (await db("order_refunds").where({ order_id: orderId }).orderBy("id", "asc")).map(presentForCustomer);
}

module.exports = { recordRefund, forOrder, presentForCustomer, rupees, iso };
