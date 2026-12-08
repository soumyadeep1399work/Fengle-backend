const db = require("../config/db");
const payment = require("./payment.service"); // called as payment.x so tests can replace the Razorpay calls
const wallet = require("./wallet.service");
const push = require("./push.service"); // called as push.x so tests can spy

/**
 * Refund to the ORIGINAL PAYMENT METHOD (owner's decision 2026-12-08). Refunds normally go to Fengle credits (refunds.service.js). When a
 * customer asks support to have the money back instead, a SUPER ADMIN can send it back to the UPI / card the order was paid with:
 *   - only for an order paid ONLINE through Razorpay (UPI / card / netbanking with a captured payment); cash and credits orders stay credits;
 *   - the same amount is taken back out of the customer's Fengle credits (ledger debit `refund_to_source`), so nobody is paid twice; the
 *     amount can't exceed the customer's credits, nor what is left of the payment at Razorpay;
 *   - it must name the customer's support ticket (FSP-…) where support agreed to it; the row is the audit record (who, why, which ticket);
 *   - no bank or UPI details are ever asked for or stored: Razorpay returns it to wherever it came from.
 * Status: initiated -> processed (webhook refund.processed) or failed (Razorpay refused at once, or webhook refund.failed): on failure the
 * credits are given back exactly once (`refund_to_source_reversed`). When Razorpay doesn't answer at all, the row stays initiated with
 * needs_check = true and the webhook settles it (never re-credited on a guess: the refund may have gone through).
 */
const ONLINE_METHODS = ["upi", "card", "netbanking"];
const ACTIVE = ["initiated", "processed"];
const r2 = (n) => Number(Number(n).toFixed(2));
const iso = (v) => (v ? new Date(v).toISOString() : null);
const rupees = (n) => `₹${r2(n).toFixed(2).replace(/\.00$/, "")}`;
const busyOrders = new Set(); // one start at a time per order (single PM2 instance)

class RefundError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

const presentForCustomer = (r) => ({
  id: r.id, amount: Number(r.amount), status: r.status, created_at: iso(r.created_at), processed_at: iso(r.processed_at), reference: r.razorpay_refund_id || null,
});

const presentForAdmin = (r) => ({
  ...presentForCustomer(r),
  razorpay_refund_id: r.razorpay_refund_id || null, razorpay_payment_id: r.razorpay_payment_id, reason: r.reason, ticket_ref: r.ticket_ref,
  support_ticket_id: r.support_ticket_id, created_by_admin_id: r.created_by_admin_id, created_by_name: r.created_by_name || null,
  failure_reason: r.failure_reason || null, failed_at: iso(r.failed_at), needs_check: Boolean(r.needs_check),
});

async function rowsForOrder(orderId, conn = db) {
  return conn("source_refunds as s").leftJoin("admins as a", "a.id", "s.created_by_admin_id").where("s.order_id", orderId).orderBy("s.id", "asc").select("s.*", "a.name as created_by_name");
}

/** Customer-safe lists for many orders at once: Map(orderId -> [..]). */
async function forOrdersCustomer(orderIds) {
  const out = new Map();
  if (!orderIds.length) return out;
  const rows = await db("source_refunds").whereIn("order_id", orderIds).orderBy("id", "asc");
  for (const r of rows) (out.get(r.order_id) || out.set(r.order_id, []).get(r.order_id)).push(presentForCustomer(r));
  return out;
}

/**
 * What the admin order page needs: can a super admin start one now, and up to how much (an estimate: the start re-checks with Razorpay).
 * Paid online = grand_total plus the dropped-items refunds (accept lowers grand_total when lines are dropped; the payment was the original).
 */
async function eligibility(order) {
  const base = { can_refund_to_source: false, refund_to_source_blocked_reason: null, refundable_to_source: 0 };
  if (order.payment_method === "cod") return { ...base, refund_to_source_blocked_reason: "cash_order" };
  if (order.payment_method === "wallet") return { ...base, refund_to_source_blocked_reason: "credits_order" };
  if (!ONLINE_METHODS.includes(order.payment_method) || !order.razorpay_payment_id || !["paid", "refunded"].includes(order.payment_status)) return { ...base, refund_to_source_blocked_reason: "not_paid_online" };
  if (!payment.isConfigured()) return { ...base, refund_to_source_blocked_reason: "razorpay_not_configured" };
  const dropped = await db("order_refunds").where({ order_id: order.id, kind: "dropped_items" }).sum({ s: "amount" }).first();
  const paid = r2(Number(order.grand_total) + Number(dropped.s || 0));
  const done = await db("source_refunds").where({ order_id: order.id }).whereIn("status", ACTIVE).sum({ s: "amount" }).first();
  const remaining = r2(Math.max(0, paid - Number(done.s || 0)));
  const customer = await db("users").where({ id: order.customer_id }).first("wallet_balance");
  const balance = r2(Math.max(0, Number(customer ? customer.wallet_balance : 0)));
  const refundable = r2(Math.min(remaining, balance));
  if (remaining <= 0) return { ...base, refund_to_source_blocked_reason: "fully_refunded" };
  // One at a time (brief 2026-12-08): a refund still "initiated" (waiting for Razorpay / its webhook) blocks the next one.
  if (await db("source_refunds").where({ order_id: order.id, status: "initiated" }).first("id")) return { ...base, refund_to_source_blocked_reason: "refund_in_progress" };
  if (balance <= 0) return { ...base, refund_to_source_blocked_reason: "no_credit_balance" };
  return { can_refund_to_source: true, refund_to_source_blocked_reason: null, refundable_to_source: refundable };
}

function validate(body) {
  const b = body || {};
  const amount = Number(b.amount);
  if (b.amount === undefined || b.amount === null || b.amount === "" || !Number.isFinite(amount) || amount <= 0 || Math.round(amount * 100) !== Number((amount * 100).toFixed(6)) || amount > 1000000) {
    return { error: "amount must be a positive number of rupees with at most 2 decimals" };
  }
  const reason = typeof b.reason === "string" ? b.reason.trim() : "";
  if (reason.length < 3 || reason.length > 500) return { error: "reason is required (3 to 500 characters)" };
  const ticketRef = typeof b.ticket_ref === "string" ? b.ticket_ref.trim().toUpperCase() : "";
  if (!/^FSP-\d{6,}$/.test(ticketRef)) return { error: "ticket_ref must be the customer's support ticket reference, like FSP-000123" };
  return { value: { amount: r2(amount), reason, ticketRef } };
}

const lastLedgerId = async (trx, customerId) => (await trx("wallet_ledger").where({ owner_type: "customer", owner_id: customerId }).orderBy("id", "desc").first("id")).id;

function notifyCustomer(customerId, orderId, kind, amount) {
  const text = {
    initiated: { title: "Refund initiated", body: `${rupees(amount)} is on its way to the UPI / card you paid with. Banks usually take 5-7 working days.` },
    processed: { title: "Refund completed", body: `${rupees(amount)} has been refunded to the UPI / card you paid with.` },
    failed: { title: "Refund didn't go through", body: `${rupees(amount)} is back in your Fengle credits. Please contact support.` },
  }[kind];
  push.notifyLater(() => push.sendToOwner("customer", customerId, { ...text, data: { type: "refund", kind: "refund_to_source", status: kind, order_id: String(orderId), orderId: String(orderId) } }));
}

/** initiated -> failed, giving the credits back. Idempotent: only the call that flips the status re-credits. Returns true when it did. */
async function markFailed(rowId, failureReason) {
  const done = await db.transaction(async (trx) => {
    const row = await trx("source_refunds").where({ id: rowId }).forUpdate().first();
    if (!row || row.status !== "initiated") return null;
    await wallet.recordEntry({ ownerType: "customer", ownerId: row.customer_id, entryType: "credit", amount: Number(row.amount), reason: "refund_to_source_reversed", relatedOrderId: row.order_id, notes: `Refund to original payment method failed (#${row.id}): credits returned` }, trx);
    await trx("source_refunds").where({ id: rowId }).update({ status: "failed", failed_at: new Date(), failure_reason: String(failureReason || "Refund failed").slice(0, 255), needs_check: false, reversal_ledger_id: await lastLedgerId(trx, row.customer_id) });
    return row;
  });
  if (done) notifyCustomer(done.customer_id, done.order_id, "failed", done.amount);
  return Boolean(done);
}

/** initiated -> processed. Idempotent. */
async function markProcessed(rowId, refundId) {
  const row = await db("source_refunds").where({ id: rowId }).first();
  if (!row) return false;
  const changed = await db("source_refunds").where({ id: rowId, status: "initiated" }).update({ status: "processed", processed_at: new Date(), needs_check: false, ...(refundId && !row.razorpay_refund_id ? { razorpay_refund_id: refundId } : {}) });
  if (changed) notifyCustomer(row.customer_id, row.order_id, "processed", row.amount);
  return Boolean(changed);
}

/**
 * POST /admin/orders/:id/refund-to-source. Returns { status, body }. `admin` = { id }.
 */
async function initiate(orderId, admin, body) {
  const v = validate(body);
  if (v.error) return { status: 400, body: { error: v.error, code: "invalid" } };
  const { amount, reason, ticketRef } = v.value;
  const id = Number(orderId);
  if (!Number.isInteger(id) || id <= 0) return { status: 404, body: { error: "Order not found" } };
  if (busyOrders.has(id)) return { status: 409, body: { error: "A refund for this order is being started right now. Try again in a moment.", code: "busy" } };
  busyOrders.add(id);
  try {
    return await initiateLocked(id, admin, amount, reason, ticketRef);
  } catch (err) {
    if (err instanceof RefundError) return { status: err.status, body: { error: err.message, code: err.code, ...err.extra } };
    throw err;
  } finally {
    busyOrders.delete(id);
  }
}

async function initiateLocked(id, admin, amount, reason, ticketRef) {
  const order = await db("orders").where({ id }).first();
  if (!order) throw new RefundError(404, "not_found", "Order not found");

  const ticket = await db("support_tickets").where({ reference: ticketRef }).first();
  if (!ticket || ticket.customer_id !== order.customer_id) throw new RefundError(400, "ticket_not_found", `${ticketRef} is not a support ticket of this order's customer`);
  if (ticket.order_id && ticket.order_id !== order.id) throw new RefundError(400, "ticket_other_order", `${ticketRef} is about order #${ticket.order_id}, not #${order.id}`);

  const elig = await eligibility(order);
  if (!elig.can_refund_to_source) {
    const words = {
      cash_order: "This order was paid in cash: refunds for it can only go to Fengle credits.",
      credits_order: "This order was paid with Fengle credits: there is no card or UPI payment to refund.",
      not_paid_online: "This order has no captured online payment to refund.",
      razorpay_not_configured: "Online payments (Razorpay) are not set up on this server.",
      fully_refunded: "The whole online payment of this order has already been refunded to the original method.",
      no_credit_balance: "The customer has no Fengle credits left to turn back into a refund.",
      refund_in_progress: "A refund to the original payment method is already in progress for this order. Wait until Razorpay confirms it.",
    };
    throw new RefundError(409, elig.refund_to_source_blocked_reason, words[elig.refund_to_source_blocked_reason] || "This order can't be refunded to the original payment method.");
  }

  // What is really left of the payment, from Razorpay itself (covers refunds made in the Razorpay dashboard too), less our own refunds
  // that Razorpay may not have recorded yet (no refund id).
  let rzp;
  try {
    rzp = await payment.fetchPayment(order.razorpay_payment_id);
  } catch (err) {
    console.error("[source-refund] could not read payment", order.razorpay_payment_id, err && (err.error ? JSON.stringify(err.error) : err.message));
    throw new RefundError(502, "razorpay_unavailable", "Couldn't reach Razorpay to check the payment. Nothing was changed; try again in a few minutes.");
  }
  if (!rzp || rzp.status === "failed" || rzp.status === "created" || rzp.status === "authorized") throw new RefundError(409, "not_paid_online", "Razorpay has no captured payment for this order.");
  const unconfirmed = await db("source_refunds").where({ order_id: id, status: "initiated" }).whereNull("razorpay_refund_id").sum({ s: "amount" }).first();
  const leftAtRazorpay = r2((Number(rzp.amount) - Number(rzp.amount_refunded || 0)) / 100 - Number(unconfirmed.s || 0));
  const max = r2(Math.min(elig.refundable_to_source, leftAtRazorpay));
  if (amount > max) throw new RefundError(409, "amount_too_high", `At most ${rupees(Math.max(0, max))} can be refunded to the original payment method now.`, { refundable_to_source: Math.max(0, max) });

  // Take the credits back and record the refund, in one transaction.
  const rowId = await db.transaction(async (trx) => {
    const customer = await trx("users").where({ id: order.customer_id }).forUpdate().first("wallet_balance");
    if (!customer || Number(customer.wallet_balance) < amount) throw new RefundError(409, "not_enough_credits", "The customer no longer has that much in Fengle credits.");
    await wallet.recordEntry({ ownerType: "customer", ownerId: order.customer_id, entryType: "debit", amount, reason: "refund_to_source", relatedOrderId: id, notes: `Refunded to the original payment method (${ticketRef})` }, trx);
    const debitId = await lastLedgerId(trx, order.customer_id);
    const [newId] = await trx("source_refunds").insert({
      order_id: id, customer_id: order.customer_id, amount, status: "initiated", razorpay_payment_id: order.razorpay_payment_id,
      reason, ticket_ref: ticketRef, support_ticket_id: ticket.id, created_by_admin_id: admin.id, debit_ledger_id: debitId,
    });
    return newId;
  });

  let warning = null;
  try {
    const refund = await payment.refundPayment(order.razorpay_payment_id, amount, { receipt: `srf_${rowId}`, notes: { order_id: String(id), source_refund_id: String(rowId) } });
    await db("source_refunds").where({ id: rowId }).update({ razorpay_refund_id: refund && refund.id ? refund.id : null });
    notifyCustomer(order.customer_id, id, "initiated", amount);
    if (refund && refund.status === "processed") await markProcessed(rowId, refund.id);
  } catch (err) {
    const answered = err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 500;
    const said = err && err.error && err.error.description ? String(err.error.description) : null;
    console.error(`[source-refund] Razorpay refund for order ${id} (#${rowId}) failed:`, err && (err.error ? JSON.stringify(err.error) : err.message));
    if (answered) {
      await markFailed(rowId, said || `Razorpay refused (${err.statusCode})`);
      const row = (await rowsForOrder(id)).find((r) => r.id === rowId);
      return { status: 502, body: { error: `Razorpay refused the refund${said ? `: ${said}` : ""}. ${rupees(amount)} is back in the customer's credits.`, code: "razorpay_refused", refund: presentForAdmin(row) } };
    }
    // No answer: it may or may not have gone through. Keep the credits taken and let the webhook decide.
    await db("source_refunds").where({ id: rowId }).update({ needs_check: true });
    notifyCustomer(order.customer_id, id, "initiated", amount);
    warning = "Razorpay did not answer. The refund may still go through: its status will update when Razorpay confirms it. Check the Razorpay dashboard before trying again.";
  }

  const row = (await rowsForOrder(id)).find((r) => r.id === rowId);
  return { status: warning ? 202 : 201, body: { refund: presentForAdmin(row), ...(warning ? { warning } : {}) } };
}

/**
 * Webhook events refund.processed / refund.failed. Finds our row by the Razorpay refund id, or by the source_refund_id we put in the notes
 * (when the start never got Razorpay's answer). Returns a short result string; refunds we didn't start (dashboard) are 'not_ours'.
 */
async function handleRefundEvent(event, entity) {
  if (!entity || !entity.id) return "no_entity";
  let row = await db("source_refunds").where({ razorpay_refund_id: entity.id }).first();
  const noteId = entity.notes && Number(entity.notes.source_refund_id);
  if (!row && Number.isInteger(noteId) && noteId > 0) {
    row = await db("source_refunds").where({ id: noteId, razorpay_payment_id: entity.payment_id || "" }).first();
    if (row && !row.razorpay_refund_id) await db("source_refunds").where({ id: row.id }).update({ razorpay_refund_id: entity.id });
  }
  if (!row) return "not_ours";
  if (event === "refund.processed") return (await markProcessed(row.id, entity.id)) ? "processed" : "already_settled";
  if (event === "refund.failed") return (await markFailed(row.id, "Razorpay reported the refund failed")) ? "failed_credits_returned" : "already_settled";
  return "ignored";
}

module.exports = { initiate, eligibility, handleRefundEvent, rowsForOrder, forOrdersCustomer, presentForCustomer, presentForAdmin, markFailed, markProcessed, validate, ONLINE_METHODS };
