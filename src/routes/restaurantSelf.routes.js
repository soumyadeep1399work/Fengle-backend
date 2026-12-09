const express = require("express");
const { requireAuth } = require("../middleware/auth.middleware");
const { parseSelfie } = require("../middleware/selfieUpload.middleware");
const { parseSupportAttachments } = require("../middleware/supportUpload.middleware");
const restaurantController = require("../controllers/restaurant.controller");
const kitchenEarnings = require("../controllers/kitchenEarnings.controller");
const kitchenStaff = require("../controllers/kitchenStaff.controller");
const kitchenNotifications = require("../controllers/kitchenNotifications.controller");
const kitchenSupport = require("../controllers/partnerSupport.controller").forPartner("restaurant");

const router = express.Router();

// The logged-in restaurant's own data. Mounted before catalog.routes.js so
// "me" can never be mistaken for a :restaurantId. (The stock toggle,
// PATCH /restaurants/:restaurantId/items/:itemId/availability, lives in
// catalog.routes.js and is a different method/depth, so there's no clash.)
//
// Every route names the permission a STAFF member needs (utils/staffRoles.js); the owner always passes, and a staff token on a route that
// names none is refused. "*" = any signed-in person.
router.get("/me", requireAuth(["restaurant"], { allowUnverified: true, permission: "*" }), restaurantController.getMyRestaurant);
router.patch("/me/availability", requireAuth(["restaurant"], { permission: "availability" }), restaurantController.setMyAvailability); // behind the verification gate
router.get("/me/availability/history", requireAuth(["restaurant"], { permission: "availability" }), restaurantController.getMyAvailabilityHistory);
// Partner support (tickets with a reply thread + screenshots). allowUnverified: a kitchen under review or denied can still ask for help.
const supportAuth = requireAuth(["restaurant"], { allowUnverified: true, permission: "support" });
router.post("/me/support-tickets", supportAuth, parseSupportAttachments, kitchenSupport.createTicket);
router.get("/me/support-tickets", supportAuth, kitchenSupport.listTickets);
router.get("/me/support-tickets/:id", supportAuth, kitchenSupport.getTicket);
router.post("/me/support-tickets/:id/messages", supportAuth, parseSupportAttachments, kitchenSupport.addMessage);
router.get("/me/support-tickets/:id/attachments/:attachmentId", supportAuth, kitchenSupport.getAttachment);
// Sales & Earnings (day-level aggregates of the kitchen's own data) and signed download links. Behind the verification gate.
router.get("/me/ratings", requireAuth(["restaurant"], { allowUnverified: true, permission: "ratings" }), restaurantController.getMyRatings); // read-only, own data: no gate needed
router.get("/me/sales", requireAuth(["restaurant"], { permission: "reports" }), kitchenEarnings.sales);
router.get("/me/payouts", requireAuth(["restaurant"], { permission: "payouts" }), kitchenEarnings.payouts);
router.post("/me/downloads", requireAuth(["restaurant"], { permission: "reports" }), kitchenEarnings.createDownload);
router.get("/me/dashboard", requireAuth(["restaurant"], { permission: "orders" }), kitchenEarnings.dashboard); // today's orders by status; money only with the payouts permission
router.put("/me/bank-account", requireAuth(["restaurant"], { permission: "bank" }), restaurantController.putMyBankAccount);
router.get("/me/menu", requireAuth(["restaurant"], { permission: "menu" }), restaurantController.getMyMenu);
router.get("/me/category-options", requireAuth(["restaurant"], { permission: "menu" }), restaurantController.getCategoryOptions);
router.post("/me/categories", requireAuth(["restaurant"], { permission: "menu" }), restaurantController.addMyCategory);
router.post("/me/accept-agreement", requireAuth(["restaurant"], { allowUnverified: true, permission: "agreement" }), parseSelfie, restaurantController.acceptRestaurantAgreement);

// Staff accounts: the OWNER only (no staff role carries the "staff" permission). Behind the verification gate like the rest of the kitchen's tools.
const staffAuth = requireAuth(["restaurant"], { permission: "staff" });
router.get("/me/staff", staffAuth, kitchenStaff.list);
router.post("/me/staff", staffAuth, kitchenStaff.create);
router.patch("/me/staff/:id", staffAuth, kitchenStaff.update);
router.delete("/me/staff/:id", staffAuth, kitchenStaff.remove);

// Notification history (the pushes sent to this kitchen, 30 days) with a read state per person.
const notifAuth = requireAuth(["restaurant"], { allowUnverified: true, permission: "*" });
router.get("/me/notifications", notifAuth, kitchenNotifications.list);
router.post("/me/notifications/read", notifAuth, kitchenNotifications.markRead);

module.exports = router;
