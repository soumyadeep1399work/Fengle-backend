const express = require("express");
const { requireAuth, requireRole } = require("../middleware/auth.middleware");
const adminController = require("../controllers/admin.controller");
const adminOrders = require("../controllers/adminOrders.controller");
const adminCustomers = require("../controllers/adminCustomers.controller");
const adminCategories = require("../controllers/adminCategories.controller");
const adminCoupons = require("../controllers/adminCoupons.controller");
const adminSupport = require("../controllers/adminSupport.controller");
const adminPartnerSupport = require("../controllers/adminPartnerSupport.controller");
const { parseSupportAttachments } = require("../middleware/supportUpload.middleware");
const onboardingSlides = require("../controllers/onboardingSlides.controller");
const appNotices = require("../controllers/appNotices.controller");
const adminAdmins = require("../controllers/adminAdmins.controller");
const adminSettings = require("../controllers/adminSettings.controller");
const adminCod = require("../controllers/adminCod.controller");
const adminFinance = require("../controllers/adminFinance.controller");
const adminNotifications = require("../controllers/adminNotifications.controller");
const adminShipping = require("../controllers/adminShipping.controller");
const adminRestSettlement = require("../controllers/adminRestaurantSettlement.controller");
const adminPush = require("../controllers/adminPush.controller");
const adminRefunds = require("../controllers/adminRefunds.controller");
const partnerDocuments = require("../controllers/partnerDocuments.controller");
const adminHealth = require("../controllers/adminHealth.controller");
const appMedia = require("../controllers/appMedia.controller");
const { mediaUpload } = require("../middleware/mediaUpload.middleware");

const router = express.Router();

router.use(requireAuth(["admin"]));

// Role matrix (Admin Panel RBAC, 2026-10-05). Every admin GET is open to all roles except
// customers/export.csv and /admin/admins. Writes:
//   super_admin - everything
//   ops         - orders (cancel, reassign, mark-delivered override), restaurants, riders (status, selfie review), catalog,
//                 customer block/unblock; NOT settlement, wallet credit, coupons, CSV export, admin management
//   support     - POST /orders/:id/cancel only
// requireRole answers 403 { code: "forbidden_role" }.
const superOnly = requireRole("super_admin");
const staff = requireRole("super_admin", "ops");

router.get("/dashboard", adminController.dashboardSummary);

// System health (read-only checks of the server, database, storage, SMS, payments, certificates, AWS cost): super_admin only.
router.get("/health", superOnly, adminHealth.getHealth);

// Orders
router.get("/orders", adminOrders.listOrders);
router.get("/orders/:id", adminOrders.getOrder);
router.post("/orders/:id/cancel", adminOrders.cancelOrder);
router.post("/orders/:id/reassign-rider", staff, adminOrders.reassignRider);
router.post("/orders/:id/mark-delivered", staff, adminOrders.markDelivered);
router.post("/orders/:id/refund-to-source", superOnly, adminOrders.refundToSource); // money back to the original UPI / card (Razorpay)

// Riders
router.get("/riders", adminController.listRiders);
router.get("/riders/:id", adminController.getRider);
router.get("/riders/:id/agreement-selfie", adminController.getRiderAgreementSelfie);
router.post("/riders/:id/verification", staff, adminController.reviewRiderVerification);
router.patch("/riders/:id", staff, adminController.updateRiderStatus);
router.post("/riders/:riderId/settle", superOnly, adminController.settleRider);

// COD cash: record what riders hand over (ops + super_admin); the history and the reconciliation report are open to every role.
router.post("/riders/:id/cash-handovers", staff, adminCod.createCashHandover);
router.get("/cash-handovers", adminCod.listCashHandovers);
router.get("/cod/reconciliation", adminCod.codReconciliation);
router.get("/cod/reconciliation.csv", adminCod.codReconciliationCsv);
router.get("/settlements", adminController.listSettlements);

// Categories & items
router.get("/categories", adminCategories.listCategories);
router.patch("/categories/:id", staff, adminCategories.updateCategory);
router.post("/categories/:id/merge", staff, adminCategories.mergeCategories);
router.get("/items", adminCategories.listItems);

// Customer-app media (2026-12-08): dish slideshow (videos + photos, max 8 per dish) and the one "making of your food" video.
// Reads: every admin role; writes: staff (super_admin, ops). The role guard runs before the upload is parsed.
router.get("/items/:id/media", appMedia.listItemMediaAdmin);
router.post("/items/:id/media", staff, mediaUpload({ field: "file", maxBytes: appMedia.ITEM_FILE_MAX_BYTES }), appMedia.addItemMedia);
router.put("/items/:id/media/order", staff, appMedia.reorderItemMedia);
router.delete("/items/:id/media/:mediaId", staff, appMedia.deleteItemMedia);
router.get("/app-media/making-video", appMedia.getMakingVideoAdmin);
router.post("/app-media/making-video", staff, mediaUpload({ field: "video", maxBytes: appMedia.MAKING_VIDEO_MAX_BYTES }), appMedia.setMakingVideo);
router.delete("/app-media/making-video", staff, appMedia.deleteMakingVideo);

// Home hero banners (2026-12-08): full-width slides on the Customer app's Home, max 10, each with a tap action and optional schedule.
const homeBanners = require("../controllers/homeBanners.controller");
router.get("/home-banners", homeBanners.listAdmin);
router.post("/home-banners", staff, mediaUpload({ field: "file", maxBytes: appMedia.ITEM_FILE_MAX_BYTES }), homeBanners.create);
router.put("/home-banners/order", staff, homeBanners.reorder); // before /:id
router.patch("/home-banners/:id", staff, mediaUpload({ field: "file", maxBytes: appMedia.ITEM_FILE_MAX_BYTES }), homeBanners.update);
router.delete("/home-banners/:id", staff, homeBanners.remove);

// Customer complaints: every role may read AND resolve (support works this queue), so the guard is explicit rather than omitted.
const everyRole = requireRole("super_admin", "ops", "support");
router.get("/support-tickets", everyRole, adminSupport.listTickets);
router.get("/support-tickets/summary", everyRole, adminSupport.summary); // before /:id
router.get("/support-tickets/:id", everyRole, adminSupport.getTicket);
router.patch("/support-tickets/:id", everyRole, adminSupport.updateTicket);

// Customer refunds (always Fengle credits): a read-only list for every role.
router.get("/refunds", everyRole, adminRefunds.listRefunds);

// Browser Web Push for support alerts (service worker): every role manages its OWN browsers' subscriptions.
router.get("/push/public-key", everyRole, adminPush.getPublicKey);
router.post("/push/subscriptions", everyRole, adminPush.subscribe);
router.delete("/push/subscriptions", everyRole, adminPush.unsubscribe);
router.get("/push/subscriptions/me", everyRole, adminPush.myCount);
router.post("/push/test", everyRole, adminPush.test);

// Partner (kitchen / rider) support tickets with a reply thread: same rule, every role reads and replies.
router.get("/partner-support-tickets", everyRole, adminPartnerSupport.listTickets);
router.get("/partner-support-tickets/summary", everyRole, adminPartnerSupport.summary); // before /:id
router.get("/partner-support-tickets/:id", everyRole, adminPartnerSupport.getTicket);
router.post("/partner-support-tickets/:id/messages", everyRole, parseSupportAttachments, adminPartnerSupport.reply);
router.patch("/partner-support-tickets/:id", everyRole, adminPartnerSupport.updateStatus);
router.get("/partner-support-tickets/:id/attachments/:attachmentId", everyRole, adminPartnerSupport.getAttachment);

// Coupons
router.post("/coupons", superOnly, adminCoupons.createCoupon);
router.get("/coupons", adminCoupons.listCoupons);
router.patch("/coupons/:id", superOnly, adminCoupons.updateCoupon);

// Customers
// Customer-app intro slides (picture + headline + text), shown before login. Staff (super_admin, ops) can manage them.
router.get("/onboarding-slides", onboardingSlides.listAdmin);
router.post("/onboarding-slides", staff, onboardingSlides.create);
router.post("/onboarding-slides/reorder", staff, onboardingSlides.reorder); // before /:id
router.patch("/onboarding-slides/:id", staff, onboardingSlides.update);
router.delete("/onboarding-slides/:id", staff, onboardingSlides.remove);

// Popup notice shown to logged-in customers after login (offers, announcements). Staff (super_admin, ops) can manage them.
router.get("/app-notices", appNotices.listAdmin);
router.post("/app-notices", staff, appNotices.create);
router.patch("/app-notices/:id", staff, appNotices.update);
router.delete("/app-notices/:id", staff, appNotices.remove);

router.get("/customers/export.csv", superOnly, adminCustomers.exportCustomersCsv); // before /:id — "export.csv" would otherwise look like an :id
router.get("/customers", adminCustomers.listCustomers);
router.get("/customers/:id", adminCustomers.getCustomer);
router.patch("/customers/:id", staff, adminCustomers.updateCustomerStatus);
router.post("/customers/:id/wallet-credit", superOnly, adminCustomers.creditCustomerWallet);

// Partner documents (KYC / licences). Every role may view; approve/reject is ops + super_admin,
// same as the selfie review.
router.get("/documents", partnerDocuments.listDocuments);
router.get("/documents/:id/file", partnerDocuments.getDocumentFile);
router.post("/documents/:id/review", staff, partnerDocuments.reviewDocument);
router.get("/documents/:ownerType/:ownerId", partnerDocuments.getOwnerDocuments);

// Rider pay: every role can read it; only a super_admin can change it.
router.get("/settings/rider-pay", adminSettings.getRiderPay);
router.put("/settings/rider-pay", superOnly, adminSettings.updateRiderPay);
// The support contact the Restaurant and Rider apps show: everyone reads it, only a super_admin changes it.
router.get("/settings/support-contact", adminSettings.getSupportContact);
router.put("/settings/support-contact", superOnly, adminSettings.updateSupportContact);

// Restaurant settlement (vendor-cost model): what each kitchen is owed, payments and adjustments. super_admin + ops only
// (statements show what Fengle pays per dish); support never sees it.
router.get("/restaurant-settlements", staff, adminRestSettlement.overview);
router.get("/restaurant-settlements.csv", staff, adminRestSettlement.overviewCsv);
router.get("/restaurants/:id/settlement", staff, adminRestSettlement.statement);
router.get("/restaurants/:id/settlement.csv", staff, adminRestSettlement.statementCsv);
router.post("/restaurants/:id/payments", staff, adminRestSettlement.createPayment);
router.get("/restaurant-payments", staff, adminRestSettlement.listPayments);
router.post("/restaurants/:id/adjustments", staff, adminRestSettlement.createAdjustment);
router.get("/restaurant-adjustments", staff, adminRestSettlement.listAdjustments);

// Shipping charges (zones + rules for the customer delivery fee and the rider payout): every admin role can read and use the
// preview; only a super_admin changes anything.
router.get("/shipping/zones", adminShipping.listZones);
router.post("/shipping/zones", superOnly, adminShipping.createZone);
router.post("/shipping/zones/reorder", superOnly, adminShipping.reorderZones);
router.patch("/shipping/zones/:id", superOnly, adminShipping.updateZone);
router.delete("/shipping/zones/:id", superOnly, adminShipping.deleteZone);
router.get("/shipping/rules", adminShipping.listRules);
router.post("/shipping/rules", superOnly, adminShipping.createRule);
router.post("/shipping/rules/reorder", superOnly, adminShipping.reorderRules);
router.patch("/shipping/rules/:id", superOnly, adminShipping.updateRule);
router.delete("/shipping/rules/:id", superOnly, adminShipping.deleteRule);
router.get("/shipping/history", adminShipping.history);
router.post("/shipping/preview", adminShipping.preview);

// Notification centre (super_admin only): compose, schedule, cancel and review push campaigns to customers.
router.post("/notifications/preview", superOnly, adminNotifications.preview);
router.post("/notifications", superOnly, adminNotifications.createCampaign);
router.get("/notifications", superOnly, adminNotifications.listCampaigns);
router.get("/notifications/:id", superOnly, adminNotifications.getCampaign);
router.post("/notifications/:id/cancel", superOnly, adminNotifications.cancelCampaign);

// Finance (super_admin only): expenses CRUD, profit & loss, and its CSVs.
router.post("/expenses", superOnly, adminFinance.createExpense);
router.get("/expenses", superOnly, adminFinance.listExpenses);
router.patch("/expenses/:id", superOnly, adminFinance.updateExpense);
router.delete("/expenses/:id", superOnly, adminFinance.deleteExpense);
router.get("/finance/pnl", superOnly, adminFinance.pnl);
router.get("/finance/pnl.csv", superOnly, adminFinance.pnlCsv);
router.get("/finance/orders.csv", superOnly, adminFinance.ordersCsv);
router.get("/finance/products", superOnly, adminFinance.products);
router.get("/finance/products.csv", superOnly, adminFinance.productsCsv);

// Admin accounts (super_admin only) + self-service password change (any admin)
router.get("/admins", superOnly, adminAdmins.listAdmins);
router.post("/admins", superOnly, adminAdmins.createAdmin);
router.patch("/admins/:id", superOnly, adminAdmins.updateAdmin);
router.post("/me/password", adminAdmins.changeMyPassword);

module.exports = router;
