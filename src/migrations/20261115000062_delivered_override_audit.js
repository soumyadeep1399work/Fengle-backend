// Admin "mark delivered (OTP issue)" override audit: who forced the delivery, why, and when. All null on a normally delivered order.
exports.up = async function (knex) {
  await knex.schema.alterTable("orders", (table) => {
    table.integer("delivered_override_by_admin_id").unsigned().nullable().references("id").inTable("admins").onDelete("SET NULL");
    table.string("delivered_override_reason", 300).nullable();
    table.timestamp("delivered_override_at").nullable();
  });
};

exports.down = async function (knex) {
  await knex.schema.alterTable("orders", (table) => {
    table.dropForeign("delivered_override_by_admin_id");
    table.dropColumn("delivered_override_by_admin_id");
    table.dropColumn("delivered_override_reason");
    table.dropColumn("delivered_override_at");
  });
};
