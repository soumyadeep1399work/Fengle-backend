const db = require("../config/db");
const wallet = require("../services/wallet.service");
const refunds = require("../services/refunds.service");
const adminWebPush = require("../services/adminWebPush.service");
const bank = require("../services/riderBank.service");
const push = require("../services/push.service");
const { paginationParams } = require("../utils/pagination");
const { parseRange } = require("../utils/reportRange");

/**
 * Admin side of customer refunds. Every admin role can read; only super_admin / ops see the full account number and change anything.
 * Bank refunds are transferred BY HAND outside the system and then marked paid here with the transfer reference.
 */
const canSeeAccount = (req) => req.auth.role === "super_admin" || req.auth.role === "ops";

const baseQuery = () => db("order_refunds as r")
  .join("orders as o", "o.id", "r.order_id")
  .join("users as u", "u.id", "r.customer_id")
  .leftJoin("admins as p", "p.id", "r.paid_by_admin_id");
const COLUMNS = ["r.*", "u.name as customer_name", "u.phone as customer_phone", "u.wallet_balance", "o.payment_method", "p.name as paid_by_name"];

async function present(rows, req) {
  const ids = [...new Set(rows.map((r) => r.customer_id))];
  const saved = ids.length ? await db("customer_refund_settings").whereIn("customer_id", ids).whereNotNull("account_type").pluck("customer_id") : [];
  const hasAccount = new Set(saved);
  const full = canSeeAccount(req);
  return rows.map((r) => {
    const number = full && r.method === "bank" && r.account_type === "bank" ? bank.decrypt(r.account_number_enc) : null;
    return {
      id: r.id, order_id: r.order_id, customer_id: r.customer_id, customer_name: r.customer_name, customer_phone: r.customer_phone,
      amount: Number(r.amount), method: r.method, status: r.status, kind: r.kind, reason: r.reason, payment_method: r.payment_method,
      destination: refunds.destinationOf(r),
      account: r.method === "bank" && r.account_type ? {
        type: r.account_type, account_holder_name: r.account_holder_name, upi_id: r.upi_id || null, account_number_last4: r.account_number_last4 || null, ifsc: r.ifsc || null,
        ...(full && r.account_type === "bank" ? { account_number: number, ...(number === null ? { account_number_unavailable: true } : {}) } : {}),
      } : null,
      reference: r.reference || null, paid_at: refunds.iso(r.paid_at), paid_by_name: r.paid_by_name || null, created_at: refunds.iso(r.created_at),
      can_move_to_credits: r.method === "bank" && r.status === "pending",
      can_move_to_bank: r.method === "credits" && r.status === "credited" && refunds.ONLINE_METHODS.includes(r.payment_method) && hasAccount.has(r.customer_id) && Number(r.wallet_balance) >= Number(r.amount),
    };
  });
}

async function one(id, req) {
  const row = await baseQuery().where("r.id", id).first(COLUMNS);
  return row ? (await present([row], req))[0] : null;
}

/** GET /admin/refunds?status=&method=&q=&from=&to=&page=&limit= (newest first) + the totals still to be paid out. */
async function listRefunds(req, res) {
  const { status, method, q, from, to } = req.query;
  if (status && !["credited", "pending", "paid"].includes(status)) return res.status(400).json({ error: "status must be 'credited', 'pending' or 'paid'" });
  if (method && !["credits", "bank"].includes(method)) return res.status(400).json({ error: "method must be 'credits' or 'bank'" });
  let range = {};
  if (from || to) {
    range = parseRange({ from, to });
    if (range.error) return res.status(400).json({ error: range.error });
  }
  const filter = (qb) => {
    if (status) qb.where("r.status", status);
    if (method) qb.where("r.method", method);
    if (range.from) qb.where("r.created_at", ">=", range.from);
    if (range.to) qb.where("r.created_at", "<=", range.to);
    const term = String(q || "").trim();
    if (term) {
      qb.where((w) => {
        w.where("u.name", "like", `%${term}%`).orWhere("u.phone", "like", `%${term}%`).orWhere("r.reference", "like", `%${term}%`);
        if (/^#?\d+$/.test(term)) w.orWhere("r.order_id", Number(term.replace("#", "")));
      });
    }
  };
  const { page, limit, offset } = paginationParams(req);
  const { n } = await baseQuery().modify(filter).count({ n: "*" }).first();
  const rows = await baseQuery().modify(filter).select(COLUMNS).orderBy("r.id", "desc").limit(limit).offset(offset);
  const pending = await db("order_refunds").where({ method: "bank", status: "pending" }).count({ n: "*" }).sum({ s: "amount" }).first();
  res.json({ refunds: await present(rows, req), total: Number(n), page, limit, pending: { count: Number(pending.n), amount: Number(pending.s || 0) } });
}

/** POST /admin/refunds/:id/mark-paid { reference } - the money was transferred by hand. Pushes the customer. */
async function markPaid(req, res) {
  const id = Number(req.params.id);
  const reference = typeof (req.body || {}).reference === "string" ? req.body.reference.trim() : "";
  if (reference.length < 3 || reference.length > 100) return res.status(400).json({ error: "reference is required (3 to 100 characters)", code: "reference_required" });
  const row = Number.isInteger(id) ? await db("order_refunds").where({ id }).first() : null;
  if (!row) return res.status(404).json({ error: "Refund not found" });
  const changed = await db("order_refunds").where({ id, method: "bank", status: "pending" })
    .update({ status: "paid", reference, paid_at: new Date(), paid_by_admin_id: req.auth.id, updated_by_admin_id: req.auth.id });
  if (!changed) return res.status(409).json({ error: "Only a pending bank refund can be marked paid", code: "not_pending" });
  push.notifyLater(() => push.sendToOwner("customer", row.customer_id, {
    title: "Refund sent",
    body: `Your refund of ${refunds.rupees(row.amount)} for order #${row.order_id} has been sent to ${refunds.destinationOf(row) || "your account"}. Reference: ${reference}`,
    data: { type: "order_update", orderId: row.order_id },
  }));
  res.json({ refund: await one(id, req) });
}

/** POST /admin/refunds/:id/move-to-credits - a pending bank refund goes into the wallet instead. */
async function moveToCredits(req, res) {
  const id = Number(req.params.id);
  const row = Number.isInteger(id) ? await db("order_refunds").where({ id }).first() : null;
  if (!row) return res.status(404).json({ error: "Refund not found" });
  const done = await db.transaction(async (trx) => {
    const changed = await trx("order_refunds").where({ id, method: "bank", status: "pending" }).update({
      method: "credits", status: "credited", updated_by_admin_id: req.auth.id,
      account_type: null, account_holder_name: null, upi_id: null, account_number_enc: null, account_number_last4: null, ifsc: null,
    });
    if (!changed) return false;
    await wallet.recordCustomerRefund(row.customer_id, row.order_id, Number(row.amount), row.reason || "Refund moved to Fengle credits", trx);
    return true;
  });
  if (!done) return res.status(409).json({ error: "Only a pending bank refund can be moved to credits", code: "not_pending" });
  push.notifyLater(() => push.sendToOwner("customer", row.customer_id, {
    title: "Refund added to Fengle credits", body: `Your refund of ${refunds.rupees(row.amount)} for order #${row.order_id} has been added to your Fengle credits.`, data: { type: "order_update", orderId: row.order_id },
  }));
  res.json({ refund: await one(id, req) });
}

/**
 * POST /admin/refunds/:id/move-to-bank - a credited refund goes to the customer's saved account instead: only money paid online, only while
 * the wallet still holds the amount (it is taken out again), and only with a saved account. It becomes pending (pay it, then mark paid).
 */
async function moveToBank(req, res) {
  const id = Number(req.params.id);
  const row = Number.isInteger(id) ? await db("order_refunds").where({ id }).first() : null;
  if (!row) return res.status(404).json({ error: "Refund not found" });
  if (row.method !== "credits" || row.status !== "credited") return res.status(409).json({ error: "Only a credited refund can be moved to the bank", code: "not_credited" });
  const order = await db("orders").where({ id: row.order_id }).first("payment_method");
  if (!refunds.ONLINE_METHODS.includes(order.payment_method)) {
    return res.status(409).json({ error: "Only money paid online (UPI or card) can be refunded to a bank. This order stays in Fengle credits.", code: "not_eligible" });
  }
  const settings = await refunds.settingsRow(row.customer_id);
  if (!settings || !settings.account_type) return res.status(409).json({ error: "The customer has no saved UPI id or bank account", code: "account_required" });

  const result = await db.transaction(async (trx) => {
    const user = await trx("users").where({ id: row.customer_id }).forUpdate().first("wallet_balance");
    if (Number(user.wallet_balance) < Number(row.amount)) return "insufficient";
    const changed = await trx("order_refunds").where({ id, method: "credits", status: "credited" })
      .update({ method: "bank", status: "pending", updated_by_admin_id: req.auth.id, ...refunds.snapshotOf(settings) });
    if (!changed) return "changed";
    await wallet.recordEntry({
      ownerType: "customer", ownerId: row.customer_id, entryType: "debit", amount: Number(row.amount), reason: "manual_adjustment",
      relatedOrderId: row.order_id, notes: `Refund for order #${row.order_id} moved to bank / UPI`,
    }, trx);
    return "ok";
  });
  if (result === "insufficient") return res.status(409).json({ error: "The customer has already used some of these credits: the wallet no longer holds the amount", code: "insufficient_wallet" });
  if (result === "changed") return res.status(409).json({ error: "This refund changed meanwhile. Reload and try again.", code: "not_credited" });
  adminWebPush.notifyPendingRefund(id); // it is waiting to be paid again (after the commit above)
  res.json({ refund: await one(id, req) });
}

module.exports = { listRefunds, markPaid, moveToCredits, moveToBank };
