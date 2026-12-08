// Home hero banners (2026-12-08, client request; the user's decisions): full-width slides at the top of the Customer app's Home, videos
// or photos set by an admin, each with a tap action, an on/off switch and an optional start/end time. They replace the app's automatic
// coupon/category banner. Files are in the PUBLIC bucket under media/<uuid> (see appMedia.controller.js).
exports.up = async function (knex) {
  await knex.schema.createTable("home_banners", (t) => {
    t.increments("id").primary();
    t.enu("kind", ["video", "photo"]).notNullable();
    t.string("url", 500).notNullable();
    t.string("storage_key", 255).nullable();
    t.string("poster_url", 500).nullable();
    t.string("poster_key", 255).nullable();
    t.integer("size_bytes").unsigned().nullable();
    t.enu("action_type", ["none", "category", "item", "offers"]).notNullable().defaultTo("none");
    t.integer("action_target").unsigned().nullable(); // category id or item id
    t.datetime("starts_at").nullable(); // both null = shown while switched on
    t.datetime("ends_at").nullable();
    t.boolean("is_active").notNullable().defaultTo(true);
    t.integer("sort_order").unsigned().notNullable().defaultTo(0);
    t.integer("updated_by_admin_id").unsigned().nullable().references("id").inTable("admins").onDelete("SET NULL");
    t.timestamps(true, true);
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists("home_banners");
};
