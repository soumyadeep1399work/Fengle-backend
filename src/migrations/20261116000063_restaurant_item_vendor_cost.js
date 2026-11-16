// Per-kitchen price paid to the kitchen (vendor cost): the same dish can cost Fengle Rs 60 at one kitchen and Rs 70 at another.
// restaurant_items.vendor_cost is the OVERRIDE for that kitchen; NULL = use items.vendor_cost (today's behaviour, so nothing changes until an admin sets one).
// updated_by_admin_id: who last changed this kitchen's menu row through the admin kitchen-menu endpoint (null for kitchen self-service toggles).
exports.up = async function (knex) {
  await knex.schema.alterTable("restaurant_items", (table) => {
    table.decimal("vendor_cost", 10, 2).nullable();
    table.integer("updated_by_admin_id").unsigned().nullable().references("id").inTable("admins").onDelete("SET NULL");
  });
};

exports.down = async function (knex) {
  await knex.schema.alterTable("restaurant_items", (table) => {
    table.dropForeign("updated_by_admin_id");
    table.dropColumn("updated_by_admin_id");
    table.dropColumn("vendor_cost");
  });
};
