// Customer refund choice (client, 2026-12-04): refunds go to Fengle credits (default, unchanged) or to the customer's bank / UPI, which an
// admin transfers by hand and marks paid.
//  customer_refund_settings: the customer's choice and saved payout account (account number encrypted, only the last 4 kept readable).
//  order_refunds: one row per refund. Bank ones carry a SNAPSHOT of the account at the time (what the admin must pay), credits ones are
//  already in the wallet. Existing wallet refunds are copied in so the order history, finance and kitchen reports have one source.
const DROPPED_NOTE = "Item(s) unavailable at accept time"; // wallet.DROPPED_ITEMS_REFUND_NOTE at the time of this migration

exports.up = async function (knex) {
  await knex.schema.createTable("customer_refund_settings", (table) => {
    table.integer("customer_id").unsigned().notNullable().primary().references("id").inTable("users").onDelete("CASCADE");
    table.enu("method", ["credits", "bank"]).notNullable().defaultTo("credits");
    table.enu("account_type", ["upi", "bank"]).nullable();
    table.string("account_holder_name", 100).nullable();
    table.string("upi_id", 320).nullable();
    table.text("account_number_enc").nullable();
    table.string("account_number_last4", 4).nullable();
    table.string("ifsc", 11).nullable();
    table.datetime("updated_at").nullable();
  });
  await knex.schema.createTable("order_refunds", (table) => {
    table.increments("id").primary();
    table.integer("order_id").unsigned().notNullable().references("id").inTable("orders").onDelete("CASCADE");
    table.integer("customer_id").unsigned().notNullable().index();
    table.decimal("amount", 10, 2).notNullable();
    table.enu("method", ["credits", "bank"]).notNullable();
    table.enu("status", ["credited", "pending", "paid"]).notNullable();
    table.string("kind", 20).notNullable(); // dropped_items | customer_cancel | admin_cancel | no_kitchen | late_payment | other
    table.string("reason", 255).nullable();
    table.enu("account_type", ["upi", "bank"]).nullable();
    table.string("account_holder_name", 100).nullable();
    table.string("upi_id", 320).nullable();
    table.text("account_number_enc").nullable();
    table.string("account_number_last4", 4).nullable();
    table.string("ifsc", 11).nullable();
    table.string("reference", 100).nullable();
    table.datetime("paid_at").nullable();
    table.integer("paid_by_admin_id").unsigned().nullable().references("id").inTable("admins").onDelete("SET NULL");
    table.integer("updated_by_admin_id").unsigned().nullable().references("id").inTable("admins").onDelete("SET NULL");
    table.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    table.index(["order_id"]);
    table.index(["status", "method"]);
  });

  await knex.raw(
    `INSERT INTO order_refunds (order_id, customer_id, amount, method, status, kind, reason, created_at)
     SELECT w.related_order_id, w.owner_id, w.amount, 'credits', 'credited',
       CASE WHEN w.notes = ? THEN 'dropped_items'
            WHEN w.notes = 'Customer cancellation' THEN 'customer_cancel'
            WHEN w.notes LIKE 'Admin cancellation%' THEN 'admin_cancel'
            WHEN w.notes = 'No restaurant available to fulfil order' THEN 'no_kitchen'
            WHEN w.notes = 'Payment received after the order was cancelled' THEN 'late_payment'
            ELSE 'other' END,
       LEFT(w.notes, 255), w.created_at
     FROM wallet_ledger w JOIN orders o ON o.id = w.related_order_id
     WHERE w.owner_type = 'customer' AND w.reason = 'order_refund' AND w.entry_type = 'credit'
     ORDER BY w.id`,
    [DROPPED_NOTE]
  );
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists("order_refunds");
  await knex.schema.dropTableIfExists("customer_refund_settings");
};
