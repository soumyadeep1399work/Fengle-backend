const express = require("express");
const { requireAuth, requireRole } = require("../middleware/auth.middleware");
const catalog = require("../controllers/catalog.controller");

const router = express.Router();

router.get("/categories", catalog.listCategories);
// Admin-typed catalog writes need super_admin or ops (support is read-only); restaurant tokens are unaffected.
const staff = requireRole("super_admin", "ops");

router.post("/categories", requireAuth(["admin"]), staff, catalog.createCategory);

router.get("/categories/:id", catalog.getCategoryDetail);
router.get("/categories/:categoryId/items", catalog.listItemsForCategory);
router.get("/items/search", catalog.searchItems);
router.get("/items/popular", catalog.getPopularItems);
router.get("/items/:id/media", require("../controllers/appMedia.controller").listItemMediaPublic); // public: the dish's video / photo slideshow
router.get("/items/deals", catalog.getDeals); // dishes with an offer running now, biggest saving first
router.post("/items", requireAuth(["admin", "restaurant"], { permission: "menu" }), staff, catalog.createItem);
router.patch("/items/:id", requireAuth(["admin", "restaurant"], { permission: "menu" }), staff, catalog.updateItem);

router.patch(
  "/restaurants/:restaurantId/items/:itemId/availability",
  requireAuth(["restaurant"], { permission: "availability" }),
  catalog.setItemAvailability
);

module.exports = router;
