// Staging seed: everything a tester needs on the separate staging server, from scratch, with NO live data.
//
//   APP_ENV=staging node scripts/seed-staging.js          (the runbook runs it on the staging VM)
//   SEED_CENTER_LAT=22.5726 SEED_CENTER_LNG=88.4340 ...   re-centre the kitchens on the tester's own area first
//
// Safe to re-run. It (1) runs the dev catalog seed (scripts/seed.js: categories, dishes, 7 kitchens, 1 rider), then adds
// (2) two more riders, (3) test customers with Fengle credits, (4) one admin per role. Kitchens and riders are marked as
// having accepted the in-app agreement and as approved, so a tester can go straight to ordering (set STAGING_FRESH_PARTNERS=true to
// leave them fresh and test the agreement + selfie flow instead; the riders also get an approved placeholder Aadhaar, so their documents
// status is complete). Customers 9000000304 / 305 are left WITHOUT the terms popup accepted.
//
// Admin passwords: STAGING_ADMIN_PASSWORD if set, else a random one written to ~/staging-credentials.txt (mode 600). Never printed.
require("dotenv").config();
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const bcrypt = require("bcrypt");

if ((process.env.APP_ENV || "").trim().toLowerCase() !== "staging") {
  console.error("Refusing to run: this seed is for the staging server only (APP_ENV=staging). It would add test accounts and credit.");
  process.exit(1);
}
const { assertStagingIsolated } = require("../src/utils/appEnv");
assertStagingIsolated(); // same isolation rules as the server

const db = require("../src/config/db");
const wallet = require("../src/services/wallet.service");
const CENTER = { lat: Number(process.env.SEED_CENTER_LAT) || 22.58, lng: Number(process.env.SEED_CENTER_LNG) || 88.47 };
const VERSION = 1;

const RIDERS = [
  { name: "Staging Rider 2", phone: "9000000202", vehicle_number: "WB 00 STG 0002", dLat: -0.003, dLng: 0.004 },
  { name: "Staging Rider 3", phone: "9000000203", vehicle_number: "WB 00 STG 0003", dLat: 0.004, dLng: -0.002 },
];
const CUSTOMERS = [
  { name: "Staging Tester 1", phone: "9000000301", terms: true },
  { name: "Staging Tester 2", phone: "9000000302", terms: true },
  { name: "Staging Tester 3", phone: "9000000303", terms: true },
  { name: "Staging Tester 4 (fresh)", phone: "9000000304", terms: false },
  { name: "Staging Tester 5 (fresh)", phone: "9000000305", terms: false },
];
const ADMINS = [
  { name: "Staging Super Admin", email: "super@staging.fengle.test", role: "super_admin" },
  { name: "Staging Ops", email: "ops@staging.fengle.test", role: "ops" },
  { name: "Staging Support", email: "support@staging.fengle.test", role: "support" },
];
// Business-app staff for the first kitchen (9000000101): one person per role, so the permissions can be tried (kitchen staff log in like anyone else).
const STAFF = [
  { name: "Staging Manager", phone: "9000000401", role: "manager" },
  { name: "Staging Kitchen Staff", phone: "9000000402", role: "kitchen" },
  { name: "Staging Order Handler", phone: "9000000403", role: "orders" },
];
const CREDIT = Number(process.env.STAGING_START_CREDIT) || 2000;

async function main() {
  // 1. catalog + kitchens + first rider (idempotent)
  const seed = spawnSync(process.execPath, [path.join(__dirname, "seed.js")], { stdio: "inherit", env: process.env });
  if (seed.status !== 0) throw new Error("scripts/seed.js failed");

  const now = new Date();
  const accepted = process.env.STAGING_FRESH_PARTNERS === "true" ? {} : { agreement_accepted_at: now, agreement_version: VERSION, verification_status: "approved" };

  // 2. riders
  for (const r of RIDERS) {
    const fields = {
      name: r.name, vehicle_type: "bike", vehicle_number: r.vehicle_number, status: "active",
      last_known_lat: Number((CENTER.lat + r.dLat).toFixed(7)), last_known_lng: Number((CENTER.lng + r.dLng).toFixed(7)), ...accepted,
    };
    const existing = await db("riders").where({ phone: r.phone }).first();
    if (existing) await db("riders").where({ id: existing.id }).update(fields);
    else await db("riders").insert({ phone: r.phone, ...fields });
  }
  // agreement/approval for the kitchens and the first rider the dev seed made
  if (Object.keys(accepted).length) {
    await db("restaurants").where("phone", "like", "90000001%").update(accepted);
    await db("riders").where({ phone: "9000000201" }).update(accepted);
  }

  // 3. customers with credit (an existing customer keeps their balance: credit is only set when the account is new)
  for (const c of CUSTOMERS) {
    const terms = c.terms ? { agreement_accepted_at: now, agreement_version: VERSION } : {};
    const existing = await db("users").where({ phone: c.phone }).first();
    if (existing) { await db("users").where({ id: existing.id }).update({ name: c.name, ...terms }); continue; }
    const [id] = await db("users").insert({ phone: c.phone, name: c.name, wallet_balance: 0, ...terms });
    await wallet.recordEntry({ ownerType: "customer", ownerId: id, entryType: "credit", amount: CREDIT, reason: "manual_adjustment", notes: "Staging starting credit" });
  }

  // 4. admins
  const given = process.env.STAGING_ADMIN_PASSWORD || "";
  const password = given || crypto.randomBytes(9).toString("base64url");
  let created = 0;
  for (const a of ADMINS) {
    if (await db("admins").where({ email: a.email }).first()) continue;
    await db("admins").insert({ name: a.name, email: a.email, role: a.role, password_hash: await bcrypt.hash(password, 10) });
    created += 1;
  }
  if (created && !given) {
    const file = path.join(os.homedir(), "staging-credentials.txt");
    fs.writeFileSync(file, `Staging admin password (all three logins): ${password}\n${ADMINS.map((a) => `${a.role}: ${a.email}`).join("\n")}\n`, { mode: 0o600 });
    console.log(`  ${created} admin logins created; the password is in ${file} (not printed)`);
  } else if (created) {
    console.log(`  ${created} admin logins created with STAGING_ADMIN_PASSWORD`);
  } else {
    console.log("  admin logins already exist (password unchanged)");
  }

  // 5. partner documents: the seeded riders get an approved (placeholder) masked Aadhaar, through the same upload + admin review code the
  // partner portal and the admin panel use, so their documents status is "complete" (no "Upload your documents" banner, no routing gate).
  // Skipped with STAGING_FRESH_PARTNERS=true (then the portal flow can be tried), and for a rider that already has an approved Aadhaar.
  if (process.env.STAGING_FRESH_PARTNERS !== "true") {
    const partnerDocuments = require("../src/services/partnerDocuments.service");
    const reviewer = await db("admins").where({ role: "super_admin" }).orderBy("id").first();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");
    for (const rider of await db("riders").where("phone", "like", "90000002%").select("id", "phone")) {
      const has = await db("partner_documents").where({ owner_type: "rider", owner_id: rider.id, doc_type: "aadhaar", status: "approved" }).first();
      if (has) { await partnerDocuments.recomputeValidity("rider", rider.id); continue; }
      const up = await partnerDocuments.upload("rider", rider.id, { doc_type: "aadhaar" }, { buffer: png });
      if (up.status !== 201) throw new Error(`document upload for rider ${rider.phone} failed: ${JSON.stringify(up.body)}`);
      const rv = await partnerDocuments.review(up.body.document.id, reviewer ? reviewer.id : null, "approve");
      if (rv.status !== 200) throw new Error(`document review for rider ${rider.phone} failed: ${JSON.stringify(rv.body)}`);
      console.log(`  rider ${rider.phone}: placeholder Aadhaar uploaded and approved`);
    }
  }

  // 6. staff for the first kitchen
  const staffKitchen = await db("restaurants").where({ phone: "9000000101" }).first();
  if (staffKitchen) {
    for (const s of STAFF) {
      const existing = await db("restaurant_staff").where({ phone: s.phone }).first();
      if (existing) await db("restaurant_staff").where({ id: existing.id }).update({ name: s.name, role: s.role, restaurant_id: staffKitchen.id, is_active: true });
      else await db("restaurant_staff").insert({ restaurant_id: staffKitchen.id, name: s.name, phone: s.phone, role: s.role });
    }
  }

  console.log(`Staging seed done, centred on (${CENTER.lat}, ${CENTER.lng}):`);
  console.log("  kitchens 9000000101-107, riders 9000000201-203, customers 9000000301-305 (credit Rs " + CREDIT + " each when created)");
  console.log("  kitchen 9000000101 also has staff: manager 9000000401, kitchen staff 9000000402, order handler 9000000403");
  console.log("  Log in with the phone and DEMO_LOGIN_OTP (these phones must be listed in DEMO_LOGIN_PHONES).");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
