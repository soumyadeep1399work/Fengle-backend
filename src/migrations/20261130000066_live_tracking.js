// Phase 2 live delivery tracking (GET /orders/:id/tracking).
// riders: when we RECEIVED the last position (server clock, for its age), the device's own time for it (to ignore pings that arrive out of
// order) and the heading. orders.accepted_at: when the kitchen accepted (the start of the preparation estimate; null on older orders).
// order_tracking: one row per tracked order - the first arrival estimate the customer was given (for "delayed") and the cached Google route
// with its cost counters (so a poll never means a Routes call).
exports.up = async function (knex) {
  await knex.schema.alterTable("riders", (table) => {
    table.datetime("last_location_at", { precision: 3 }).nullable();
    table.datetime("last_location_recorded_at", { precision: 3 }).nullable();
    table.decimal("last_location_heading", 5, 2).nullable();
  });
  await knex.schema.alterTable("orders", (table) => {
    table.datetime("accepted_at").nullable();
  });
  await knex.schema.createTable("order_tracking", (table) => {
    table.integer("order_id").unsigned().notNullable().primary().references("id").inTable("orders").onDelete("CASCADE");
    table.datetime("first_arrival_at", { precision: 3 }).nullable();
    table.text("route_polyline", "mediumtext").nullable();
    table.integer("route_distance_m").unsigned().nullable();
    table.integer("route_duration_s").unsigned().nullable();
    table.datetime("route_fetched_at", { precision: 3 }).nullable();
    table.datetime("route_attempted_at", { precision: 3 }).nullable();
    table.integer("route_attempts").unsigned().notNullable().defaultTo(0);
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists("order_tracking");
  await knex.schema.alterTable("orders", (table) => { table.dropColumn("accepted_at"); });
  await knex.schema.alterTable("riders", (table) => {
    table.dropColumn("last_location_at");
    table.dropColumn("last_location_recorded_at");
    table.dropColumn("last_location_heading");
  });
};
