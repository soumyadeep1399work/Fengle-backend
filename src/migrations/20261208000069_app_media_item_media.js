// Customer-app media (2026-12-08, client request):
//  - app_media: one row per app-wide media slot. Today only 'making_video' (the "making of your food" video every customer sees while
//    their order is being prepared), set by an admin.
//  - item_media: a slideshow of videos and photos per dish (items row), shown above the dish's description in the Customer app.
// Files live in the PUBLIC bucket (like dish photos) under a new random key per upload; storage_key / poster_key are kept so a
// replaced or deleted file can be removed from the bucket.
exports.up = async function (knex) {
  await knex.schema.createTable("app_media", (t) => {
    t.increments("id").primary();
    t.string("slot", 50).notNullable().unique(); // 'making_video'
    t.string("url", 500).notNullable();
    t.string("storage_key", 255).nullable();
    t.string("poster_url", 500).nullable();
    t.string("poster_key", 255).nullable();
    t.integer("size_bytes").unsigned().nullable();
    t.integer("updated_by_admin_id").unsigned().nullable().references("id").inTable("admins").onDelete("SET NULL");
    t.timestamps(true, true);
  });

  await knex.schema.createTable("item_media", (t) => {
    t.increments("id").primary();
    t.integer("item_id").unsigned().notNullable().references("id").inTable("items").onDelete("CASCADE");
    t.enu("kind", ["video", "photo"]).notNullable();
    t.string("url", 500).notNullable();
    t.string("storage_key", 255).nullable();
    t.string("poster_url", 500).nullable();
    t.string("poster_key", 255).nullable();
    t.integer("size_bytes").unsigned().nullable();
    t.integer("sort_order").unsigned().notNullable().defaultTo(0);
    t.integer("created_by_admin_id").unsigned().nullable().references("id").inTable("admins").onDelete("SET NULL");
    t.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    t.index(["item_id", "sort_order"]);
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists("item_media");
  await knex.schema.dropTableIfExists("app_media");
};
