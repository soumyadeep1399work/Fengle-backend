// Business (Restaurant) app, new design (2026-12-09, client request; the user's decisions relayed by the Restaurant app session):
//  - restaurant_staff: people an owner adds to their kitchen (manager / kitchen / order handler). They log in with their own phone through the
//    same OTP flow; the token is the KITCHEN's (id = restaurant id) plus staff_id, so every existing route keeps working, and what each role
//    may do is enforced by the permission gate in middleware/auth.middleware.js. A phone is unique across staff and owners.
//  - device_tokens.staff_id: which person a push token belongs to (null = the owner), so pushes can go to the people who may see them.
//  - order_kitchen_actions: WHO at the kitchen acknowledged / accepted / rejected / started / marked ready (admin audit). The name is
//    snapshotted so deleting a staff member never loses it.
//  - orders.special_instructions: the customer's note to the kitchen ("No onion"), <= 200 characters.
//  - restaurants.closed_from / closed_until / closure_reason: a temporary closure the kitchen sets itself; it reopens on its own.
//  - restaurant_availability_history.source / staff_id / note: who changed it and why (kitchen | admin | closure).
//  - restaurant_notifications (+ _reads): a 30-day log of the pushes sent to a kitchen, with a read state per person.
exports.up = async function (knex) {
  await knex.schema.createTable("restaurant_staff", (t) => {
    t.increments("id").primary();
    t.integer("restaurant_id").unsigned().notNullable().references("id").inTable("restaurants").onDelete("CASCADE");
    t.string("name", 80).notNullable();
    t.string("phone", 15).notNullable().unique();
    t.enu("role", ["manager", "kitchen", "orders"]).notNullable();
    t.boolean("is_active").notNullable().defaultTo(true);
    t.timestamp("last_login_at").nullable();
    t.timestamps(true, true);
    t.index(["restaurant_id"]);
  });

  await knex.schema.alterTable("device_tokens", (t) => {
    t.integer("staff_id").unsigned().nullable();
    t.index(["owner_type", "owner_id", "staff_id"]);
  });

  await knex.schema.createTable("order_kitchen_actions", (t) => {
    t.increments("id").primary();
    t.integer("order_id").unsigned().notNullable().references("id").inTable("orders").onDelete("CASCADE");
    t.integer("restaurant_id").unsigned().notNullable();
    t.integer("staff_id").unsigned().nullable(); // null = the owner
    t.string("staff_name", 80).nullable();
    t.enu("action", ["acknowledged", "accepted", "rejected", "started_preparing", "ready"]).notNullable();
    t.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    t.index(["order_id", "created_at"]);
  });

  await knex.schema.alterTable("orders", (t) => {
    t.string("special_instructions", 200).nullable();
  });

  await knex.schema.alterTable("restaurants", (t) => {
    t.datetime("closed_from").nullable();
    t.datetime("closed_until").nullable();
    t.string("closure_reason", 200).nullable();
  });

  await knex.schema.alterTable("restaurant_availability_history", (t) => {
    t.string("source", 12).nullable(); // kitchen | admin | closure (null on old rows: derived from changed_by)
    t.integer("staff_id").unsigned().nullable();
    t.string("note", 200).nullable();
  });

  await knex.schema.createTable("restaurant_notifications", (t) => {
    t.increments("id").primary();
    t.integer("restaurant_id").unsigned().notNullable().references("id").inTable("restaurants").onDelete("CASCADE");
    t.string("type", 40).nullable();
    t.string("title", 200).notNullable();
    t.string("body", 500).notNullable();
    t.json("data").nullable();
    t.string("permission", 20).notNullable().defaultTo("orders"); // who may see it: people whose role has this permission (owner always)
    t.timestamp("created_at").notNullable().defaultTo(knex.fn.now());
    t.index(["restaurant_id", "created_at"]);
  });

  await knex.schema.createTable("restaurant_notification_reads", (t) => {
    t.integer("notification_id").unsigned().notNullable().references("id").inTable("restaurant_notifications").onDelete("CASCADE");
    t.integer("staff_id").unsigned().notNullable().defaultTo(0); // 0 = the owner
    t.timestamp("read_at").notNullable().defaultTo(knex.fn.now());
    t.primary(["notification_id", "staff_id"]);
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists("restaurant_notification_reads");
  await knex.schema.dropTableIfExists("restaurant_notifications");
  await knex.schema.alterTable("restaurant_availability_history", (t) => {
    t.dropColumn("source");
    t.dropColumn("staff_id");
    t.dropColumn("note");
  });
  await knex.schema.alterTable("restaurants", (t) => {
    t.dropColumn("closed_from");
    t.dropColumn("closed_until");
    t.dropColumn("closure_reason");
  });
  await knex.schema.alterTable("orders", (t) => {
    t.dropColumn("special_instructions");
  });
  await knex.schema.dropTableIfExists("order_kitchen_actions");
  await knex.schema.alterTable("device_tokens", (t) => {
    t.dropIndex(["owner_type", "owner_id", "staff_id"]);
    t.dropColumn("staff_id");
  });
  await knex.schema.dropTableIfExists("restaurant_staff");
};
