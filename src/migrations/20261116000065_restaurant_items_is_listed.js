// Two-layer kitchen menu (client, 2026-11-16): an ADMIN first LISTS the dishes a kitchen may sell (is_listed); the kitchen then switches its own
// LISTED dishes on/off (is_available, as before). An unlisted dish does not exist for that kitchen: not on its menu, not in routing, not in the catalog.
// New rows default to NOT listed. Every row that exists today becomes listed and keeps its is_available, so nothing changes for customers on day one.
exports.up = async function (knex) {
  await knex.schema.alterTable("restaurant_items", (table) => {
    table.boolean("is_listed").notNullable().defaultTo(false);
  });
  await knex("restaurant_items").update({ is_listed: true });
};

exports.down = async function (knex) {
  await knex.schema.alterTable("restaurant_items", (table) => {
    table.dropColumn("is_listed");
  });
};
