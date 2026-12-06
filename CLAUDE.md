# Fengle — Multi-Vendor, Category-First Food Delivery Platform

This file is read automatically by Claude Code at the start of every session.
Keep it current — it is the single source of truth for business rules and
architecture decisions so both developers (and both Claude Code sessions)
build consistent, compatible code without re-explaining context each time.

## What this platform is

Customers order by **food category** ("Bengali", "South Indian", "North
Indian", etc.), not by restaurant. Each category behaves like one virtual
kitchen to the customer — **restaurant identity is never shown to the
customer**, anywhere, at any stage. Behind the scenes, each category is
fulfilled by one of several partnered restaurants, matched by customer
location with automatic fallback.

Brand name: **Fengle**. Palette: deep violet (#4B18A6-ish) + turmeric gold
(#D99A1F) — see the Claude Design flatboards for exact tokens per screen.

## Non-negotiable business rules

- **Category lock**: a customer can order multiple items within ONE category
  per order. Ordering a second category normally requires a separate order —
  **except** when the same restaurant serves both categories, in which case
  the order can be "clubbed" into one bill, one pickup, one delivery.
- **Clubbed order partial-unavailability**: if some items in a clubbed order
  become unavailable, drop those items, adjust the bill, refund the
  difference to the customer's wallet. Do NOT cascade part of a clubbed
  order to a different restaurant (that implies two pickups for one
  delivery — out of scope).
- **Restaurant matching**: nearest restaurant serving the category within a
  5km radius (admin-configurable per restaurant). If unavailable, cascade to
  next-nearest, up to a 7km ceiling.
- **Catalog visibility is location-dependent**: a customer only sees items
  actually available from an in-range restaurant, not a flat global catalog.
- **Categories are kitchen-creatable, with no admin approval** (decision
  2026-09-21 — supersedes "categories are admin-only"). Safeguard: duplicate
  prevention, enforced server-side — the customer must never see "Momo" and
  "Momos". Names are compared by a normalized key (plural, case, filler words,
  Indian spelling variants — see `src/utils/categoryName.js`); an exact
  duplicate is always refused, a close match needs an explicit confirm, and a
  kitchen can create at most `MAX_CATEGORIES_PER_RESTAURANT` (default 10).
  Admin rename/merge/deactivate is a later Admin Panel job.
  A restaurant may also edit any item in a category it carries (shared item —
  see PATCH /items/:id); order lines snapshot the item name at placement so
  renames never rewrite order history.
- **Item creation**: both Admin and Restaurant can add items. No
  restaurant-exclusive items — the catalog is shared per category.
  **Prices are admin-only** (client decision 2026-10-28): a restaurant can
  never set or change a price (`price_admin_only` 403). A kitchen proposes a
  dish with no price; it stays hidden (`awaiting_price`) until an admin sets
  one. Admins can also put a per-dish offer (`offer_price` + optional
  `offer_ends_at`) on a dish — customers are charged `effective_price` (see
  `src/utils/pricing.js`), so item total, GST and commission follow what they
  actually pay.
- **Restaurant onboarding is manual, via Admin Panel only.** There is no
  restaurant self-registration flow anywhere in the product. (Riders ARE
  self-serve — this asymmetry is intentional, don't "fix" it.)
- **Rider can see restaurant name/location. Customer never can.** This
  permission reversal is intentional.
- **Calling works both ways** (customer→rider once a rider is assigned;
  rider→customer added 2026-09-30, but since **2026-11-09 only from PICKUP**: before
  that the rider gets the area only and the customer's phone/name/building/landmark/
  instructions are null, gated server-side by `services/customerDetails.service.js`;
  they are hidden again after delivery or cancellation): `GET /orders/:id` and
  `GET /orders` expose `customer_phone` to `rider`/`admin` only, mirroring
  `restaurantContactFields()`'s pattern (`customerContactFields()` in
  `order.controller.js`). **Restaurants still get neither** — they only ever
  see `delivery_address` text, never customer name/phone; that gap is
  deliberate and unrelated to this change, don't "fix" it into symmetry.
  Real phone number, no masking/telephony-proxy vendor on either side — a
  known gap noted in `docs/API.md`, not something either calling direction
  changes.
- **Live delivery tracking (Phase 2; owner's decisions 2026-11-30, changed 2026-12-04; replaces the Phase 1 "no live GPS" rule).** The
  customer sees the assigned rider's EXACT position on a map FROM PICKUP until delivery (`GET /orders/:id/tracking`,
  `liveTracking.service.js`). BEFORE pickup there is no position, distance or route (the app shows an animation), so a waiting rider
  never reveals the kitchen; rider name/phone, phase and ETA are still given. STILL NEVER: the kitchen's name, address or coordinates in
  anything a customer reads; the road route is only rider → the customer's own address. Privacy limits that must stay: only the rider of
  that order; no position while the rider carries a different order first (admin reassign can give one rider two); none older than 10
  minutes. Google Routes cost: never a call per poll (cached per order, >100 m off route or 3 min, 30 s apart, 20 max per order). The
  discrete steps and push notifications remain; `eta_minutes` (one-time, set at pickup) and `/orders/:id/status` are unchanged for
  installed apps. The Rider app pings its position from assignment until delivered/cancelled.
- **Customer refunds go to Fengle credits only** (owner's decision 2026-12-04, privacy): never ask a customer for, or store, bank or UPI
  details. EVERY order refund goes through `refunds.recordRefund` (table `order_refunds`); never call `wallet.recordCustomerRefund` for an
  order refund directly. `GET /admin/refunds` is a read-only list. Reports (finance, kitchen sales) read `order_refunds`, not wallet notes.
  The empty `customer_refund_settings` table and `order_refunds`' account columns are leftovers: don't use them. This is about CUSTOMERS
  only; rider and kitchen payout accounts (below) are unchanged.
- **Rider navigation uses a "Navigate" button that deep-links to Google
  Maps** — there is no in-app map/turn-by-turn built into the rider panel.
- **Minimum order value**: ₹50. No maximum.
- **Cancellation** (policy changed 2026-09-18 — supersedes the earlier
  "blocked only after Start Preparing" rule): a customer can cancel only
  within a short buffer window after placing (`ORDER_CANCEL_BUFFER_SECONDS`,
  default 60s — confirmed by the user 2026-09-21) AND only
  while the order is still `placed` (restaurant hasn't accepted). The
  client-side countdown is UX only; `POST /orders/:id/cancel` enforces both
  conditions server-side and triggers a refund if already paid.
- **Unpaid online orders** (added 2026-10-30): online-payment orders are created before the payment screen opens, so abandoned ones are cancelled — at once when the customer cancels, else by a job after `PAYMENT_EXPIRY_MINUTES` (default 5) — and hidden from customer history and the default admin list (`cancel_reason = payment_not_completed`). A late payment is refunded to the wallet. Real fix (create the order only after payment) is post-launch.
- **Rating gate**: a customer with a delivered order that has no
  `restaurant_rating` and `restaurant_rating_skipped = false` is blocked
  from `POST /orders` (and reorder) until they call `rate-restaurant` or
  `skip-restaurant-rating` for it. Enforced server-side, not just in the app.
- **Invoices are issued by the platform, never by the fulfilling
  restaurant** (customer never learns which kitchen cooked the order).
  Issuer GSTIN/name/address in `invoice.service.js` are env-configurable
  placeholders — the client must supply real values before go-live.
- **Delivery confirmation OTP** (added 2026-09-27): every order gets a 4-digit
  `delivery_otp` generated at placement, shown to the customer only (never to
  the restaurant, rider, or admin via any read endpoint — a rider gets it only
  by asking the customer in person at drop-off). `POST /orders/:id/delivered`
  requires it and rejects a mismatch with 400; orders placed before this
  feature shipped have no stored code and skip the check. A reorder is a new
  order with its own fresh code.
- **COD reconciliation**: rider collects cash → logged as a rider liability
  in `wallet_ledger` → netted against rider's commission earnings at
  settlement (daily/weekly) → running balance shown in rider wallet. The
  rider must explicitly confirm the exact amount collected at the
  "Mark Delivered" step for a COD order — this is the trigger that creates
  the ledger entry. Do not skip this confirmation step in the UI.
- **Notification centre is super_admin only** (2026-10-29): campaigns to
  customers, sent now or scheduled (`services/campaign.service.js`, a
  once-a-minute in-process timer started from `server.js` — single PM2
  instance). `promotion` respects the "Offers & news" opt-out, `service` goes to
  everyone targeted; blocked customers never get either. The campaign row is
  the audit trail (who, what, targeted/sent/failed counts).
- **Kitchens are paid by VENDOR COST, not commission** (client decision
  2026-10-29, replaces the commission model): every dish has a customer price
  (`items.price`, plus any offer) and an internal `items.vendor_cost` — what
  Fengle pays the kitchen per unit, one cost per dish for every kitchen (the
  seam for a per-kitchen override is `services/restaurantPayable.service.js`).
  It is **admin-only** (`price_admin_only` 403 for a kitchen) and **never in any
  customer, kitchen or rider response** — order rows/lines go through
  `utils/orderPrivacy.js`; `support` admins don't see it either. The cost is
  snapshotted on `order_items.vendor_cost` at placement and
  `orders.restaurant_payable` = Σ vendor_cost × quantity over the confirmed
  lines (recomputed when lines are dropped at accept and on a reject-cascade).
  A line with no vendor cost falls back to the OLD formula (subtotal minus the
  kitchen's commission %) and marks the order `payable_estimated`.
  **Fengle bears ALL discounts** — coupons and dish offers never reduce a
  kitchen's payable. `commission_amount` is still computed but drives nothing.
  Kitchens are paid **whenever an admin pays**: no cycle; an admin (`ops`/
  `super_admin`) records payments (`reference` unique per kitchen, no more than
  outstanding without `allow_advance`) and signed adjustments; outstanding =
  Σ payables + adjustments − payments (`settled`/`due`/`advance`). Settlement
  reads are super_admin + ops only. Profit per dish is super_admin only
  (`/admin/finance/products`). Any new code that edits an order's confirmed
  lines or kitchen must call `restaurantPayable.recomputeForOrder`.
- **Profit & loss is super_admin only** (2026-10-29): `GET /admin/finance/pnl`
  and the expenses CRUD. Every order figure is keyed to the order's **placement
  date in IST** so the P&L and `orders.csv` tie out. Fengle revenue is
  `item_total − restaurant payable + delivery fees` (GST is a pass-through,
  never revenue); net profit is revenue − rider payouts − coupon discounts −
  gateway fees (`RAZORPAY_FEE_PERCENT`, default 2%) − expenses.
  Every formula is written out in `docs/API.md` — keep them in sync with
  `services/finance.service.js`.
- **COD cash handovers** (2026-10-28): outstanding COD is the rider's negative
  wallet balance. An admin (`ops`/`super_admin`) records cash a rider hands
  over via `POST /admin/riders/:id/cash-handovers`, which writes a
  `cash_handover` ledger credit (can't exceed what the rider owes; `reference`
  is unique per rider). `GET /admin/cod/reconciliation` compares expected vs
  collected vs handed over per rider and per order (cancelled/refunded COD
  orders included) and flags mismatches. Report dates are IST days.
- **Shipping charges are admin-managed rules** (2026-10-29, client decision;
  supersedes the single rider-pay config and the hard-coded delivery fee): zones
  (circles; no pincode exists yet) + rules (`base` bands / `add` / `min` / `max` /
  `free`) with conditions (distance, order value, IST time window, zone), for two
  kinds — `customer_fee` (what the customer pays) and `rider_pay` (what a rider
  earns). `services/shippingRules.service.js` is the single source of truth:
  the cart quote, order placement and the reject-cascade all call it, so a quote
  and an order can't disagree. Order of evaluation: base → adds → min/max → free
  (free is customer-fee only). The customer fee uses the order's **placement
  time**; rider pay uses **delivery time**, is **frozen on the order at delivery**
  (`orders.rider_payout` + breakdown) so a later rule edit never rewrites
  earnings, and `estimated_rider_payout` shows riders the live-rules estimate for
  active orders. Per kind there must always be an active, undated, unconditional
  everywhere base rule (409 `last_everywhere_base`); with no rule at all the old
  behaviour answers. Reads: any admin; writes: super_admin; every change is in
  `shipping_history`. `PUT /admin/settings/rider-pay` is retired (410). Customers,
  kitchens and riders never see `delivery_fee_breakdown`. Any new place that
  prices a delivery must call the engine, not recompute.
- **Rider payout accounts are secrets** (2026-10-29): a rider saves bank
  account + IFSC (+ optional UPI) via `PUT /riders/me/bank-account`; the number is
  AES-256-GCM encrypted at rest (`BANK_DATA_KEY`, no plaintext fallback — 503
  without it) and the rider's own responses only ever carry the **last 4 digits**.
  super_admin and ops see the full number on `GET /admin/riders/:id`, support only
  the masked form; every change lands in `rider_bank_account_history` (last-4s,
  never the full number) and pushes the rider. Never log or return the full number
  elsewhere (`services/riderBank.service.js` is the only place that decrypts).
  Kitchens have the same thing (2026-10-30): `PUT /restaurants/me/bank-account`,
  `restaurant_bank_accounts` + history, `GET /admin/restaurants/:id` — all via
  `services/restaurantBank.service.js`, which reuses the rider module's crypto.
- **Rider online state is the server's** (2026-10-30): `riders.status` is what
  auto-assignment uses, so it must match what the rider sees. A new rider starts
  `inactive` (offline); `POST /auth/logout` sets an `active` rider `inactive`;
  the only other thing that changes it is the in-app toggle
  (`PATCH /riders/me/availability`) and admin suspension. There is deliberately
  no location-staleness filter in auto-assignment (pings are foreground-only, so
  a rider with a locked phone would silently stop getting orders).
- **No rider online = no orders; waiting orders find a rider** (2026-10-30): if
  no rider is online (active + approved + a known location; busy riders still count)
  `POST /cart/quote` says `no_riders_online` and `POST /orders`/reorder 409 before
  anything is created or charged. An accepted order nobody was free for waits with
  `rider_id` null and `services/riderDispatch.service.js` hands it to the next free
  rider — oldest first, nearest to its kitchen — when a rider goes online, pings a
  location, delivers, or on a 30 s tick. All assignment goes through that module.
- **Kitchen service hours** (2026-10-30): `restaurants.opens_at`/`closes_at`, one
  daily IST window (both null = always open, overnight allowed), set by an admin.
  Routing skips closed kitchens (so the reject-cascade goes to the next open one);
  the catalog still shows a closed category with `closed`/`opens_at`; quote and
  order say `kitchen_closed` + `opens_at`. An order placed before closing can still
  be accepted. The rule lives in `utils/serviceHours.js`.
- **Kitchens have their own Online/Offline switch** (2026-11-08):
  `restaurants.is_online` (default on), `PATCH /restaurants/me/availability`. A
  kitchen takes orders only when online AND inside its hours — `serviceHours.isOpenNow`
  is that combination, and routing / catalog / quote / order all use it, so an
  offline kitchen is simply "closed" (with `opens_at` null when the switch is the only
  reason). Logout doesn't change it; admins can force it; changes are in
  `restaurant_availability_history`.
  Offline also HIDES the kitchen's menu from the customer catalog lists, search, popular and deals (`getInRangeRestaurants`
  filters `is_online`); only a kitchen outside its hours still shows, as a closed category. The ONE exception (2026-11-10, client
  request): a category's own dish lists (`GET /categories/:id`, `/categories/:id/items`) show EVERY dish an active, approved kitchen
  carries (2026-11-10 second step: kitchens beyond the 7 km ceiling too), flagged `available` / `unavailable_reason` (`kitchen_offline` |
  `kitchen_closed` | `item_disabled` | `out_of_area`), uncached, so the app can fade them (`getCategoryItemsWithAvailability`). One row per
  dish (category + lower(trim(name))), best status wins (orderable > unavailable in range > out_of_area); the returned id is the item row
  routing would use (nearest orderable kitchen, then lowest id). Order: orderable, unavailable in range, out_of_area. Checkout is untouched
  (routing's 7 km ceiling), so an out_of_area id can never be bought.
- **Per-kitchen vendor cost + admin kitchen menu** (2026-11-16): `restaurant_items.vendor_cost` (mig 63, null = `items.vendor_cost`) is what Fengle pays THAT kitchen for a dish; set via `PATCH /admin/restaurants/:id/menu/:itemId {is_available?, vendor_cost?}` (super_admin+ops), read via `GET .../menu` (all admin roles) in `adminKitchenMenu.controller.js`. `restaurantPayable.getVendorCosts(conn, itemIds, restaurantId)` is the single seam (placement snapshot); a reject-cascade calls `repriceForKitchen` so the snapshot and payable follow the NEW kitchen. Existing orders keep their snapshots; settlement/P&L read the snapshots. Never expose vendor cost to a kitchen.
- **Admin browser Web Push** (2026-11-16): `adminWebPush.service.js` (web-push 3.6.7, VAPID keys in env `WEB_PUSH_PUBLIC_KEY/PRIVATE_KEY/SUBJECT`, unset = no-op), table `admin_push_subscriptions` (mig 64), routes `/admin/push/*` (every admin role, own browsers only). Hooked in `supportTickets.createTicket` (FSP-), `partnerSupport.createTicket` (FPS-) and `partnerSupport.addMessage` when the author is the PARTNER; all via `push.notifyLater`, so a failure never reaches the request. `sender.send` is the one place that calls the library (tests replace it). Endpoints must be on a real browser push host (SSRF guard). 404/410 deletes the subscription. NEW ORDERS too (2026-11-16): `adminWebPush.notifyNewOrder(orderId)` is called from `announceNewOrder` (placement: COD / credits, NOT rejectOrder's re-route) and from the single paid transition (`confirmPayment`, `recordCapturedPayment` webhook, dev card stub); re-checks real + not cancelled; TTL 1 h. Sends use an IPv4-only https agent: Apple's push host is too slow for Node's 250 ms address racing and the server has no IPv6 (don't remove it).
- **Two-layer kitchen menu** (2026-11-16): `restaurant_items.is_listed` (mig 65; new rows default false, existing rows were set true). The ADMIN lists the dishes a kitchen may sell (PATCH /admin/restaurants/:id/menu/:itemId `is_listed`); the KITCHEN switches its listed dishes (`is_available`). Everything that reads stock (routing.service stockRows, the catalog reads and `getCategoryItemsWithAvailability`, category stock) requires `is_listed AND is_available`; an unlisted dish = 'no kitchen has it'. The kitchen's menu and its availability endpoint (400 `item_not_listed`) only touch listed dishes; a kitchen-created dish is auto-listed when an admin prices it. Any NEW code that inserts a `restaurant_items` row must set `is_listed` explicitly.
- **Admin mark-delivered override** (2026-11-15): `POST /admin/orders/:id/mark-delivered {reason 5-300, cod_amount_collected}` (super_admin+ops) for "customer can't give the OTP"; only from picked_up/on_the_way with a rider. The rider's `markDelivered` and the override both call `completeDelivery` (order.controller.js: delivered_at, COD paid + rider ledger debit, frozen payout, push, dispatch) so they cannot drift; audit columns `orders.delivered_override_*` (mig 62), returned as `delivered_override` on `GET /admin/orders/:id`. NEVER hand-edit order status in the DB (order #44 was, and had to be repaired).
- **Kitchen new-order alarm** (2026-11-08): every new-order push to a kitchen
  goes through `orderNotifications.newOrderForRestaurant` (loud Android channel
  `new-orders`, one notification per order via a tag). `services/kitchenAlert.service.js`
  re-sends it every `KITCHEN_REMINDER_INTERVAL_SECONDS` (30) up to `KITCHEN_MAX_REMINDERS`
  (10) until the kitchen acknowledges (`POST /orders/:id/acknowledge`), accepts or
  rejects; the `kitchen_*` order columns record when it was notified and reacted.
  Never call `sendToOwner("restaurant", …)` for a new order any other way.
- **Partner support tickets** (2026-11-08): kitchens and riders (both mounted; the
  service is generic via `partner_type`) raise tickets with a reply
  thread and up to 3 attachments (`/restaurants/me/support-tickets`, `allowUnverified`
  on purpose); every admin role replies (`/admin/partner-support-tickets`). Attachments
  go to the private bucket via `savePartnerDocument` and are only streamed by
  authenticated endpoints. A partner replying to a resolved ticket reopens it.
  `GET /support/contact` is public and returns only what `SUPPORT_*` env sets.
- **Kitchens see their OWN payout aggregates, nothing finer** (2026-11-08, client
  request — an exception to "payable is never in a kitchen response"): the Restaurant
  app's Sales & Earnings (`/restaurants/me/sales`, `/payouts`, `/downloads`,
  `services/kitchenReports.service.js`) returns day-level totals of sales, payable
  (`earnings`), adjustments and payments for that kitchen only. A per-order payable,
  a per-line vendor cost or a dish margin must still never reach a kitchen — keep any
  new kitchen report at day level. Download links are HMAC-signed, 5 minutes, bound
  to the kitchen and the exact request (`utils/signedUrl.js`).
- **Rider new-delivery alarm** (2026-11-08): the same pattern for riders —
  `orderNotifications.riderAssigned` (loud channel `new-deliveries`, tag per order, to the
  assigned rider ONLY), `services/riderAlert.service.js` reminders every
  `RIDER_REMINDER_INTERVAL_SECONDS` (30) up to `RIDER_MAX_REMINDERS` (10) while the order is
  `accepted` and unacknowledged (`POST /orders/:id/rider-acknowledge` or pickup), `rider_*`
  order columns reset on every reassignment (so any new code that changes `rider_id` must
  reset them and call `riderAssigned`). There is no accept/decline for riders yet.
- **Rider arrival** (2026-11-08; the CUSTOMER half changed 2026-12-06, owner's decision after a rider ended an order at the wrong
  place and could not be reached): `POST /orders/:id/reached-restaurant|reached-customer` stamp the server's clock plus the rider's GPS
  and its distance to the place, once per order and kind. Restaurant: a tap that never blocks on distance (a far or missing fix just sets
  `manual`). **Customer: automatic and location-matched** — the rider's own location pings (`PATCH /riders/me/location`) record
  `reached_customer_at` the moment they are within `CUSTOMER_ARRIVAL_RADIUS_M` (150 m) of the drop-off with a GPS accuracy of 100 m or
  better (`riderArrival.autoArriveAtCustomer`); the manual endpoint only works from inside that radius (409 `not_at_customer` /
  `location_required` / `location_not_accurate`; `manual:true` no longer bypasses it), and **`POST /orders/:id/delivered` needs the
  arrival (409 `not_at_customer`) as well as the OTP**, so a rider can't end an order from somewhere else. Until then the app shows
  "on the way". The admin "mark delivered" override needs no arrival (the way out for a wrong pin). `CUSTOMER_ARRIVAL_ENFORCED=false`
  restores the old never-block behaviour (arrival pings still record). The GPS detail is admin-only; riders see the two times, kitchens
  `rider_arrived_at`, customers nothing. `services/riderArrival.service.js`.
- **ONE road distance per order** (2026-11-09): kitchen -> drop-off by road
  (`services/routeDistance.service.js`, Google Routes API, cached) is used for the customer
  fee, rider pay and the rider alert, stored on the order (`route_*`); kitchen matching and
  the catalog radius stay straight-line. With no `GOOGLE_ROUTES_API_KEY` it is the old
  straight line (`route_source: "straight"`), on an API failure straight x 1.3 (`estimate`);
  it never blocks an order. Any new place that prices or reports a trip distance must use
  the order's stored route (`routeDistance.ensureForOrder` / `shipping.tripDistanceKm`),
  never recompute a straight line.
- **Delivery details and rider privacy** (2026-11-09): `orders.delivery_building` /
  `delivery_landmark` / `delivery_instructions` (optional, separate from the map
  `delivery_address`). The customer and admin see them, a kitchen never, a rider only once
  the order is `picked_up` / `on_the_way`; before that and after delivery the rider gets
  `delivery_area` only, coordinates rounded to ~1 km and null contact. Every rider-facing order
  read must go through `customerDetails.forRider` (never return a raw order row to a rider).
- **System health** (2026-11-09): `GET /admin/health`, super_admin only, read-only, services/systemHealth.service.js.
  A flat list of checks (`server`, `data`, `messaging`, `payments`, `google`, `domains`, `aws`). Never put a secret in the output; every
  outside call goes through the exported `probes` object (the tests replace it, the suite never touches the network for this); billed
  checks (Cost Explorer, Google Routes) are cached; forcing them is limited server-side (`?refresh=1` 2 per IST day for all admins,
  `?key=` paid checks 2 per key per day, free ones 20 s apart), in memory inside the service only, never shared with app flows. The S3 checks overwrite one `_health/ping.txt`
  and do not delete (the instance role has no DeleteObject by design).
- **Never send raw server errors to a client** (2026-11-04): the central error
  handler in `app.js` returns a generic message + `ref` for any 5xx in production
  (the real error is logged under that ref); only deliberate 4xx messages are shown.
  Don't write `res.status(500).json({ error: err.message })` in a controller — throw
  and let the handler decide. `requireAuth` also 401s a customer token whose `users`
  row is gone.
- **Customer support tickets** (2026-11-08): complaints with a reference
  (`FSP-000123`), filed by customers (`/support/tickets`, 5 open at a time, 10 a
  day) and worked by **every admin role** including `support` (`/admin/support-tickets`;
  the `requireRole` is explicit on purpose). Resolving needs a note and pushes the
  customer once. The admin order block never includes payable / vendor cost.
- **Changing a customer's phone needs an OTP to the NEW number** (2026-11-08):
  `POST /profile/phone/request-change` + `/verify-change`; a taken number is a plain
  409, the code is bound to the asking customer, the JWT (by id) stays valid, and
  every change is in `phone_change_history`. Login and this flow share
  `services/otpDelivery.service.js` — don't add a second OTP path.
- **Wallet** is shared infrastructure for both customer refunds/credits and
  rider COD reconciliation — see `wallet_ledger` table (owner_type/owner_id
  polymorphic pattern).
- **Account suspension** (added 2026-09-27, Admin Panel): a **blocked**
  customer (`users.status`) or a **suspended** rider/restaurant
  (`riders`/`restaurants.status`) cannot get a new session — `POST
  /auth/otp/verify` returns 403 even with the correct OTP. A blocked
  customer additionally can't place an order even on an already-issued
  token (`POST /orders` re-checks `users.status`, not just login).
- **Category merge/rename cleanup is an Admin Panel job**
  (`POST /admin/categories/:id/merge`, `PATCH /admin/categories/:id`) — the
  actual tool referenced by the "kitchen-creatable categories" bullet above.
  A merge moves items and restaurant-serving relationships to the target and
  deactivates the source; it deliberately does **not** rewrite
  `order_items.category_id` on past orders (same "never rewrite history"
  principle as the item-name snapshot).
- **In-app agreement + selfie verification** (added 2026-09-29, client
  request): on top of the physical signed agreement, a restaurant/rider must
  accept an in-app agreement with a live selfie before their app unlocks its
  main screens (`agreementRequired` on `GET /restaurants/me`/`GET /riders/me`;
  accepted via `POST .../me/accept-agreement`). Applies **only to accounts
  onboarded from the migration onward** — every pre-existing row was
  backfilled as already-accepted in the same migration, so seeded/dev
  accounts and everyone onboarded before 2026-09-29 are permanently exempt.
  No paid face-match/liveness API (out of scope for Oct 2) — the selfie is
  reviewed by eye by an admin via
  `GET /admin/{restaurants,riders}/:id/agreement-selfie`, stored at an
  internal path that's never a public URL like catalog photos.
  **Admin approval gate (added 2026-10-05):** a submitted selfie is `pending`
  until an admin approves it (`POST /admin/{restaurants,riders}/:id/verification`,
  deny needs a reason and sends the partner back to retake it). Until
  `verification_status = 'approved'`, `requireAuth` 403s (`code:
  verification_required`) every restaurant/rider route except the onboarding
  ones that opt out with `{ allowUnverified: true }`, and routing/catalog/rider
  auto-assignment skip non-approved partners. **Rows that existed before the
  migration are `approved`** (column default); only admin-onboarded kitchens and
  self-signed-up riders start `pending`. Any NEW restaurant/rider route is gated
  automatically — don't add an `allowUnverified` opt-out without a reason.
- **Admin roles are enforced server-side** (added 2026-10-05): `super_admin`
  (everything), `ops` (orders/restaurants/riders/catalog/customer-block writes;
  NOT settlement, wallet credit, coupons, customer CSV export or admin
  management) and `support` (read everything, plus cancel orders). A route
  guards itself with `requireRole(...)` after `requireAuth`; the role and
  `is_active` are re-read from the DB on every admin request, so disabling an
  admin or changing their role is instant despite the 30-day JWT. Any NEW admin
  write route needs an explicit `requireRole` — without one every role,
  `support` included, can call it. Full table in `docs/API.md`.
- **Partner documents** (added 2026-10-28, client request): restaurants upload
  the owner's **masked** Aadhaar, FSSAI licence and trade licence; riders upload
  masked Aadhaar and, optionally, a driving licence — through the partner web
  portal (partner.fengle.in, OTP login with `existing_only: true`, so the portal
  never creates a rider account). An admin (`ops`/`super_admin`) approves or
  rejects each upload. Files are identity documents: they live in
  `AWS_S3_PRIVATE_BUCKET` or the private `partner-documents/` directory, **never**
  the public `AWS_S3_BUCKET`, and no response ever carries their storage path.
  Blocking (client's choice) is a **routing/assignment gate**, not an API gate:
  with `PARTNER_DOCUMENTS_ENFORCED=true`, routing, the catalog, rider
  auto-assignment and admin reassignment skip partners whose
  `documents_valid_until` is NULL or past (recomputed on every upload/review;
  expiry blocks on its own). A partner's latest *approved* upload is what counts,
  so a renewal awaiting review never interrupts them. `services/partnerDocuments.service.js`
  is the single place these rules live — any new place that picks a kitchen or a
  rider must apply `applyDocumentsGate`.
- **Customer app T&C popup** (added 2026-09-30, unrelated to the bullet
  above): a lightweight, one-time terms-acceptance checkbox for customers
  only — no selfie, no admin review. `agreementRequired` on `GET /profile/me`,
  accepted via `POST /profile/accept-agreement` (body `{ agreement_version }`,
  409 on a stale version). Backfilled the same way (pre-existing customers
  exempt). Uses its **own** version lever, `CUSTOMER_TERMS_VERSION` —
  deliberately separate from `CURRENT_AGREEMENT_VERSION` above, since customer
  terms and the restaurant/rider partner agreement are different documents
  that shouldn't re-gate each other's audience when one is bumped.
- **Targeted coupon system** (added 2026-09-30, client request): coupons are
  never "for everyone" by default — an admin picks a `target_type` (`all`,
  `new_users` — zero orders ever, `inactive_users` — no order in
  `target_meta.days` days, or `selected_users` — an explicit phone list in
  `target_meta.phones`) when creating one (`POST /admin/coupons`), and
  creation fans a push out to every eligible, opted-in
  (`notification_prefs.promotions`) customer. Applied at `POST /cart/quote`
  and `POST /orders` via `coupon_code`; `src/services/coupon.service.js` is
  the single place eligibility/limits/discount math lives, shared by both so
  a quote preview and the real order can never disagree. Some documented,
  not-client-confirmed design defaults: percent discounts apply to
  `item_total` (capped by `max_discount_amount`, never exceeding
  `item_total` either way); GST is computed on the full **pre-discount**
  `item_total` (the discount is a platform-funded promo, not a menu-price
  cut, so it also never reduces a restaurant's commission); an invalid/
  expired/limit-exceeded code never blocks the order, it just doesn't
  discount it (`couponError` surfaced on the response); a coupon is
  deliberately **not** applied to a clubbed cart that falls back to two
  separate orders (see `attemptClubbedFallbackSplit` in
  `order.controller.js`) — no single obvious order to attach one discount
  to, and that path is already a rare edge case. Cancelling a redeemed
  order (customer, admin, or the reject-cascade "nobody else can take it"
  path) voids its `coupon_redemptions` row so the coupon is freed up again —
  **any future code path that force-cancels an order must do the same**,
  or it silently burns a customer's use for nothing. Similarly, both
  `grand_total` recompute paths that already existed before this feature
  (`acceptOrder`'s dropped-unavailable-item recompute, `rejectOrder`'s
  cascade-reassignment recompute) now subtract `coupon_discount_amount` —
  don't let a future edit to either recompute drop that term again.

## Tech stack (do not deviate without updating this file)

- **Backend**: Node.js + Express + MySQL (via Knex query builder, not an ORM)
- **Customer App**: React Native (Expo), Android first, iOS in Phase 1.5
  (same codebase — iOS is a build/QA/App-Store-review task, not a rewrite)
- **Restaurant + Rider Panels**: React Native (Expo + react-native-web) —
  shared web app, wrapped in a light native shell per platform ONLY for
  Firebase Cloud Messaging push notifications. Not full native builds.
- **Admin Panel**: React JS (SPA)
- **Business Website**: React JS (standalone, separate from the above)
- **Auth**: OTP + JWT. Demo logins (added 2026-10-01): phones in
  `DEMO_LOGIN_PHONES` get the fixed `DEMO_LOGIN_OTP` with no SMS — for Play
  Store review and demos only (`demoOtpFor` in `utils/otp.js`); list only
  numbers created for that purpose, never a real person's
- **Payments**: Razorpay. **Test-mode keys live on production since 2026-10-01**
  (`RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` set, real Orders API + signature
  verification confirmed working — see `docs/API.md`'s Payments section).
  A webhook (`POST /payments/razorpay/webhook`, added 2026-10-01, needs
  `RAZORPAY_WEBHOOK_SECRET`) records `payment.captured` when the app's own
  confirm-payment never arrives; a capture for an already-cancelled order is
  refunded to the customer's wallet.
  Still pending: live (non-test) keys, and Route for split settlement
  (subject to RBI eligibility — a separate, still-pending external
  dependency from the base payment integration above).
- **Maps**: Google Maps API for geocoding/distance calc only (NOT live
  tracking — see above)
- **Push**: Firebase Cloud Messaging
- **SMS/OTP**: Fast2SMS, DLT route (chosen 2026-10-01; `utils/sms.js`). With no
  `FAST2SMS_*` keys set it logs the OTP instead of sending
- **Email**: AWS SES
- **Storage**: AWS S3
- **Hosting**: AWS EC2 + MySQL (self-hosted on same instance, or RDS
  db.t3.micro if managed backups are wanted)

## Repo structure

```
fengle-backend/
  src/
    config/db.js
    migrations/     — 32 Knex migrations (run `npx knex migrate:latest`)
    controllers/    — auth, profile, catalog, cart, address, payment, order,
                      wallet, favorite, notification, coupon (customer-facing);
                      restaurant, rider, admin + adminOrders/adminCustomers/
                      adminCategories/adminCoupons (portal-facing)
    routes/         — one router per controller, mounted in routes/index.js
    services/       — routing (nearest-match/cascade/clubbing), commission,
                      tax (GST), payment (Razorpay + dev stub), wallet
                      (ledger), settlement (rider), invoice (data + PDF),
                      storage (uploads + agreement selfies, disk/S3),
                      coupon (eligibility/limits/discount math, shared by
                      cart quote + order placement + the admin push fan-out)
    middleware/     — auth, selfieUpload (multer for accept-agreement)
    utils/          — jwt, otp, sms, geo, agreement (CURRENT_AGREEMENT_VERSION,
                      restaurant/rider), customerTerms (CUSTOMER_TERMS_VERSION,
                      customer T&C — a separate lever, see business rules)
  scripts/create-admin.js   — the only way an admin account is created
  scripts/seed.js           — dev catalog, 7 dev restaurants, dev rider (npm run seed)
  scripts/advance-order.js  — dev-only: push an order through its status steps
  scripts/add-credit.js     — dev-only: add wallet credit to a test customer
  assets/fonts/             — Noto Sans (invoice PDF; includes the ₹ glyph)
  uploads/                  — dev image uploads (gitignored; S3 in production)
  docs/API.md               — full endpoint reference (start here)
  postman/                  — importable collection
  test_integration.js       — real-MySQL integration suite (run on a DEDICATED empty DB,
                              never the seeded dev DB — see README)
```

### MySQL schema (all migrated)

`users` (customers; also holds profile photo, `veg_only`, notification
prefs), `addresses`, `restaurants`, `categories` (prep-time + optional
min-order override), `restaurant_categories`, `items` (`is_veg`),
`restaurant_items`, `riders`, `orders` (status machine, GST split
`cgst_amount`/`sgst_amount`, rider + restaurant rating columns),
`order_items`, `wallet_ledger`, `favorites`, `device_tokens`,
`commission_config_history`, `otp_verifications`, `admins`, `coupons`,
`coupon_redemptions`, `partner_documents`.

Read the migration files before adding new tables — most of what you need
has a home in this schema already.

## Phase 1 scope boundary (target: Oct 2, 2026, Newtown, Android only)

**In scope**: Customer App (Android), Restaurant Panel, Rider Panel, Admin
Panel, backend order/routing/clubbing engine, Razorpay integration
(UPI/card/COD), basic wallet, GST invoicing, status-based delivery updates.

**Explicitly OUT of Phase 1** — do not build these now even if they seem
easy: iOS app, live chat/ticketing, AI intro-video clip, rider bonus
engine, 2FA, advanced analytics dashboards, full marketing website.
(Live GPS map tracking was on this list; it became the first Phase 2
feature on 2026-11-30, see the "Live delivery tracking" rule above.)

(Stale note removed 2026-09-27: this used to say restaurant item-creation
was Admin-only for Phase 1. It isn't — restaurants have always been able to
create AND edit items, per the "Item creation" and "Categories are
kitchen-creatable" bullets above; that line contradicted the actual
confirmed rule and the shipped code.)

If asked to build something on this excluded list, flag it rather than
just building it — scope creep here directly threatens the Oct 2 date.

## Design reference

Three Claude Design flatboards exist (Customer App, Restaurant Portal,
Rider Portal) — screens include the "lock kitchen" and "club kitchens"
bottom sheets that implement the category-lock UX, the status-based order
tracking screen, and the full-screen "new order"/"new delivery" takeover
alerts. Match these screens' layout, copy tone, and component patterns
when building the real UI — don't redesign from scratch.

## Working conventions

- API routes live under `/api/v1/...` (see `src/routes/index.js`)
- Auth: Bearer JWT, `requireAuth([...types])` middleware restricts by user
  type (`customer` | `restaurant` | `rider` | `admin`)
- Money fields are `decimal(10,2)` / `decimal(12,2)` — never use floats for
  currency anywhere in the stack
- Restaurants CANNOT self-create via the OTP endpoint — `auth.controller.js`
  already enforces this; keep that behavior if touching auth code
