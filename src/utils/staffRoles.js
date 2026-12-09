// What each person at a kitchen may do (Business app, 2026-12-09). The OWNER (the restaurants row's own login) has every permission; staff get the
// permissions of their role. Enforced server-side by middleware/auth.middleware.js: a route declares the permission it needs
// (requireAuth([...], { permission: "orders" })) and a staff token without it gets 403 { code: "permission_denied" }. A route that declares
// none is closed to staff (secure by default); `permission: "*"` means any signed-in person.
//
//   orders        see and work orders (accept, reject, acknowledge, start preparing, mark ready), the alarm pushes
//   menu          the kitchen's menu: add / edit dishes, categories, photo uploads
//   availability  online / offline, temporary closure, per-dish stock switch
//   reports       sales figures and report downloads
//   payouts       what Fengle owes the kitchen and the payments made
//   bank          the payout bank account
//   ratings       customer ratings
//   support       support tickets
//   staff         manage staff (owner only)
//   documents     KYC / licence uploads (owner only)
//   agreement     the in-app agreement + selfie (owner only: the restaurant signs once, staff never do)
const PERMISSIONS = ["orders", "menu", "availability", "reports", "payouts", "bank", "ratings", "support", "staff", "documents", "agreement"];

const ROLE_PERMISSIONS = {
  manager: ["orders", "menu", "availability", "reports", "payouts", "ratings", "support"], // everything except bank and staff (and the owner-only ones)
  kitchen: ["orders", "menu", "availability"],
  orders: ["orders"],
};

const ROLES = Object.keys(ROLE_PERMISSIONS);
const ROLE_LABELS = { owner: "Owner", manager: "Restaurant Manager", kitchen: "Kitchen Staff", orders: "Order Handler" };

/** The permission list for a role; "owner" (or anything unknown to be the owner) gets all of them. */
function permissionsFor(role) {
  if (role === "owner") return [...PERMISSIONS];
  return [...(ROLE_PERMISSIONS[role] || [])];
}

module.exports = { PERMISSIONS, ROLE_PERMISSIONS, ROLES, ROLE_LABELS, permissionsFor };
