const db = require("../config/db");
const refunds = require("../services/refunds.service");
const { paginationParams } = require("../utils/pagination");
const { parseRange } = require("../utils/reportRange");

/**
 * Admin view of customer refunds, read-only for every admin role: refunds always go to Fengle credits, so there is nothing to pay or move.
 * The response keeps the earlier shape (account null, can_move_* false, pending zero) so the panel page needs no change to keep working.
 */
const baseQuery = () => db("order_refunds as r")
  .join("orders as o", "o.id", "r.order_id")
  .join("users as u", "u.id", "r.customer_id");
const COLUMNS = ["r.*", "u.name as customer_name", "u.phone as customer_phone", "o.payment_method"];

const present = (r) => ({
  id: r.id, order_id: r.order_id, customer_id: r.customer_id, customer_name: r.customer_name, customer_phone: r.customer_phone,
  amount: Number(r.amount), method: r.method, status: r.status, kind: r.kind, reason: r.reason, payment_method: r.payment_method,
  destination: null, account: null, reference: r.reference || null, paid_at: refunds.iso(r.paid_at), paid_by_name: null,
  created_at: refunds.iso(r.created_at), can_move_to_credits: false, can_move_to_bank: false,
});

/** GET /admin/refunds?status=&method=&q=&from=&to=&page=&limit= (newest first). */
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
  res.json({ refunds: rows.map(present), total: Number(n), page, limit, pending: { count: 0, amount: 0 } });
}

module.exports = { listRefunds };
