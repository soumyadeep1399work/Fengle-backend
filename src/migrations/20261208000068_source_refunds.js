// Refund to the original payment method (owner's decision 2026-12-08). A customer whose money is in Fengle credits may, after talking to
// support, get it back to the UPI / card they paid with: a super admin starts it on an order that was paid online through Razorpay, the
// same amount is taken back out of the customer's credits (no double payment) and Razorpay refunds the payment. No bank details are ever
// asked for or stored: Razorpay sends it back to wherever it came from.
//
//  source_refunds: one row per refund started. status initiated -> processed (Razorpay webhook refund.processed) or failed (Razorpay said no,
//  at once or by webhook refund.failed: the credits are given back, once). The row is also the audit record (who, why, which ticket).
//  wallet_ledger.reason gains refund_to_source (customer debit) and refund_to_source_reversed (credit when it failed).
const NEW_REASONS = ["refund_to_source", "refund_to_source_reversed"];

async function ledgerReasons(knex) {
  const [rows] = await knex.raw("SHOW COLUMNS FROM wallet_ledger LIKE 'reason'");
  return rows[0].Type.match(/^enum\((.*)\)$/i)[1].split(",").map((v) => v.trim().replace(/^'|'$/g, ""));
}

exports.up = async function (knex) {
  const current = await ledgerReasons(knex);
  const missing = NEW_REASONS.filter((r) => !current.includes(r));
  if (missing.length) await knex.raw(`ALTER TABLE wallet_ledger MODIFY reason ENUM(${[...current, ...missing].map((v) => `'${v}'`).join(",")}) NOT NULL`);

  await knex.schema.createTable("source_refunds", (table) => {
    table.increments("id").primary();
    table.integer("order_id").unsigned().notNullable().references("id").inTable("orders").onDelete("CASCADE");
    table.integer("customer_id").unsigned().notNullable();
    table.decimal("amount", 10, 2).notNullable();
    table.enu("status", ["initiated", "processed", "failed"]).notNullable().defaultTo("initiated");
    table.string("razorpay_payment_id", 100).notNullable();
    table.string("razorpay_refund_id", 100).nullable().unique();
    table.string("reason", 500).notNullable();
    table.string("ticket_ref", 20).notNullable();
    table.integer("support_ticket_id").unsigned().nullable().references("id").inTable("support_tickets").onDelete("SET NULL");
    table.integer("created_by_admin_id").unsigned().nullable().references("id").inTable("admins").onDelete("SET NULL");
    table.string("failure_reason", 255).nullable();
    table.boolean("needs_check").notNullable().defaultTo(false); // Razorpay did not answer when it was started: the webhook settles it
    table.integer("debit_ledger_id").unsigned().nullable();
    table.integer("reversal_ledger_id").unsigned().nullable();
    table.datetime("processed_at").nullable();
    table.datetime("failed_at").nullable();
    table.timestamps(true, true);
    table.index(["order_id"]);
    table.index(["customer_id"]);
    table.index(["status"]);
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists("source_refunds");
  await knex("wallet_ledger").whereIn("reason", NEW_REASONS).delete();
  const current = (await ledgerReasons(knex)).filter((v) => !NEW_REASONS.includes(v));
  await knex.raw(`ALTER TABLE wallet_ledger MODIFY reason ENUM(${current.map((v) => `'${v}'`).join(",")}) NOT NULL`);
};
