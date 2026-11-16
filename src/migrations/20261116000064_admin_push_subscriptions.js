// Browser Web Push subscriptions of admin-panel users (service worker, standard Web Push / VAPID). One row per browser; the endpoint is the
// push service URL the browser handed out (unique). A browser that signs in as another admin is re-bound to that admin (upsert by endpoint).
// last_success_at: the last time a push to this browser was accepted by the push service.
exports.up = async function (knex) {
  await knex.schema.createTable("admin_push_subscriptions", (table) => {
    table.increments("id").primary();
    table.integer("admin_id").unsigned().notNullable().references("id").inTable("admins").onDelete("CASCADE");
    table.string("endpoint", 700).notNullable().unique(); // push service URLs are 100-300 chars; 700 keeps the unique index inside InnoDB's limit
    table.string("p256dh", 255).notNullable();
    table.string("auth", 255).notNullable();
    table.string("user_agent", 255).nullable();
    table.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    table.timestamp("last_success_at").nullable();
    table.index("admin_id");
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists("admin_push_subscriptions");
};
