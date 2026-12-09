# Fengle Backend — API Reference

All endpoints are mounted under `/api/v1` (base: `http://localhost:4000/api/v1` in dev), except `/health` at the server root. Auth is Bearer JWT (`Authorization: Bearer <token>`) obtained via OTP (customer/rider/restaurant) or email+password (admin). `requireAuth([...types])` attaches `req.auth = { id, type }`; `type` ∈ `customer` | `restaurant` | `rider` | `admin`.

Companion Postman collection: `postman/Fengle-Backend.postman_collection.json` (test scripts auto-capture tokens/IDs into collection variables).

**Response naming:** bodies are snake_case (matching DB columns) **except** where the Customer App contract specified camelCase — those fields are camelCase and called out below (`riderRating`, `restaurantRating…`, category `prepTime…`/`minOrder`/`clubPartnerIds`, item `avgRating`/`ratingCount`).

> **Admin accounts are bootstrapped via CLI, not an API endpoint** (same manual-only posture as restaurant onboarding):
> `node scripts/create-admin.js "Name" "email@example.com" "password" super_admin`

---

## Auth (`/auth`)

| Method | Path | Auth | Body | Notes |
|---|---|---|---|---|
| POST | `/auth/otp/request` | — | `{ phone, purpose, existing_only? }` | `purpose`: `login`\|`signup`\|`restaurant_login`\|`rider_login`. 10-digit phone. Response `{ message, expires_in_minutes }`. **A number that can't log in gets no SMS and no OTP row** (saves the cost and a wait for a code that never works), with the same wording `verify` uses: `restaurant_login` for a phone with no kitchen → **404** "This number is not registered as a partner restaurant. Please contact admin for onboarding."; `rider_login` with `existing_only: true` (boolean) for an unknown phone → **404** "No partner account uses this number. Sign up in the Fengle Rider app first, or contact Fengle." (without the flag an unknown rider number still gets a code, because the first OTP creates the account); a **suspended** kitchen or rider → **403** "Your account has been suspended. Contact support." (a paused/inactive kitchen can still log in). Customer `login`/`signup` is unchanged. Trade-off the user accepted: this reveals whether a number is a registered kitchen. Demo numbers (`DEMO_LOGIN_PHONES`) follow the same rules, so a demo number must also exist as a kitchen/rider to request that purpose. Sent by SMS through Fast2SMS when the `FAST2SMS_*` keys are set; a provider failure returns 502 `{ error }` (the app should offer a retry). With no keys set the OTP is only logged on the server as `[otp] no SMS provider configured — OTP for <phone>: <code>`. **Demo logins**: a phone listed in `DEMO_LOGIN_PHONES` always gets the fixed `DEMO_LOGIN_OTP` and no SMS is sent (for Play Store review and demos; off unless both env vars are set). |
| POST | `/auth/otp/verify` | — | `{ phone, otp, purpose, name? }` | → `{ token, user: { id, phone, name, type } }`. First verify auto-creates customer/rider accounts. `restaurant_login` for an un-onboarded phone → **404** (restaurants are admin-onboarded only). 5 attempts max (429), 5-min expiry. |
| POST | `/auth/admin/login` | — | `{ email, password }` | → `{ token, user: { id, name, email, role, type } }`. 401 on bad credentials. |
| GET | `/auth/session` | any | — | Validates a persisted token on app boot → `{ user }`. 401 if the token is missing/expired or the account no longer exists. |
| POST | `/auth/logout` | any | `{ device_token? }` | JWTs are stateless — logout is the client discarding its token. It deregisters the push `device_token` if one is sent, and **a rider who logs out is set `inactive` (offline) on the server** (only an `active` rider is touched; a suspended one stays suspended, and orders already assigned to them are unaffected). A **new rider** (self-signup) is created `inactive` — riders go online themselves via `PATCH /riders/me/availability`. |

### Dev-only: read the last OTP

`GET /dev/last-otp?phone=<10-digit>` → `{ phone, otp, requestedAt }` (404 if no OTP was requested for that phone since the server started, or if an SMS provider is configured — then the code only goes out by SMS). In-memory only, and the router is **not mounted at all** when `NODE_ENV=production` (it was briefly open on production on 2026-10-01 to 2026-10-05 for pre-launch testing and is closed again).

### Dev tools: advance an order / add wallet credit

No Restaurant/Rider panel exists yet, so a placed order stays `placed` forever. These dev-only helpers drive the **real** order handlers (acting as the order's restaurant and assigned rider — ETA, COD collection and state checks all behave as in production). None of them exist in production: the scripts refuse to run and the `/dev` router is not mounted.

```bash
node scripts/advance-order.js <orderId>                 # ONE step (placed→accepted→picked_up→on_the_way→delivered)
node scripts/advance-order.js <orderId> --to=delivered  # up to a step (or --all)
node scripts/add-credit.js <10-digit phone> <amount>    # e.g. 6558899886 500 — the customer must have logged in once
```

**Staging server** (`APP_ENV=staging`, see `deploy/staging/RUNBOOK.md`): `GET /health` also returns `environment` (`staging`; on the live server `production`). The dev routes are mounted there too (with `ENABLE_DEV_TOOLS=true`) but every `/dev/*` call needs the header `X-Dev-Key: <DEV_TOOLS_KEY>` (403 without it); on a developer's own machine they stay open as described here. The live server never mounts them.

Same thing over HTTP (no auth on a developer's machine): `POST /dev/orders/:id/advance` with optional `{ to }` → `{ orderId, status, steps, notes, eta_minutes, rider_id, payment_status }`; `POST /dev/wallet/credit` with `{ phone, amount }` → `{ phone, added, balance }`. Errors: 409 for advance (unknown/cancelled order), 400 for credit. If no rider is free the dev rider (9000000201) is assigned directly. A **delivered order still needs its kitchen rated or skipped** before the customer can place another order (the rating gate applies to dev orders too).

### Staging only: simulated ride (`/dev/orders/:id/ride`)

So live tracking can be tested without moving: `POST /dev/orders/:id/ride` moves the order's assigned rider along the road (Google Routes path when `GOOGLE_ROUTES_API_KEY` is set, else a straight line) with a position ping every ~3 s, written through the real `PATCH /riders/me/location` handler (same fields: position, heading, time; speed is sent and, as for the app, not stored). Parameters (body or query string): `speed_kmh` (1-300, default 25), `interval_ms` (500-10000, default 3000), `last_km` (start with only that many km left, to reach "arrived" quickly), `restart` (replace a ride already running). The order needs a rider and must be `accepted` (the rider rides from their last position to the kitchen: phases `to_pickup` then `at_pickup`; the customer sees no position yet) or `picked_up` / `on_the_way` (the rider rides from the kitchen to the delivery address: `to_customer`, the customer sees the moving rider and the route). It ends by itself at the destination (`stopped_reason: arrived`, the last ping exactly on it), when the order leaves that status (`order_is_delivered`...), when the rider changes, or after 3 h; the order status is never changed by it. A second start for the same order is a no-op (`already_running: true`). `POST /dev/orders/:id/ride/stop` and `GET /dev/orders/:id/ride` (progress) are safe to call any time. While it runs, the rider phone's own pings are ignored. Every call answers **403 unless `APP_ENV=staging`**, so it can never run on the live server; it also needs the `X-Dev-Key`. Server restart ends all rides. From a developer's machine: `bash deploy/staging/ride.sh start <order_id> [speed_kmh] [last_km]`.

### Dev seed data

`npm run seed` (idempotent; never resets an existing stock toggle) loads the 11 Customer App categories with their 49 items, **7 active dev restaurants** around Newtown, Kolkata (centre 22.58, 88.47 — override with `SEED_CENTER_LAT`/`SEED_CENTER_LNG`), and one active dev rider. Restaurants are deliberately split into pairs so club/lock can be exercised: Bengali↔Chinese, Bengali↔Sweets, North Indian↔Mughlai, Mughlai↔Biryani, South Indian↔Chaat, South Indian↔Tiffin, Thali↔Continental. Any other combination (e.g. Bengali + North Indian) has no shared kitchen and quotes `clubbable:false` (Lock). Dev restaurant login phones are 9000000101–9000000107; dev rider 9000000201.

## Profile (`/profile`) — customer

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/profile/me` | — | → `{ profile: { id, name, phone, email, photo_url, veg_only, wallet_balance, notification_prefs, agreementRequired } }`. |
| PATCH | `/profile/me` | any of `{ name, email, photo_url }` | Phone isn't editable (it's the login identity). **`name` (2026-12-08):** trimmed, inner spaces collapsed, 2-60 characters, letters of any script (with their vowel signs / joiners), spaces and `. ' -` only, starting with a letter (the Customer app's own rule); otherwise **422 `{ error, code: "name_invalid" }`** and nothing is saved. The Customer app requires a name after login; `POST /orders` does NOT check it yet (installed v8 apps have no name screen). |
| PATCH | `/profile/preferences` | `{ veg_only }` | Cross-device veg-only sync. |
| PATCH | `/profile/default-address` | `{ address_id }` | Sets the default; returns the full address list. Equivalent to `PATCH /addresses/:id {is_default:true}`. |
| POST | `/profile/accept-agreement` | `{ agreement_version }` | The Customer app's one-time T&C popup — see "Customer app T&C popup" below. **Not** the restaurant/rider agreement feature; no file upload here. |

## Addresses (`/addresses`) — customer

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/addresses` | — | Default first. |
| POST | `/addresses` | `{ label, address_line, lat, lng, is_default? }` | The first address saved is always the default. 201 with the full list. |
| PATCH | `/addresses/:id` | any of `{ label, address_line, lat, lng, is_default }` | `is_default:true` un-defaults the others. |
| DELETE | `/addresses/:id` | — | Deleting the default promotes the most-recently-added remaining one. |

Orders never FK to this table — `POST /orders` snapshots `delivery_lat/lng/address` onto the order, so deleting an address never touches order history.

## Catalog

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/categories` | public | Optional `?lat=&lng=`. → `{ categories: [{ id, name, blurb, image_url, prepTimeMinMinutes, prepTimeMaxMinutes, minOrder, clubPartnerIds }] }`. **Always returns usable values** (kitchen-created categories start with none): `prepTime…` falls back to **30–40** when the category has none, `minOrder` to the global ₹50, and `image_url` to the first dish photo in the category (else `null` — show a placeholder). `blurb` is `null` when there is none. **Without `lat`/`lng`** every active category is returned (unchanged). **With both**, only categories that have at least one available item at an in-range active kitchen are returned (same rule as `GET /categories/:id`), so a brand-new category with nothing in stock never shows as an empty tile; `clubPartnerIds` is then filtered to the categories returned. Passing only one, or a non-number, is a 400. `clubPartnerIds` = other categories sharing ≥1 active restaurant platform-wide — a discovery **hint**; the real location-aware club decision is `POST /cart/quote`. |
| POST | `/categories` | admin | `{ name, description?, image_url?, prep_time_min_minutes?, prep_time_max_minutes?, min_order_override? }` → 201 `{ category }`. Held to the same duplicate rule as kitchens: an exact duplicate of an existing category (normalized — "Momos" when "Momo" exists, "Chowmein" when "Chow Mein" exists) → **409** `{ code: "category_exists", error, category }`. Admins don't get the fuzzy "similar" warning or the kitchens' strict character rule (seeded names like `Thali / Combos` need `/`). |
| GET | `/categories/:id?lat=&lng=` | public | Category header + `sections: [{ title: "Popular", items }, { title: "More", items }]`. Popular = top 3 **orderable** dishes by rating count then average; "More" lists the other orderable dishes first, then the ones that cannot be ordered right now (each item has `available` / `unavailable_reason`, see **Unavailable dishes are listed, flagged** below). lat/lng required (location-filtered, 7 km). |
| GET | `/categories/:categoryId/items?lat=&lng=` | public | Older flat-list shape of the same items (orderable ones first, then the flagged ones). |
| GET | `/items/popular?lat=&lng=&limit=6` | public | Cross-category "Popular picks" for Home (limit 1–50, default 6). Same location filter and item shape as the other catalog reads, ranked by rating count then average; unrated items are tie-broken by position within their category, so a fresh catalog shows a spread of categories. |
| GET | `/items/search?q=&veg=&lat=&lng=` | public | Name/description match across all categories, same location filter. `veg=true` → veg items only. |
| POST | `/items` | admin/restaurant | `{ category_id, name, description?, price, image_url?, is_veg? }`. Restaurants only for categories they're approved for (403 otherwise); a restaurant-created item is automatically in stock at that restaurant. **Validation (400 unless noted):** `name` non-empty string ≤150 chars (trimmed); `price` a positive number up to 100000 (a numeric string like `"120.50"` is accepted; `0`, negatives, `""`, `"abc"`, booleans are not); `is_veg` must be a real boolean when sent (default false — the string `"false"` is rejected, not coerced); `description` ≤255 chars; `image_url` an `http(s)://` URL ≤500 chars (use the URL returned by `POST /uploads/image`); unknown/inactive `category_id` → **404**. |
| PATCH | `/items/:id` | admin/restaurant | Edit any of `{ name, price, is_veg, image_url, description }` → **200** `{ item: <updated row> }` (row shape as `POST /items`; `price` a decimal string). **Same validation as `POST /items`** (shared code): `price` positive ≤100000, `is_veg` strict boolean, `name` 1–150 chars, `image_url` http(s) ≤500 or **`null`/`""` to remove the photo**, `description` ≤255 or `null`; `null` is not allowed for name/price/is_veg. **400** for an empty body / only unknown fields (`is_active`, `id`… are ignored as non-editable). **`category_id` cannot change** — sending a different one is a 400 (sending the item's current one is harmless). **Who:** a restaurant may edit **any** item whose category is in its `restaurant_categories` (same rule as `GET /restaurants/me/menu`), **including admin-seeded items** — otherwise **403**; admin may edit any item. Unknown or inactive item → **404** (checked before the 403). **The item is shared:** the edit shows for every kitchen and every customer. **Existing orders keep their money** — `order_items.unit_price`/`subtotal` and the order's `item_total`/GST/`grand_total` are snapshots taken at placement, and invoices are built from them — and the item's `name` is **snapshotted** onto `order_items.item_name` at placement, so past orders keep the name they were ordered under and a rename never rewrites history (the photo is not snapshotted). New quotes/orders use the new price. Replacing a photo leaves the old uploaded file on disk. |
| PATCH | `/restaurants/:restaurantId/items/:itemId/availability` | restaurant (self) | `{ is_available }` — the stock toggle. |

Every item payload includes `avgRating` (1 decimal, or `null` if unrated) and `ratingCount`. There's no per-item rating submission — an item's rating is the average `restaurant_rating` over delivered orders containing it (how customers rated the kitchen that cooked it).

## Cart (`/cart`) — customer

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/cart/quote` | `{ items: [{item_id, quantity}], delivery_lat, delivery_lng, coupon_code? }` | Server-computed pricing **and the club/lock check** for the Lock/Club kitchen sheets — call it with the *proposed* cart (including "what if I add this item from another category"). Never persists, never reveals restaurant identity. Response: `{ valid, minOrderOk, categoryIds, clubbable, isClubbed, itemTotal, deliveryFee, cgstAmount, sgstAmount, couponDiscount, couponError, grandTotal, reason }`. `clubbable:false` (no single kitchen nearby can serve the whole cart) → show the Lock sheet; that response has no price/coupon fields. `couponDiscount` is 0 and `couponError` a reason string whenever `coupon_code` doesn't apply (invalid/expired/ineligible/below its own min order/limit already used) — `grandTotal` already nets a valid discount, the app doesn't recompute. See "Coupons" below. 400 only for malformed input / >2 categories. |

## Payments (`/payments`) — customer

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/payments/methods` | — | `{ methods: [{ id, label, enabled, balance? }], razorpay_key_id }` — `wallet` includes the Fengle-credits balance. `razorpay_key_id` is the **public** key_id (safe to ship to the client — never the secret), `null` until `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` are both set in `.env`. No saved cards/UPI handles yet (gap). |
| POST | `/payments/upi/initiate` | `{ order_id }` | Idempotent — returns the order's existing `razorpay_order_id` payment object if `POST /orders` already created one, now including `dev_stub`. |
| POST | `/payments/card/charge` | `{ order_id }` | Dev-stub mode (no Razorpay keys): auto-succeeds and marks the order paid. With real keys: **501** — use Razorpay Checkout + `POST /orders/:id/confirm-payment` instead (direct server-side card charging isn't built). |

**Real Razorpay flow — live in test mode on production since 2026-10-01.** `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` are set in prod `.env` (test-mode keys, from the client's new Razorpay account). Verified directly against the live server: `POST /orders` with `payment_method: upi` returned a genuine Razorpay order (`order_...`, real `entity`/`amount_due`/`amount_paid` fields, `dev_stub: false`); `POST /orders/:id/confirm-payment` rejected a wrong signature (400) and accepted a correctly-computed one, marking the order paid. **Not yet verified: an actual payment captured through Razorpay's hosted Checkout UI** (the app session's WebView integration) — only the server-side order-creation and signature-verification logic has been confirmed directly; end-to-end with a real Checkout session is still pending that session's own test.

`POST /orders` (for `upi`/`card`/`netbanking`) creates a **real** Razorpay Order via the Orders API and returns `payment: { id, amount, currency, status, dev_stub: false, ... }` — `id` is the real `razorpay_order_id` to open Checkout with. `POST /orders/:id/confirm-payment` then verifies the signature server-side: `HMAC_SHA256(order.razorpay_order_id + "|" + razorpay_payment_id, RAZORPAY_KEY_SECRET)` must equal `razorpay_signature`, else 400. **`razorpay_order_id` always comes from the order row the server itself created and stored at placement — never trusted from the request body** — even if the client sends one (harmless either way), only the server's own stored value is used, so a client can't point verification at a different order's payment. Toggling `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` unset↔set is the only thing that switches dev-stub↔real mode anywhere in the payment flow — no code changes.

**Unpaid online orders** (added 2026-10-30): a UPI/card/netbanking order is created *before* the payment screen opens (cart, prices, fee and coupon are locked in), so one is left behind whenever the payment fails or is abandoned. Kitchens never see it (only paid or COD orders reach them). It is cleaned up three ways: (1) `POST /orders/:id/cancel` by the customer works at ANY time for an unpaid online order (the 60 s window still applies to paid and COD orders), and the app calls it on a failed or dismissed payment; (2) a job (every minute, and once at boot) cancels unpaid online orders older than `PAYMENT_EXPIRY_MINUTES` (default 5) with `cancelled_by: system`, `cancel_reason: payment_not_completed`, voiding the coupon use; (3) a payment that still lands afterwards is returned to the customer as Fengle credits (webhook, or `confirm-payment` -> 409 `{ code: "order_expired", payment_status: "refunded" }`). These cancelled orders are hidden from `GET /orders` for customers and from `GET /admin/orders` unless `?include_unpaid=1`.

**Razorpay webhook** (added 2026-10-01): `POST /payments/razorpay/webhook` — called by Razorpay's servers, no JWT. Trusted only if `X-Razorpay-Signature` equals `HMAC_SHA256(raw request body, RAZORPAY_WEBHOOK_SECRET)` (the secret chosen when the webhook is created in the Razorpay dashboard, not the API key secret); 400 otherwise, 503 while the secret is unset. It is the safety net for a payment that succeeds when `confirm-payment` never arrives. Only `payment.captured` is acted on, matched to the order by `razorpay_order_id`:
- order still unpaid → marked `paid` (and announced to the kitchen if `placed`), exactly like `confirm-payment`;
- order already `cancelled` while unpaid → the full `grand_total` is credited to the customer's wallet and `payment_status` becomes `refunded`;
- order already paid/refunded, or no such order → nothing changes.

Every correctly-signed event gets 200 (`{ received, handled, result? }`) so Razorpay stops retrying; duplicates and concurrent deliveries are safe (each write is conditional on the order still being unpaid). `payment.failed` is ignored — the customer can retry on the same Razorpay order.

## Orders (`/orders`)

| Method | Path | Auth | Body | Notes |
|---|---|---|---|---|
| POST | `/orders` | customer | `{ items: [{item_id, quantity}], delivery_lat, delivery_lng, delivery_address, payment_method, coupon_code? }` | `payment_method` ∈ `upi`\|`card`\|`netbanking`\|`cod`\|`wallet`. Max 2 categories, min ₹50. **403 `{ error, blocking_order_id }` if the customer has an unresolved kitchen-rating gate** (see below). Routes to nearest capable restaurant; if no single restaurant serves a 2-category cart it splits into two orders (`{ message, orders: [...] }`) — **a coupon is never applied to a split order** (message says so); 409 if nothing can fulfil it. GST is `cgst_amount`+`sgst_amount` (2.5%+2.5% of `item_total`), included in `grand_total`. An invalid/expired/ineligible/limit-exceeded `coupon_code` never blocks placement — the order object gains `couponError` (a reason string) and simply isn't discounted; a valid one sets `coupon_id`/`coupon_code`/`coupon_discount_amount` and nets the discount into `grand_total`. See "Coupons" below. `wallet` debits the full amount immediately and marks it paid (402 + auto-cancel if balance is short); `cod` skips payment; others return a `payment` object. |
| GET | `/orders/active` | customer | — | (2026-12-08) Same rows and shape as `GET /orders`, only orders still in progress: status not `delivered`/`cancelled`, and paid or COD (an unpaid online order isn't in progress). Newest first. For the Home screen's order bar. |
| POST | `/orders/:id/confirm-payment` | customer | `{ razorpay_payment_id, razorpay_signature }` | Signature verification auto-succeeds in dev stub. |
| POST | `/orders/:id/cancel` | customer | — | **Buffer-window rule (policy 2026-09-18):** only while status is `placed` (restaurant hasn't accepted) **and** within `ORDER_CANCEL_BUFFER_SECONDS` (default **60**, confirmed) of placing; else 409. Drive the countdown from `cancellable_until` (see below), not a client clock. Refunds to wallet if already paid. |
| POST | `/orders/:id/rate-rider` | customer | `{ rating: 1–5, comment? }` | Only after delivery. A comment is never required server-side (the "prompt when ≤2" is UX only). |
| POST | `/orders/:id/rate-restaurant` | customer | `{ rating: 1–5, comment? }` | Only after delivery. Clears the rating gate. |
| POST | `/orders/:id/skip-restaurant-rating` | customer | — | Clears the gate without a rating (still rateable later). |
| GET | `/orders/:id/rider` | customer | — | → `{ rider: { name, phone } }` once assigned (404 before). **Real phone number for now** — no telephony-masking vendor integrated (gap). |
| GET | `/orders/:id/invoice` | customer | — | Structured GST invoice: `invoiceNumber` (`INV/<FY>/<order id>`), issuer, `billedTo`, `lines`, `taxableValue`, `cgstAmount`, `sgstAmount`, `deliveryFee`, `invoiceTotal`. Issued by the platform, never the restaurant. |
| GET | `/orders/:id/invoice/pdf` | customer | — | Same data as a one-page PDF (`application/pdf`, inline). |
| POST | `/orders/:id/reorder` | customer | `{ delivery_lat?, delivery_lng?, delivery_address?, payment_method? }` | Re-runs the full `POST /orders` pipeline (routing, tax, min-order, rating gate) with the original's still-confirmed items at **current** prices/stock. Falls back to the default saved address and the original payment method if omitted. |
| POST | `/orders/:id/accept` | restaurant | `{ unavailable_item_ids?: [] }` | Only from `placed`. Dropped items reduce `item_total`, GST is recomputed from the new total, and the full `grand_total` delta is refunded to wallet if paid. Auto-assigns the nearest free active rider. |
| POST | `/orders/:id/reject` | restaurant | — | Cascades to the next candidate restaurant, or cancels + refunds if none remain. |
| POST | `/orders/:id/start-preparing` | restaurant | — | Only from `accepted`. |
| POST | `/orders/:id/mark-ready` | restaurant | — | "Mark ready": the food is ready for the rider to collect. Only from `accepted`, else 409 (403 if it isn't your order). Sets `ready_at` (returned as `{ message, ready_at }`) and is **idempotent** — repeat calls keep the first timestamp. A signal only: it does not change `status` and rider pickup isn't blocked on it. `ready_at` appears on the order object (restaurant/rider/customer reads). |
| POST | `/orders/:id/picked-up` | rider | — | Only from `accepted`. Sets the one-time `eta_minutes`. |
| POST | `/orders/:id/on-the-way` | rider | — | Only from `picked_up`. |
| POST | `/orders/:id/delivered` | rider | `{ delivery_otp, cod_amount_collected? }` | Only from `on_the_way`. **`delivery_otp` is required** (added 2026-09-27) — a 4-digit code shown only to the customer (see `delivery_otp` below); a mismatch is 400 "Incorrect delivery code...". Orders placed before this feature shipped have no stored code, so the check is skipped for those. `cod_amount_collected` is still **required and must exactly equal `grand_total` for COD** — creates the rider's COD wallet liability. |
| GET | `/orders` | customer/restaurant/rider | — | Own orders. Each row adds `items: [{ item_id, name, quantity, category_id, category_name }]` (confirmed items only; `name` is the snapshot taken at placement), `categories: [{ id, name }]` (two for a clubbed order) and `category_name` (categories joined with " + ", e.g. "Bengali + Chinese (Indo)"). **For a rider (and restaurant/admin) requester only**, each row also has `restaurant_name`, `restaurant_address`, `restaurant_lat`, `restaurant_lng` (the pickup kitchen — CLAUDE.md: riders can see this, customers never can; absent entirely for a customer requester, not just null). **For a rider (and admin) requester only — NOT restaurant** (added 2026-09-30), each row also has `customer_phone`, mirroring the customer's existing "call the rider" ability (`GET /orders/:id/rider`) in the other direction; a restaurant requester still gets neither customer name nor phone, only `delivery_address` (existing, unrelated, deliberate gap). Restaurants only see `paid`/`cod` orders. |
| GET | `/orders/:id` | customer/restaurant/rider/admin | — | Full detail. `items` are the order_items rows **plus** `name` (the name the item had **when ordered** — snapshotted, immune to later renames) and `category_name` (includes dropped items — filter on `status === "confirmed"`); the order also has `categories`, `category_name`, `cancelled` (bool), `riderRating`, `riderRatingComment`, `restaurantRating`, `restaurantRatingComment`, `restaurantRatingSkipped`, and `rider: { name, phone }` once assigned. **For a rider (and restaurant/admin) requester only**, also `restaurant_name`, `restaurant_address`, `restaurant_lat`, `restaurant_lng` — the pickup kitchen, for the rider's "Navigate" deep-link; a customer requester never gets these fields at all. **For a rider (and admin) requester only — NOT restaurant** (added 2026-09-30), also `customer_phone` — same asymmetric pattern as the restaurant fields above, just gated differently: `customerContactFields()` in `order.controller.js`, right next to `restaurantContactFields()`. Visible as soon as a rider is assigned (status `accepted` onward), same timing as the customer already seeing the rider's phone. |
| GET | `/orders/:id/status` | customer/restaurant/rider/admin | — | Lightweight poll target: `{ status, cancelled, eta_minutes, picked_up_at, delivered_at, cancelled_at, rider_assigned }`. |

**Rating gate.** A delivered order with no `restaurant_rating` and `restaurant_rating_skipped = false` blocks every new `POST /orders` (and reorder) with a 403 naming `blocking_order_id`, until `rate-restaurant` or `skip-restaurant-rating` is called for it. This is the real enforcement; the app's prompt is only UX.

**`cancellable_until`** (ISO timestamp) is on every order object returned by `POST /orders` (each order in a split), `POST /orders/:id/reorder`, `GET /orders`, `GET /orders/:id` and `GET /orders/:id/status`: the moment the cancel window closes (`created_at` + 60 s). It is `null` as soon as the order is no longer `placed` (restaurant accepted, cancelled, delivered…), and for a still-`placed` order a timestamp in the past means the window has lapsed. The server is the source of truth: compare it against a server-derived now (e.g. the response `Date` header) rather than trusting the device clock, and let `POST /orders/:id/cancel` be the final arbiter.

Order `status` ∈ `placed`\|`accepted`\|`picked_up`\|`on_the_way`\|`delivered`\|`cancelled`. There is no `refunded` status — the history "REFUNDED" badge maps to `payment_status === "refunded"`.

**`delivery_otp`** (added 2026-09-27): a 4-digit code generated once per order at placement (same lifetime as the order — a reorder is a new order with its own fresh code). It appears **only on a customer's own reads** of that order (`POST /orders`, `POST /orders/:id/reorder`, `GET /orders`, `GET /orders/:id` when `req.auth.type === "customer"`) — a restaurant, rider or admin reading the same order never sees this field at all, by design (a real rider gets it only by asking the customer). The customer app should show it once a rider is assigned, and the rider app collects it verbally and submits it with `POST /orders/:id/delivered`. Not exposed on `GET /orders/:id/status` (that endpoint stays intentionally minimal).

## Wallet (`/wallet`) — customer or rider

| Method | Path | Notes |
|---|---|---|
| GET | `/wallet/balance` | `{ balance }`. |
| GET | `/wallet/ledger?limit=&offset=` | `{ ledger: [...] }`, newest first. `reason` ∈ `cod_collected`\|`settlement_payout`\|`settlement_deduction`\|`order_refund`\|`order_payment`\|`manual_adjustment`. |
| GET | `/wallet/me` | Combined `{ balance, history }` (kept for the Rider Portal). |

## Coupons (`/coupons`) — customer

| Method | Path | Notes |
|---|---|---|
| GET | `/coupons/mine` | Every currently active, in-date coupon this customer is eligible for (per its `target_type` — see below), **excluding one that's globally exhausted** (`total_usage_limit` reached by anyone). → `{ coupons: [{ id, code, title, description, discount_type, discount_value, max_discount_amount, min_order_value, valid_until, already_used }] }`. `already_used` means this customer is already at their own `usage_limit_per_user` for that coupon (default 1) — the row is still returned (so the app can show it as spent), not hidden. |

See "Coupons" below (full targeting/discount/limits contract, shared by this, `POST /cart/quote`, and `POST /orders`) and the Admin Panel's own Coupons subsection for `POST`/`GET`/`PATCH /admin/coupons`.

## Favorites (`/favorites`) — customer

| Method | Path | Notes |
|---|---|---|
| GET | `/favorites` | Favorited active items. |
| POST | `/favorites/:itemId` | Idempotent (re-favoriting isn't an error). |
| DELETE | `/favorites/:itemId` | |

## Notifications (`/notifications`)

| Method | Path | Auth | Body | Notes |
|---|---|---|---|---|
| POST | `/notifications/register-device` | customer/restaurant/rider | `{ token, platform: 'android'\|'ios' }` | `token` is the device's **native FCM registration token** (what the apps send). An Expo push token (`ExponentPushToken[…]`) is also accepted and sent via Expo. Upserts for the caller's own account, and first removes the same token from any other account (a phone only gets pushes for whoever is logged in on it). `POST /auth/logout { device_token }` unregisters it. |
| PATCH | `/notifications/settings` | customer | any of `{ order_updates, promotions }` | Merges into existing prefs → `{ notification_prefs }`. `order_updates: false` stops the customer's order pushes. |

**Sending** (`src/services/push.service.js` + `src/services/orderNotifications.service.js`): pushes go **straight to Firebase Cloud Messaging** (HTTP v1 API, Firebase project `fengle-1a2b3`). The server authenticates with the service-account JSON at `FCM_SERVICE_ACCOUNT_FILE` (kept in the gitignored `secrets/` folder) by signing an OAuth JWT with Node's `crypto`, so there's no Firebase SDK and no extra dependency. If the variable is unset, FCM pushes are skipped with a warning. Any Expo-format tokens go through the Expo Push Service instead (optional `EXPO_ACCESS_TOKEN`). Every message uses Android channel `orders` and carries `data: { type, orderId }` (string values). Sending is fire-and-forget after the response (a failure is only logged), and tokens FCM reports as `UNREGISTERED`/invalid (or Expo as `DeviceNotRegistered`) are deleted.

| Event | To | `data.type` | Message |
|---|---|---|---|
| Order becomes visible to the kitchen (COD/wallet at placement, online payment confirmed, or re-routed after a reject) | restaurant | `new_order` | "New order #id": item count, total, COD flag |
| Rider auto-assigned when the kitchen accepts | rider | `new_delivery` | "New delivery #id": pickup kitchen name, cash to collect |
| Accepted | customer | `order_update` | "Order confirmed" (plus a wallet-refund line if items were dropped) |
| Picked up | customer | `order_update` | "Out for delivery" with the one-time ETA |
| On the way | customer | `order_update` | "On the way" |
| Delivered | customer | `order_update` | "Delivered" and a prompt to rate |
| Cancelled because no kitchen could take it | customer | `order_update` | "Order cancelled" (plus a refund line) |

Customer pushes never name the kitchen. A customer's own cancellation sends nothing.

## Image uploads (`/uploads`) — restaurant or admin

| Method | Path | Notes |
|---|---|---|
| POST | `/uploads/image` | `multipart/form-data` with exactly **one file field named `image`**. Accepts **JPEG, PNG or WebP**, identified by the file's actual bytes (the client's Content-Type and file name are ignored, so a renamed text file or an SVG is rejected). Max **5 MB** (413 above that). The server **re-encodes every upload as WebP** (longest side ≤1000 px, quality 78, EXIF/GPS stripped; `sharp`, one conversion at a time), so the stored file is always `.webp` whatever was sent; undecodable/corrupt bytes or >40 megapixels → 400. → **201** `{ url }` — an **absolute** URL like `http://192.168.1.16:4000/uploads/<uuid>.webp`, ready to send as `image_url` to `POST /items`. Agreement selfies are *not* converted. |

Errors: **400** — no file, wrong field name, more than one file, not multipart, empty file, or not a JPEG/PNG/WebP; **413** — larger than 2 MB; **401** — no token; **403** — customer/rider token.

- **Files** are stored on disk under `fengle-backend/uploads/` (gitignored) with a random UUID name — the client's file name is never used — and served publicly (no auth) at `GET /uploads/<name>` with long cache headers, `X-Content-Type-Options: nosniff` and `Cross-Origin-Resource-Policy: cross-origin` (helmet's default `same-origin` would stop Expo web rendering them in an `<img>`). No directory listing.
- **URL base:** `PUBLIC_BASE_URL` if set (trailing slash is fine), otherwise the request's own protocol + Host. The URL is stored verbatim in `items.image_url`, so **in dev set `PUBLIC_BASE_URL` to an address every device can reach** (e.g. `http://192.168.1.16:4000`): a URL built from an emulator-only host such as `10.0.2.2` won't load on a real phone or in the customer app. Set it in production too (behind a proxy the request host is not the public one).
- **Production:** disk storage is dev-only. The response shape (`{ url }`) is the only contract — storage moves to S3 by replacing `saveImage` in `src/services/storage.service.js`.
- Uploaded files are never deleted automatically (replacing an item's photo leaves the old file behind) — cleanup is a later concern.

## Restaurant self-service (`/restaurants/me`) — restaurant

| Method | Path | Notes |
|---|---|---|
| GET | `/restaurants/me` | The logged-in restaurant's profile → `{ restaurant: { id, name, owner_name, phone, email, address, status, categories: [{ id, name }], agreementRequired } }` (categories sorted by name). Never includes `password_hash`; commission rate and radius are admin-managed and not exposed. |
| GET | `/restaurants/me/menu` | Every **active** item in the restaurant's approved categories (`restaurant_categories`), **including items currently switched off** — the customer catalog hides those, so this is the only way to find one to switch back on. → `{ items: [{ id, name, description, price, image_url, is_veg, category_id, category_name, is_available }] }`, ordered by category name then id. Unlike other item payloads `price` is a **number** here. `is_available` is `false` when there is no `restaurant_items` row (matches routing: no row = not in stock). Toggle with the existing `PATCH /restaurants/:restaurantId/items/:itemId/availability` (it creates the row if missing). |
| GET | `/restaurants/me/category-options?q=` | The category picker. → `{ categories: [{ id, name, joined }], exact, similar }`. `categories` = **every active category** (or those whose name contains `q`, also matching the normalized name, so `q=momos` finds `Momo`), ordered by name; `joined` = this kitchen already has it. `exact` / `similar` are computed **only when `q` is non-empty** (else `null` / `[]`): `exact` = the category whose normalized name equals the normalized `q`; `similar` = up to **5** close matches, best first, never including `exact`. Independent of the customer catalog, so it still lists categories that have no stock. |
| POST | `/restaurants/me/categories` | Body **either** `{ category_id }` (join an existing category) **or** `{ name, confirm_not_duplicate? }` (create a new one and join it) — see the subsection below. Both → 201 `{ category: { id, name } }`. |
| POST | `/restaurants/me/accept-agreement` | `multipart/form-data`: file field `selfie` (jpeg/png/webp by magic bytes, 2MB cap — same rules as `POST /uploads/image`) + field `agreement_version` (the version the app is showing). See "In-app agreement + selfie verification" below. |

Both are restaurant-token only (401 without a token, 403 for other user types). `/restaurants/me` is mounted ahead of the catalog routes so "me" is never read as a `:restaurantId`. For orders the Restaurant app uses the shared `GET /orders` (restaurants see only paid/COD orders, with `created_at` = placed time, item names and category names), `GET /orders/:id`, `accept`, `reject`, `start-preparing` and `mark-ready`.

### Categories: kitchens create their own (no admin approval)

Product decision (2026-09-21): a kitchen can add a category itself; nothing is reviewed. The safeguard is **duplicate prevention, enforced on the server** (an app's own checks are only UX): the customer must never see both "Momo" and "Momos". Admin cleanup (rename / merge / deactivate) comes later in the Admin Panel.

`POST /restaurants/me/categories`

- **`{ category_id }`** — join an existing category. 201 `{ category: { id, name } }`; **409** `{ code: "already_joined", error, category }`; **404** unknown or inactive; 400 if not a positive integer.
- **`{ name }`** — create + join. In order:
  1. **Validate** → 400 `{ code: "invalid_name", error }`: trimmed and whitespace-collapsed, **2–40 characters**, only letters (any script, e.g. Bengali), digits, spaces and `& ( ) - '`; must contain a letter; must not be nothing but filler words ("Food", "Food Corner"). All-lowercase input is title-cased (`hakka noodles` → `Hakka Noodles`).
  2. **Exact duplicate** (same normalized name) → **409** `{ code: "category_exists", error, category: { id, name, joined } }`. Never created, and `confirm_not_duplicate` does **not** bypass it — join it with `{ category_id }` instead. If the match is a deactivated category → 409 `{ code: "category_unavailable" }`.
  3. **Close match** and `confirm_not_duplicate !== true` → **409** `{ code: "similar_categories", error, similar: [{ id, name, joined }] }` (≤5, best first). Resend with `confirm_not_duplicate: true` (a real boolean — the string `"true"` doesn't count) once the kitchen has seen the suggestions.
  4. **Abuse cap** → **403** `{ code: "category_limit" }` once a kitchen has created `MAX_CATEGORIES_PER_RESTAURANT` (default **10**) categories — with no approval step, a buggy client mustn't be able to flood the shared catalog.
  5. Otherwise insert and join → **201** `{ category: { id, name } }`. Defaults: no description, photo, prep time or min-order override; active; `created_by_restaurant_id` = the kitchen (for admin cleanup). Two kitchens racing to create the same name: the database's unique indexes let one win; the other gets the same `category_exists` 409.
- Joining a category does **not** stock any items: they appear in `GET /restaurants/me/menu` as `is_available: false` until switched on.

**What counts as "the same"** (`src/utils/categoryName.js` is the single definition; the API never compares raw names). The name is lowercased, accents stripped (Latin script only — Bengali/Hindi vowel signs are kept), `&` → "and"; filler words dropped (`and food foods item items special specials cuisine dish dishes style corner house`); every word singularized (`momos→momo`, `sweets→sweet`, `sandwiches→sandwich`, `candies→candy`, `biryanis→biryani`); Indian spelling variants folded (`biriyani/briyani→biryani`, `chow mein/chaumin→chowmein`, `tandoori→tandori`, `ee→i`, `oo→u`, `ph→f`, `ss→s`, initial `w→v`); punctuation and spaces removed. So `Momo`/`Momos`/`MOMOS Special`, `Paneer Tikka`/`Panir Tikka`, `Chaat & Snacks`/`Chaat Snack` are one category. **"Close"** = normalized edit distance ≤1 when the shorter name is under 8 chars (≤2 otherwise) **or** one normalized name contains the other (≥3 chars) — e.g. `Mome` vs `Momo`, `Bengali Rolls` vs `Bengali`, `Indian` vs `South Indian`. Stored as `categories.name_normalized` (unique index, backfilled for the seeded ones) as a race-safe backstop; detection recomputes from the name, so an unkeyed legacy row can't let a duplicate through.

## Restaurants (`/admin/restaurants`) — admin only

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/admin/restaurants` | `{ name, owner_name?, phone, email?, address, lat, lng, radius_km?, commission_rate_percent?, category_ids: [] }` | The only way a restaurant enters the system. |
| GET | `/admin/restaurants` | — | |
| PATCH | `/admin/restaurants/:id` | any of `{ radius_km, commission_rate_percent, status, name, address, lat, lng }` | Commission changes are logged to `commission_config_history`. |
| POST | `/admin/restaurants/:id/categories` | `{ category_id }` | 409 if already served. |

## Riders (`/riders`) — rider

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/riders/me` | — | → `{ rider: { id, name, phone, vehicle_type, vehicle_number, status, wallet_balance, agreementRequired } }`. `name`/`vehicle_type`/`vehicle_number` are `null` until set — self-serve OTP signup only ever sets `name`, and only if passed on the first verify; the onboarding flow's vehicle step happens after that, via the next endpoint. |
| PATCH | `/riders/me` | any of `{ name, vehicle_type, vehicle_number }` | Fills in what signup doesn't collect. `name` 1–120 chars (trimmed); `vehicle_type` one of `bike`\|`scooter`\|`bicycle`\|`car` or `null`; `vehicle_number` ≤30 chars or `null` to clear it. `phone` isn't editable (login identity). Empty body → 400. → the updated profile, same shape as `GET /riders/me`. |
| PATCH | `/riders/me/availability` | `{ status: 'active'\|'inactive' }` | |
| PATCH | `/riders/me/location` | `{ lat, lng, heading?, speed?, accuracy?, recorded_at? }` | Position ping (see **Live delivery tracking**). |
| GET | `/riders/me/orders` | — | Active assigned deliveries, each with `restaurant_name`/`restaurant_address`/`restaurant_lat`/`restaurant_lng` (no items — use `GET /orders/:id` for those). |
| GET | `/riders/me/rate` | — | → `{ rate_per_km, min_earning_per_delivery }` — the live `RIDER_RATE_PER_KM`/`RIDER_MIN_EARNING_PER_DELIVERY` env values `settleRider()` actually pays with. Exists so a client-side earnings estimate never drifts once these placeholders are confirmed with the client and the env vars change. |
| POST | `/riders/me/accept-agreement` | `multipart/form-data`, same contract as `POST /restaurants/me/accept-agreement` above. | See "In-app agreement + selfie verification" below. |

## Admin (`/admin`) — admin only

| Method | Path | Notes |
|---|---|---|
| GET | `/admin/dashboard` | `{ totalOrders, activeRestaurants, activeRiders, pendingOrders }`. |
| GET | `/admin/orders?status=` | Latest 200. |
| GET | `/admin/riders` | |
| POST | `/admin/riders/:riderId/settle` | Manual settlement (no cron yet). |

---

## Admin Panel (`/admin/*`) — admin only

All list endpoints accept `?page=&limit=` (default limit 50, max 200) and return `{ ..., page, limit, total }`. Money fields in list/detail rows are numbers, not decimal strings, unless noted. None of these ever return `password_hash` or `delivery_otp` — every read goes through an explicit column list or the shared `scrubDeliveryOtp`.

### Dashboard

`GET /admin/dashboard` → `{ totalOrders, pendingOrders, activeRestaurants, activeRiders, statusCounts: {placed,accepted,...}, restaurantsByStatus: {active,inactive,suspended}, ridersByStatus: {...}, today: { orders, gmv }, last7Days: [{date:'YYYY-MM-DD', orders, gmv}] }`. `last7Days` is always exactly 7 points, oldest first, zero-filled for quiet days — never a variable-length array. GMV = sum of `grand_total` on **delivered** orders only.

### Orders

| Method | Path | Notes |
|---|---|---|
| GET | `/admin/orders?status=&q=&restaurant_id=&rider_id=&from=&to=&payment_method=` | `q` matches the order id (numeric) or a customer phone substring. `from`/`to` are ISO dates on `created_at`. Rows: `customer_id/name/phone`, `restaurant_id/name`, `rider_id/name`, `category_names` (array), `item_count`. |
| GET | `/admin/orders/:id` | `{ order, customer: {id,name,phone,email,status}, restaurant: {id,name,phone,address,status}\|null, rider: {id,name,phone,status}\|null, items, wallet_ledger, delivered_override: { by_admin_id, by_admin_name, reason, at }\|null }` — siblings of `order`, not nested inside it (`delivered_override` is set only when an admin used mark-delivered). `items` = order_items rows + `name`/`category_name`. No `accepted_at`/`on_the_way_at` (known gap — only `picked_up_at`/`delivered_at`/`cancelled_at` exist). |
| POST | `/admin/orders/:id/cancel` | body `{ reason? }`. Works at any pre-delivered/cancelled status, bypassing the customer's own 60s buffer rule. Sets `cancel_reason`, `cancelled_by: "admin"`; refunds to wallet if paid. 409 if already delivered/cancelled. |
| POST | `/admin/orders/:id/reassign-rider` | body `{ rider_id }`. Only while `accepted`\|`picked_up`\|`on_the_way`; new rider must be `active`. |
| POST | `/admin/orders/:id/mark-delivered` | **"Mark delivered (OTP issue)" override** (super_admin + ops; support 403 `forbidden_role`). Body `{ reason (required, 5-300 chars), cod_amount_collected }`. Only from `picked_up`\|`on_the_way` with a rider assigned (409 otherwise, also 409 if already delivered). COD: `cod_amount_collected` required and must equal `grand_total` (same 400 messages as the rider endpoint); online orders ignore it. Skips the delivery-code check and runs the SAME transaction as the rider's `POST /orders/:id/delivered` (shared `completeDelivery`: `delivered_at`, `payment_status` paid for COD, rider `cod_collected` ledger debit, frozen `rider_payout`, then the delivered push + waiting-order dispatch). Audit: `orders.delivered_override_by_admin_id` / `delivered_override_reason` / `delivered_override_at`. Response `{ message, order, delivered_override }`. Never hand-edit order status in the DB. |

### Riders

| Method | Path | Notes |
|---|---|---|
| GET | `/admin/riders?q=&status=` | Rows add `cod_liability_outstanding` (positive magnitude of a negative `wallet_balance`, else 0), `unsettled_delivery_count`, `last_active_at` (`riders.updated_at` — a proxy: bumped by the availability toggle and location ping, not literally "last delivery"), `agreementAcceptedAt`, `agreementVersion`. |
| GET | `/admin/riders/:id` | `{ rider: {...+ cod_liability_outstanding, unsettled_delivery_count, agreementAcceptedAt, agreementVersion}, wallet_ledger, orders }`. `orders` is the same row shape as `GET /admin/orders` list rows (via a shared helper), filtered to this rider. |
| POST | `/admin/riders/:id/verification` | `{ decision: 'approve'\|'deny', reason? }` | Approve/deny the rider's selfie; deny needs a reason. See "Approval gate" below. |
| GET | `/admin/riders/:id/agreement-selfie` | Streams the raw selfie bytes (`Content-Type` set from the stored image, no wrapper JSON). 404 `{ error }` if this rider never accepted in-app (exempt seed/dev row, or hasn't onboarded since the feature shipped). See "In-app agreement + selfie verification" below. |
| PATCH | `/admin/riders/:id` | body `{ status: 'active'\|'inactive'\|'suspended' }`. Suspended is already blocked from new auto-assignment (`autoAssignRider` only considers `active`) and from logging back in (see below). |
| POST | `/admin/riders/:riderId/settle` | Unchanged — manual settlement trigger (no cron yet). |
| GET | `/admin/settlements?rider_id=` | Settlement history straight from `wallet_ledger` (`settlement_payout`/`settlement_deduction` rows), joined with rider name/phone. |

### Restaurants

| Method | Path | Notes |
|---|---|---|
| GET | `/admin/restaurants` | Now paginated; each row adds `order_count`, `agreementAcceptedAt`, `agreementVersion`. |
| GET | `/admin/restaurants/:id` | `{ restaurant, categories: [{id,name}], order_count, rating: {avg, count}, commission_config_history }`. `restaurant` includes `agreementAcceptedAt`/`agreementVersion`. `rating` is the average `restaurant_rating` over this restaurant's delivered orders (same source as item ratings). |
| POST | `/admin/restaurants/:id/verification` | `{ decision: 'approve'\|'deny', reason? }` | Approve/deny the kitchen's selfie; deny needs a reason. See "Approval gate" below. |
| GET | `/admin/restaurants/:id/agreement-selfie` | Streams the raw selfie bytes (`Content-Type` set from the stored image, no wrapper JSON). 404 `{ error }` if this restaurant never accepted in-app (exempt seed/dev row, or hasn't onboarded since the feature shipped). See "In-app agreement + selfie verification" below. |
| PATCH | `/admin/restaurants/:id` | Unchanged, now with real `status` validation (`active`\|`inactive`\|`suspended`). A commission-rate change already wrote `commission_config_history`; routing already skips non-`active` restaurants — both confirmed, not new. |
| POST | `/admin/restaurants/:id/categories` | Unchanged — add a served category. |
| DELETE | `/admin/restaurants/:id/categories/:categoryId` | Remove a served category. 404 if it wasn't serving it. |
| GET | `/admin/restaurants/:id/menu` | **A kitchen's menu** (every admin role). `{ items: [{ item_id, name, category_id, category_name, is_veg, image_url, quantity_value, quantity_unit, portion_label, price, offer_price, effective_price, awaiting_price, is_active, is_available, default_vendor_cost, vendor_cost_override, vendor_cost }] }`. Same dish set as `GET /restaurants/me/menu` (live dishes of the kitchen's categories incl. switched-off ones, plus its own awaiting-price dishes), ordered by category name then dish id. `is_available` is false when the kitchen has no `restaurant_items` row (routing's rule). `vendor_cost` = what Fengle pays THIS kitchen = `vendor_cost_override` when set, else `default_vendor_cost` (`items.vendor_cost`); null when neither exists. 404 unknown kitchen. |
| PATCH | `/admin/restaurants/:id/menu/:itemId` | **Switch a dish on/off for this kitchen and/or set its own price** (super_admin + ops; support 403 `forbidden_role`). Body `{ is_available?: boolean, vendor_cost?: number \| null }` (at least one). Upserts the kitchen's `restaurant_items` row; `vendor_cost` null (or "") clears the override; a price on a dish the kitchen has no row for creates the row switched OFF. 400 for a dish outside the kitchen's categories (`code: item_not_in_kitchen_categories`), a negative / non-numeric / above 100000 cost, a non-boolean `is_available`, or neither field. 404 unknown kitchen or dish. Returns `{ item }` in the GET shape. `restaurant_items.updated_by_admin_id` records who. |

### Categories & items

| Method | Path | Notes |
|---|---|---|
| GET | `/admin/categories` | Every category incl. inactive, paginated, each with `item_count`, `restaurant_count`, `created_by_restaurant_id`/`_name` (null = admin/seed). |
| PATCH | `/admin/categories/:id` | body: any of `{ name, is_active, description, image_url, prep_time_min_minutes, prep_time_max_minutes, min_order_override }`. A rename goes through the same exact-duplicate check kitchens are held to (409 `category_exists` if it'd collide with another category's normalized name) — no fuzzy/"similar" warning for admin renames, only the hard exact-match block. |
| POST | `/admin/categories/:id/merge` | body `{ into_category_id }`. The "Momo vs Momos" cleanup CLAUDE.md assigns here: moves every item and every restaurant's serving-relationship to the target (de-duplicating `restaurant_categories` rather than violating its unique constraint), then deactivates the source. **Does not rewrite `order_items.category_id`** — past orders keep the category they were placed under, same principle as the item-name snapshot. A category merged away stays blocked from re-creation (409 `category_unavailable`) — the existing dedupe check already covers this, no special-casing needed. |
| GET | `/admin/items?category_id=&q=` | Paginated (previously ignored `limit` — fixed), includes inactive items. |
| PATCH | `/items/:id` | (Existing endpoint, shared with restaurants.) Now also accepts `is_active` **for admin only** — a restaurant sending it gets 403, not silently ignored. Also now allows finding/editing an already-inactive item (needed to un-hide it), which restaurants still can't do. |

### Customers

| Method | Path | Notes |
|---|---|---|
| GET | `/admin/customers?q=&status=&promo_opt_in=&min_orders=&max_orders=&inactive_days=&ordered_category_id=` | Rows: `order_count`, `total_spent` (delivered orders only), `last_order_at`, `promo_opt_in` (boolean; derived from `notification_prefs.promotions`, default true). Accepts the **same campaign filters as the export** (see below) so a preview count matches what exporting would give — `promo_opt_in` here has no default (only filters when passed), unlike the export. |
| GET | `/admin/customers/:id` | `{ customer: {...+stats}, orders, wallet_ledger }`. `orders` uses the same shared row shape as `GET /admin/orders` (never a raw `select *`, so no `delivery_otp` leak). |
| PATCH | `/admin/customers/:id` | body `{ status: 'active'\|'blocked' }`. Blocked = no login (`auth.controller.js`) and no ordering (`POST /orders` re-checks status even against an already-issued token). |
| POST | `/admin/customers/:id/wallet-credit` | body `{ amount, notes? }`. Goodwill credit, ledger reason `manual_adjustment`. |
| GET | `/admin/customers/export.csv` | Same filters, **plus `max_orders`** (new — `max_orders=0` means "never ordered"). `promo_opt_in` **defaults to `"1"`** here (opted-in only) unless explicitly set to `"0"`. **A blocked customer is excluded unconditionally** — even an explicit `status=blocked` on this endpoint is ignored, since this file is meant to be uploaded to a marketing tool. Columns: name, phone, email, order_count, total_spent, last_order_at, created_at. Cells are escaped against CSV/formula injection (a leading `= + - @` gets a neutralizing prefix) since names/emails are user-entered. |

### Coupons

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/admin/coupons` | `{ code, title, description?, discount_type, discount_value, max_discount_amount?, min_order_value?, target_type?, target_meta?, usage_limit_per_user?, total_usage_limit?, valid_from?, valid_until?, is_active? }` | `code` is upper-cased on save, must be unique (409 otherwise). `discount_type` ∈ `flat`\|`percent`; `target_type` ∈ `all`(default)\|`new_users`\|`inactive_users`\|`selected_users` — `selected_users` requires `target_meta: { phones: [...] }` (400 without it); `inactive_users` reads `target_meta.days` (default 30). Defaults: `min_order_value` 0, `usage_limit_per_user` 1, `total_usage_limit` unlimited, `is_active` true. **If created active and already in its valid window, fans a push out** to every eligible-by-`target_type` customer who hasn't turned "Offers & news" (`notification_prefs.promotions`) off — title/body from the coupon, `data: { type: "coupon" }` (the apps deep-link a tap straight to the Coupons screen). A later `PATCH` never re-triggers this, even flipping `is_active` false→true. |
| GET | `/admin/coupons?page=&limit=` | — | Every coupon (incl. inactive/expired), paginated, each with `redemption_count` (from `coupon_redemptions`, all customers combined). |
| PATCH | `/admin/coupons/:id` | Any of the creatable fields above | Edit or just toggle `is_active`. Renaming `code` is safe — past orders keep their own `coupon_code` snapshot (see "Coupons" below), so this never rewrites order history. 409 if the new code collides with a different coupon. |

### Admin roles, admin accounts and permissions (added 2026-10-05)

`admins.role` is `super_admin | ops | support` and is **enforced server-side**. Every request with an admin token re-reads the admin row (`requireAuth`), so the role/`is_active` come from the database, not the 30-day JWT: **disabling an admin, or changing their role, takes effect on their very next request.** A disabled admin gets **401** `{ error, code: "account_disabled" }` on any call and **403** `{ code: "account_disabled" }` at `/auth/admin/login`. `/auth/admin/login` also stamps `last_login_at`; `/auth/admin/login` and `/auth/session` return `user.role`.

A role that isn't allowed gets **403** `{ error: "Your role doesn't allow this action", code: "forbidden_role" }` (`requireRole` in `middleware/auth.middleware.js`; restaurant/rider tokens pass it untouched, so it can sit on shared routes).

| | super_admin | ops | support |
|---|---|---|---|
| Every admin `GET` (dashboard, orders, riders, restaurants, customers, coupons, settlements, selfies…) | yes | yes | yes |
| `GET /admin/customers/export.csv`, anything under `/admin/admins` | yes | no | no |
| `POST /admin/orders/:id/cancel` | yes | yes | yes |
| `POST /admin/orders/:id/reassign-rider` | yes | yes | no |
| `POST /admin/orders/:id/mark-delivered` | yes | yes | no |
| Restaurants: onboard, `PATCH`, add/remove category, `POST …/verification` | yes | yes | no |
| Riders: `PATCH` status, `POST …/verification` | yes | yes | no |
| Catalog: `PATCH /admin/categories/:id`, `…/merge`, admin `POST /categories`, `POST`/`PATCH /items`, `POST /uploads/image` | yes | yes | no |
| Customers: `PATCH /admin/customers/:id` (block/unblock) | yes | yes | no |
| `POST /admin/riders/:riderId/settle`, `POST /admin/customers/:id/wallet-credit`, `POST`/`PATCH /admin/coupons` | yes | no | no |

| Method | Path | Who | Body | Notes |
|---|---|---|---|---|
| GET | `/admin/admins` | super_admin | — | → `{ admins: [{ id, name, email, role, is_active, last_login_at, created_at }] }`. Never `password_hash`. |
| POST | `/admin/admins` | super_admin | `{ name, email, password, role }` | → **201** `{ admin }`. 400 on a bad field; password must be 10–72 chars; **409** on a duplicate email (case-insensitive). |
| PATCH | `/admin/admins/:id` | super_admin | any of `{ name, role, is_active, password }` | `password` = reset. → `{ admin }`. 400: can't change your own role or disable yourself; **409**: the last active super_admin can't be demoted or disabled. No delete — disable instead. A password reset does not end the target's existing sessions (JWTs are stateless) — disable + re-enable if that's needed. |
| POST | `/admin/me/password` | any admin | `{ current_password, new_password }` | → `{ message }`. A wrong current password is **400**, not 401 (the panel signs out on any 401). |

`node scripts/create-admin.js "Name" "email" "password" [super_admin|ops|support]` still bootstraps the first account; day-to-day accounts are created with `POST /admin/admins`. Pre-existing admins were migrated as active with their old role.

### Login/ordering enforcement (not an endpoint — a cross-cutting rule)

A **blocked customer** or a **suspended rider/restaurant** cannot get a new session (`POST /auth/otp/verify` returns 403 even with the correct OTP) and, for a customer specifically, cannot place an order even on an already-issued token (`POST /orders` re-checks `users.status`). A suspended rider was already excluded from new auto-assignment (routing only considers `status: 'active'` riders); this closes the login-side gap that let a suspended/blocked account keep using a token issued before the change.

## In-app agreement + selfie verification (added 2026-09-29)

On top of the physical signed agreement, restaurants and riders must accept an in-app agreement with a live selfie proving it was the actual owner/rider who accepted it. **Applies to accounts onboarded from the migration onward only** — every pre-existing `restaurants`/`riders` row was backfilled (`agreement_accepted_at = created_at`, `agreement_version = CURRENT_AGREEMENT_VERSION`) in the same migration that added the columns, so seeded/dev accounts are permanently exempt without a separate flag. No paid face-match/liveness API (out of scope before Oct 2) — camera-only capture (client-enforced, not server-checked) plus this server-recorded timestamp is the evidentiary trail; an admin reviews the selfie by eye via the streaming endpoints above.

- **Signal each app needs**: `GET /restaurants/me` / `GET /riders/me` → `agreementRequired: boolean`, true when `agreement_accepted_at IS NULL` or `agreement_version < CURRENT_AGREEMENT_VERSION`. Bumping the `CURRENT_AGREEMENT_VERSION` env var re-gates every account whose stored version is behind, with no data migration needed.
- **Accepting**: `POST /restaurants/me/accept-agreement` / `POST /riders/me/accept-agreement` — multipart field `selfie` (jpeg/png/webp by magic bytes, 2MB cap) + field `agreement_version` (the version the app is currently showing). **409** if that doesn't match `CURRENT_AGREEMENT_VERSION` (blocks a stale app build from accepting an outdated version). 400 if the file or version field is missing/malformed. On success: 200 `{ agreementAcceptedAt }` (ISO string) — the timestamp is always the **server's own clock**, never anything the client sends.
- **Storage**: the selfie is saved to `agreement_selfie_path` — an **internal path, never a public URL**. Disk mode: a dedicated `agreement-selfies/` directory that (unlike `uploads/`) is never mounted by `express.static`. S3 mode: key-prefixed `agreement-selfies/` in the same bucket as catalog photos — **note this bucket's policy grants public `s3:GetObject` on every key**, so this is "never linked anywhere" rather than cryptographically private; revisit with a second, non-public bucket if that needs to be airtight.
- **Approval gate (added 2026-10-05)**: a new selfie is not enough — an admin must approve it. `restaurants`/`riders.verification_status` is `pending` | `approved` | `denied` (+ `verification_denied_reason`, `verification_reviewed_at`, `verification_reviewed_by_admin_id`). **Every row that existed before the migration is `approved`** (column default), so seed/dev/demo/Play-review logins are untouched; only the admin "onboard kitchen" flow and rider self-signup create `pending` rows.
  - **What's blocked**: for a restaurant/rider token whose status isn't `approved`, `requireAuth` answers **403** `{ error, code: "verification_required", verificationStatus, verificationDeniedReason }` on *every* route — secure by default, so a new partner route can't forget the gate. Only these opt out (`{ allowUnverified: true }`): `GET /auth/session`, `POST /auth/logout`, `POST /notifications/register-device`, `GET /restaurants/me`, `POST /restaurants/me/accept-agreement`, `GET`/`PATCH /riders/me`, `POST /riders/me/accept-agreement`. Login itself still works (they need it to submit the selfie).
  - **Also excluded from matching**: a non-approved restaurant is never returned by `findCandidates` (order routing) or counted for catalog visibility, and a non-approved rider is never auto-assigned.
  - **Apps**: `GET /restaurants/me` and `GET /riders/me` return `verificationStatus` + `verificationDeniedReason`. `agreementRequired` is **also true while `denied`** (the partner must retake the selfie). A submitted selfie shows an "Under review" screen while `pending`.
  - **Accepting resets the state**: `accept-agreement` sets `pending` (clears the reason) and returns `{ agreementAcceptedAt, verificationStatus }`. Exception: an already-`approved` partner re-accepting after an agreement version bump stays `approved`.
  - **Reviewing**: `POST /admin/restaurants/:id/verification` / `POST /admin/riders/:id/verification`, body `{ decision: "approve" | "deny", reason? }`. `approve` needs a selfie on file (409 otherwise); `deny` needs a non-empty `reason` ≤255 chars (400) which the partner sees. Either decision is allowed from any state (an approval can be revoked). Response `{ verificationStatus, verificationDeniedReason, verificationReviewedAt }`; the partner also gets a push. Admin list/detail reads include `verificationStatus`, `verificationDeniedReason`, `verificationReviewedAt`, `hasAgreementSelfie`.
- **Reviewing**: `GET /admin/restaurants/:id/agreement-selfie` / `GET /admin/riders/:id/agreement-selfie` (admin-only) stream the image bytes directly (never a redirect to a public URL) — see the Restaurants/Riders tables above. `agreementAcceptedAt`/`agreementVersion` are included on the corresponding list/detail endpoints for a review queue.
- **Not enforced server-side on other endpoints** — this is deliberately an app-level gate (per the client's spec: fully blocks the Restaurant/Rider app's main screens client-side) plus an admin audit trail, not a backend block on order-accept/rider-assignment/etc. A restaurant or rider that hasn't accepted yet can still be routed orders/deliveries by the backend today; flag it if the client wants that tightened later.
- Both apps' in-app agreement **text is a placeholder** — same status as the invoice issuer fields, needs real legal copy from the client before launch.

## Customer app T&C popup (added 2026-09-30)

**Unrelated to the restaurant/rider feature above** — a lightweight, one-time terms-acceptance checkbox for customers only, no selfie, no admin review. Same backfill/exemption pattern: every pre-existing `users` row was backfilled (`agreement_accepted_at = created_at`, `agreement_version = CUSTOMER_TERMS_VERSION`) in the migration that added the columns, so existing customers are permanently exempt.

- `GET /profile/me` → `agreementRequired: boolean`, true when `agreement_accepted_at IS NULL` or `agreement_version < CUSTOMER_TERMS_VERSION`.
- `POST /profile/accept-agreement` — JSON body `{ agreement_version }` (no file). **409** if it doesn't match `CUSTOMER_TERMS_VERSION`, 400 if missing/malformed. 200 `{ agreementAcceptedAt }` (server clock only).
- **`CUSTOMER_TERMS_VERSION` is a separate env var from `CURRENT_AGREEMENT_VERSION`** (the restaurant/rider lever) — customer terms and the restaurant/rider partner agreement are different documents; bumping one must not re-gate the other's audience.
- Not enforced server-side on order placement — same app-level-gate posture as the restaurant/rider feature.
- Terms text is a placeholder, same status as the other placeholder copy noted above.

## Coupons (added 2026-09-30)

Coupons are never "for everyone" by default — every coupon has a `target_type`, set by the admin at creation. `src/services/coupon.service.js` is the single place the eligibility/limit/discount logic lives, shared by `GET /coupons/mine`, `POST /cart/quote`, and `POST /orders` (and, in bulk form, the admin creation-push fan-out) — a code can never be judged valid in one of those and invalid in another.

- **Targeting** (`target_type`): `all` (everyone); `new_users` (zero orders ever, of any status — even a cancelled one counts as "not new" anymore, a documented assumption); `inactive_users` (no order — any status — in `target_meta.days` days, default 30; this also covers a customer with zero orders ever, since "no order in N days" is vacuously true for them too); `selected_users` (`target_meta.phones`, an explicit list the admin pastes in).
- **Discount math**: `flat` is a straight rupee amount; `percent` applies to `item_total` (the food subtotal, not delivery/tax), capped by `max_discount_amount` if set. Either way the discount is capped at `item_total` — a coupon can never zero out delivery fee or tax. **GST is computed on the full, pre-discount `item_total`** — the discount is a platform-funded promo applied after tax, not a menu-price cut, so it also never reduces a restaurant's `commission_amount`. None of this is client-confirmed; it's a documented default.
- **Validation order** (`validateCoupon`): code exists → `is_active` → within `valid_from`/`valid_until` → cart meets the coupon's own `min_order_value` → `total_usage_limit` not exhausted (global) → this customer not at their own `usage_limit_per_user` (default 1) → eligible per `target_type`. Usage limits are checked **before** eligibility on purpose — redeeming a `new_users` coupon gives the customer their first order, which would otherwise flip their own eligibility to false and report the less specific "not eligible" instead of "already used" on a second attempt with the same code.
- **Applying it**: `POST /cart/quote` and `POST /orders` both take an optional `coupon_code`. An invalid/expired/ineligible/limit-exceeded code **never blocks the cart or the order** — it just isn't discounted, with the reason surfaced as `couponError` (quote) or `order.couponError` (placement, order still 201s). A coupon is **not** applied when a clubbed cart falls back to two separate orders (`attemptClubbedFallbackSplit`) — no single obvious order to attach one discount to; the placement response's `message` says so when a code was sent.
- **Persistence**: a successful redemption sets `orders.coupon_id`/`coupon_code`/`coupon_discount_amount` and writes a `coupon_redemptions` row (usage-limit enforcement + audit trail). `coupon_code` is a **snapshot** — same "never rewrite history" principle as the item-name snapshot, so a later coupon rename/edit never changes what an old order shows. `grand_total` already nets the discount at every point it's computed, including the two places that existed **before** this feature and recompute it later: `acceptOrder`'s dropped-unavailable-item recompute, and `rejectOrder`'s cascade-reassignment recompute — both now subtract `coupon_discount_amount` too.
- **Cancelling voids the redemption**: customer cancel, admin cancel, and the reject-cascade "nobody else can take it" cancel path all delete the order's `coupon_redemptions` row, freeing the coupon up again — a cancelled order never actually delivered its discount, so it shouldn't burn one of the customer's uses.
- **Invoice**: a redeemed order's `GET /orders/:id/invoice` (and PDF) gets an extra `"Coupon discount (CODE)"` line with a negative amount; `invoiceTotal` already nets it since `grand_total` was computed that way at placement.
- **Terms & conditions text** (added 2026-11-08): `coupons.terms` (nullable TEXT, **one term per line**) — admin-written, shown in the Customer app's Offers tab under "Terms & conditions". `POST /admin/coupons` and `PATCH /admin/coupons/:id` accept `terms` (string; lines are trimmed, blank lines dropped; `null`/`""`/whitespace = none; at most 12 lines of at most 200 characters, else 400). It is returned as `terms` (string or null) by `GET /coupons/mine` and by the admin coupon list / create / update responses. The app adds its own derived lines (minimum order, discount cap, validity) after these.
- **Not enforced server-side beyond redemption bookkeeping** — same app-level posture as the two agreement features above: this doesn't add any new order-placement blocking rule beyond what's described here.

## Partner documents (added 2026-10-28)

Restaurants and riders upload KYC/licence documents through the partner web portal
(**partner.fengle.in**, `PARTNER_PORTAL_URL`); an admin approves or rejects each one.

| Partner | Document (`doc_type`) | Required | Number | Expiry |
|---|---|---|---|---|
| restaurant | `aadhaar` (owner's, **masked**) | yes | — | — |
| restaurant | `fssai` | yes | 14 digits | yes |
| restaurant | `trade_license` | yes | yes | yes |
| rider | `aadhaar` (masked) | yes | — | — |
| rider | `driving_license` | **no** | yes | yes |

**Partner portal** (restaurant or rider token; `allowUnverified`, so a partner whose selfie is still pending can upload):

| Method | Path | Notes |
|---|---|---|
| GET | `/partner/documents` | `{ partner, ownerType, enforced, requirements[], documents: { [doc_type]: current or null }, summary }`. `current.approvedVersion` is the older approved upload when a newer one is waiting for review. |
| POST | `/partner/documents` | multipart: `file` (JPEG/PNG/WebP/PDF by magic bytes, 5 MB cap), `doc_type`, `doc_number?`, `expiry_date?` (YYYY-MM-DD, not in the past). 201 `{ document }` (status `pending`). 400 on a bad type/number/date/file, 413 too large. |
| GET | `/partner/documents/:id/file` | Streams the partner's **own** upload (404 for anyone else's). |

Portal login is the normal OTP flow (`purpose: restaurant_login | rider_login`) plus **`existing_only: true`** on `POST /auth/otp/verify`: an unknown rider phone gets 404 instead of a new account (rider self-signup stays in the app).

**Admin** (all roles may view; review is `ops` + `super_admin`):

| Method | Path | Notes |
|---|---|---|
| GET | `/admin/documents?status=&owner_type=&page=&limit=` | Review queue with `ownerName`/`ownerPhone`. `status=pending` is oldest first. |
| GET | `/admin/documents/:ownerType/:ownerId` | `{ owner, requirements, documents, summary, history[] }` (`ownerType` = `restaurant`\|`rider`). |
| GET | `/admin/documents/:id/file` | Streams the file (`Cache-Control: private, no-store`). |
| POST | `/admin/documents/:id/review` | `{ decision: 'approve'\|'reject', reason? }` — reason required to reject; pushes the partner. |

`GET /admin/restaurants` and `GET /admin/riders` rows, and `GET /restaurants/me` / `GET /riders/me`, carry `documents: { status, complete, validUntil, missing[], pendingCount }` (`status` ∈ `complete`, `expiring` (≤30 days), `pending`, `rejected`, `expired`, `missing`); the `/me` endpoints also return `documentsPortalUrl`.

- **Storage is private**: `AWS_S3_PRIVATE_BUCKET` (Block Public Access on, read by the EC2 role; production: `fengle-private-documents`, versioned) when set, otherwise the server's `partner-documents/` directory, which is never statically served. **Never** `AWS_S3_BUCKET` — its policy makes every key public. No response ever contains the storage path. Agreement selfies use the same private bucket (key prefix `agreement-selfies/`); `scripts/move-selfies-to-private-bucket.js` moved the ones saved to the public bucket before it existed, and reads fall back to the public bucket for any not yet moved.
- **Current vs effective**: a partner's latest upload of a type is what's shown; their latest *approved* upload is what counts. A renewed licence awaiting review doesn't interrupt a partner whose previous one is approved and in date.
- **Blocking** (`PARTNER_DOCUMENTS_ENFORCED=true`, off by default): routing, the customer catalog, rider auto-assignment and admin rider reassignment (400 `documents_required`) skip partners whose `documents_valid_until` is NULL or before today (IST). That column is recomputed on every upload/review: the earliest expiry among effective required documents, `9999-12-31` when none expire, NULL when one is missing. An expired licence therefore blocks on its own, with no scheduled job. It's a routing/assignment gate, not an API gate — the apps keep working (no new error code they don't know).

## Dish portion size (added 2026-10-28)

Every dish can show its quantity ("Butter Chicken — 3 pc", "Biryani — 500 gm"). Client requirement; optional per item.

- **Fields**: `items.quantity_value` (DECIMAL(8,2) > 0, up to 99999.99) + `items.quantity_unit` (one of `pc`, `gm`, `kg`, `ml`, `ltr`; accepted case-insensitively, stored lowercase). **Both set or both null** — sending only one is 400. `null`/`""` for both clears it.
- **Writes**: `POST /items` and `PATCH /items/:id` (restaurant or admin) accept `quantity_value` + `quantity_unit`. A `PATCH` that doesn't mention them leaves the portion untouched.
- **Reads**: every endpoint that returns items carries `quantity_value` (a number), `quantity_unit` and a server-built **`portion_label`** — `"3 pc"`, `"500 gm"`, `"1.5 ltr"` (trailing zeros trimmed: 500.00 → `500`), `null` when unset. That covers `GET /categories/:id/items`, `GET /categories/:id` (popular + more), `GET /items/search`, `GET /items/popular`, `GET /favorites`, `GET /restaurants/me/menu`, `GET /admin/items`, and the `item` returned by `POST`/`PATCH /items`.
- **Orders snapshot it**: `order_items.portion_value` / `portion_unit` are copied from the item when the order is placed (same idea as the `item_name` snapshot), so editing a dish later never rewrites an old order. Each line of `GET /orders/:id` (all parties — customer, restaurant, rider, admin), `GET /orders` and `GET /admin/orders/:id` carries `portion_label` (and `portion_value`/`portion_unit` on the detail endpoints). Orders placed before this feature, and lines with no snapshot, read `null` — nothing is guessed from today's item.
- `src/utils/portion.js` is the single place for the unit list, label format and validation.

## Prices and offers — admin only (added 2026-10-28)

Client decision: **only Fengle admins set prices.** A restaurant has no way to set or change one.

- **Restaurants**: `PATCH /items/:id` with `price`, `offer_price` or `offer_ends_at` from a restaurant token → **403** `{ code: "price_admin_only" }` (every other field stays editable). `POST /items` from a restaurant with any of those → 403 too — a kitchen proposes a dish with **no price** (`category_id`, `name`, optional `description`/`is_veg`/`image_url`/`quantity_*`).
- **Awaiting a price**: such a dish is stored with `awaiting_price = true`, `price = 0.00` (the column is NOT NULL) and `is_active = false`, so customers never see it. Every read presents it as `price: null`. The kitchen sees its own pending dishes on `GET /restaurants/me/menu` (`awaiting_price: true`, `price: null`, `effective_price: null`); it still can't edit them until they are live. Admins list them with `GET /admin/items?awaiting_price=1` (rows carry `created_by_restaurant_id` + `created_by_restaurant_name`). `GET /admin/items` also takes `is_active=0|1`.
- **Going live**: an admin `PATCH /items/:id { price }` on an awaiting dish clears `awaiting_price` and activates it (unless the same request says `is_active: false`). `{ is_active: true }` on an awaiting dish without a price → 400. Admin `POST /items` still requires a price.
- **Offers** (admin only): `offer_price` (> 0 and **below the price it applies to**) + optional `offer_ends_at` (a future ISO date-time; omit/`null` = no end). Set on `PATCH /items/:id` or on `POST /items` by an admin. `offer_price: null` (or `""`) clears the offer and its end date. A `PATCH` that only changes `offer_price` keeps a still-running end date (and drops a stale one); `offer_ends_at` alone needs an existing offer. Changing `price` to a value at or below the stored offer → 400 unless the same request lowers/clears the offer. An offer is **in force** while `offer_price` is set, below `price`, and `offer_ends_at` is null or in the future — it stops on its own at the end time.
- **What readers get** (customer catalog, search, popular, favorites, kitchen menu, and the `item` from POST/PATCH for non-admins): `price` (the normal price), `offer_price` and `offer_ends_at` (**null unless the offer is in force**, so apps need no clock logic), and **`effective_price`** — what is charged now. Show a strike-through when `offer_price != null`.
- **What admins get** (`GET /admin/items`, `POST`/`PATCH /items` by an admin): the stored `offer_price`/`offer_ends_at` plus `offer_active` (in force right now), `effective_price` and `awaiting_price`.
- **What is charged**: `POST /cart/quote` and `POST /orders` use `effective_price` per unit, so `item_total`, GST and the restaurant commission all follow what the customer actually pays; coupons then apply on top of that as before. The order line snapshots `unit_price` (charged) and `list_price` (the normal price at that moment) on `order_items`, so a discounted line can show its strike-through later; old lines have `list_price: null`. Orders already placed never change when a price or offer is edited. `src/utils/pricing.js` is the single place the effective price is decided.

## Rider pay — admin-configurable (added 2026-10-28)

> **Superseded 2026-10-29 by [Shipping rules](#shipping-rules-added-2026-10-29).** Rider pay is now a `rider_pay` rule set; `PUT /admin/settings/rider-pay` answers **410** `moved_to_shipping_rules`, and `GET` is a read-only view of the old single-config shape that only shows while the rules really are that simple (`simple: true`). Everything below about *freezing the payout at delivery*, who sees it, settlement and `estimated_rider_payout` still holds; only where the numbers come from changed.

Replaces the `RIDER_RATE_PER_KM` / `RIDER_MIN_EARNING_PER_DELIVERY` env placeholders (they now only seed the first config row, so nothing changed on deploy).

- **Formula** (what every payout is): `payout = max(min_payout, base_payout + distance_pay) + incentive_per_delivery`, where `distance_pay = per_km_rate × min(distance_km, tier_km) + per_km_rate_after_tier × max(0, distance_km − tier_km)` — a **two-rate** distance pay (e.g. ₹10/km for the first 5 km, another rate beyond). With no tier (`tier_km` and `per_km_rate_after_tier` both null, every config saved before 2026-10-29) it is simply `per_km_rate × distance_km`. All rounded to 2 decimals. `distance_km` is the straight-line distance from the kitchen to the drop-off (haversine — the same measure settlement always used).
- **Settings** (`rider_pay_config`, append-only): `GET /admin/settings/rider-pay` (every admin role) → `{ settings, formula, history }`; `settings` is the live row, `history` is every change newest-first (`id`, the four values, `created_at`, `created_by_admin_id`, `created_by_admin_name`; the seed row has no admin). `PUT /admin/settings/rider-pay` (**super_admin**) with all four of `base_payout`, `per_km_rate`, `min_payout`, `incentive_per_delivery` (numbers 0–100000; all four zero is refused unless a tier is set) and optionally the **two-rate tier** `tier_km` (> 0, up to 1000) + `per_km_rate_after_tier` (0–100000): **both or neither** (one without the other is 400; a PUT that leaves them out, or sends both `null`/`""`, saves a single-rate config — each PUT is a complete config). `settings` and every `history` row carry `tier_km` and `per_km_rate_after_tier` (null = single rate) appends a row and makes it live → `{ settings, formula, id }`. It applies to orders **delivered from then on**.
- **Frozen at delivery**: when `POST /orders/:id/delivered` succeeds the payout is computed once and stored on the order: `orders.rider_payout`, `orders.rider_payout_breakdown` (JSON: `formula`, `distance_km`, `base_payout`, `per_km_rate`, `distance_pay` (the total distance pay, first tier plus anything beyond), `tier_km`, `per_km_rate_after_tier`, `extra_distance_km`, `extra_distance_pay` (the part beyond the tier; 0 / null without a tier), `subtotal`, `min_payout`, `min_applied`, `incentive_per_delivery`, `payout`, `config_id`) and `orders.rider_pay_config_id`. A later rate change never rewrites it.
- **Settlement** (`POST /admin/riders/:riderId/settle`) pays each unsettled delivered order its stored `rider_payout`; orders delivered before this feature (NULL payout) fall back to the **current** formula. The ledger note says how many of each.
- **Estimate before delivery**: `GET /orders/:id` and `GET /orders` give the **rider** (their own orders) and **admin** `estimated_rider_payout` (number): what the order would pay under the **live** config and the same kitchen→drop-off distance, for orders still to be delivered (`accepted`, `picked_up`, `on_the_way`); `null` for any other status or when the distance can't be computed. The final payout is still frozen at delivery from whatever config is live then, so show it as an estimate. Customers and kitchens never get the key.
- **Who sees it**: `rider_payout` (number), `rider_payout_breakdown` (object) and `rider_pay_config_id` are on `GET /orders/:id` and `GET /orders` for the **rider** (their own orders) and **admin**; customers and restaurants never get them. Admin: `GET /admin/orders` rows and `GET /admin/riders/:id` order rows carry `rider_payout`; `GET /admin/orders/:id` adds the breakdown object and config id. `GET /admin/riders/:id` also returns `payouts: { deliveries, total_earned, unsettled }` — sums of the **stored** payouts only (older deliveries without one are paid at settlement but not counted here).
- `GET /riders/me/rate` now reads the live config: the original `rate_per_km` (= `per_km_rate`) and `min_earning_per_delivery` (= `min_payout`) plus `base_payout`, `incentive_per_delivery`, `tier_km`, `per_km_rate_after_tier` (null = a single rate) and `formula`. Rider app builds that estimate earnings locally should switch to the order's `rider_payout`.

## COD cash: handovers and reconciliation (added 2026-10-28)

A COD order can only be marked delivered when the rider confirms the exact `grand_total` (`POST /orders/:id/delivered`), which writes a rider ledger **debit** (`cod_collected`) — the rider's *outstanding COD* is their negative wallet balance. When the rider hands the cash to Fengle, an admin records it here.

- **Record a handover** — `POST /admin/riders/:id/cash-handovers` (**ops + super_admin**) `{ amount, received_at?, reference?, notes? }` → **201** `{ handover: { id, rider_id, amount, received_at, reference, notes, received_by_admin_id, balance_after, outstanding_after, created_at } }`. It writes a `wallet_ledger` **credit** with reason `cash_handover` (so it shows in the rider's wallet ledger — apps should render that new reason) and reduces the outstanding COD. Rules: `amount` > 0 (up to 1,000,000); `received_at` defaults to now and can't be in the future; `reference` (≤100 chars) is **unique per rider** — repeating it is **409**, so a double-submit can't credit twice; **409** if `amount` is more than the rider currently owes (`{ error, outstanding }` — a typo guard). 404 unknown rider.
- **History** — `GET /admin/cash-handovers?rider_id=&from=&to=&page=&limit=` (every role) → `{ handovers: [{ …, rider_name, received_by_admin_name, balance_after }], page, limit, total, total_amount }`, newest first, filtered on `received_at`.
- **Reconciliation** — `GET /admin/cod/reconciliation?from=&to=&rider_id=&flagged=&page=&limit=` (every role) → `{ range, totals, riders, orders, page, limit, total_orders }`. `from`/`to` are optional; a date-only value (`2026-10-28`) means that whole **IST** day (`to` runs to 23:59:59.999; `REPORT_TZ_OFFSET_MINUTES`, default 330), a full ISO date-time is used as given. No range = all time.
  - **Which orders**: COD orders with status `delivered` or `cancelled` (so cancelled/refunded ones are included) whose **closing date** `COALESCE(delivered_at, cancelled_at, created_at)` is in the range. Orders still in progress are excluded.
  - **Order row**: `grand_total`; `expected` = `grand_total` for a delivered order, `0` for a cancelled one (no cash should change hands); `collected` = sum of the rider's `cod_collected` ledger debits for that order (what the rider confirmed); `difference` = `collected − expected`; `refunded` = what was credited back to the customer's wallet for it; `flag` = `"short"` / `"excess"` (delivered and `difference` ≠ 0) or `"unexpected_collection"` (cancelled but cash was recorded) or `null`. `flagged=1` returns only flagged rows.
  - **Rider row** (every rider with COD activity or a handover in the range, plus anyone who currently owes cash): `delivered_cod_orders`; `expected` (sum over delivered orders); `collected` (sum over all of that rider's rows, so cash recorded on a cancelled order counts); `difference` = `collected − expected`; `flagged_orders`; `handed_over` = handovers with `received_at` in the range; `net_cash_in_period` = `collected − handed_over`; `outstanding` = what the rider owes **right now** (`max(0, −wallet_balance)`; it nets settlements and handovers and is **not** limited to the range). `totals` sums the rider rows (+ `cod_orders`, `flagged_orders`).
  - **CSV** — `GET /admin/cod/reconciliation.csv` (same filters, every row, no paging): `view=orders` (default; columns `order_id, closed_at, status, payment_status, rider_id, rider_name, grand_total, expected, collected, difference, refunded, flag`) or `view=riders`.

## Finance: expenses and profit & loss (added 2026-10-29) — super_admin only

Every route here is **super_admin only** (ops/support get 403 `forbidden_role`). Dates are **IST days** (`REPORT_TZ_OFFSET_MINUTES`, default 330): `2026-03-31` means that whole IST day, and an order placed at 23:30 IST on 31 March belongs to March whatever the server clock says. With no `from`/`to` the reports default to the current month so far.

**Expenses** — `POST /admin/expenses { date: "YYYY-MM-DD", category: marketing|operating|salaries|other, amount (>0), notes? }` → 201 `{ expense }`; `GET /admin/expenses?from=&to=&category=&page=&limit=` → `{ expenses, page, limit, total, total_amount, by_category }` (newest first); `PATCH /admin/expenses/:id` (any of the fields); `DELETE /admin/expenses/:id`. An expense is `{ id, date, category, amount, notes, created_by_admin_id, created_at, updated_at }`.

**Profit & loss** — `GET /admin/finance/pnl?from=&to=&group=day|month` (default `day`) → `{ range, group, gateway_fee_percent, formulas, periods: [{ period, ...figures }], totals }`. `periods` only contains periods with activity (orders or expenses), oldest first; `totals` is the same figures over the whole range. CSV: `GET /admin/finance/pnl.csv` (same filters; one row per period plus a `TOTAL` row) and `GET /admin/finance/orders.csv` (order-wise transactions: one row per order placed in the range, exactly the rows the P&L sums, so the two always tie out).

**One basis for every order figure: the order's placement date** (`created_at`, IST) — the P&L reports "orders placed in this period, and what became of them", so a late delivery still counts in the day it was placed. Expenses use their own `date`. Money comes from these order columns; only **delivered** orders carry revenue and costs.

| Figure | Formula |
|---|---|
| `orders_placed` / `gross_order_value` | count / sum of `grand_total` of every order placed (any status) |
| `delivered_orders` / `delivered_sales` | count / sum of `grand_total` of delivered orders (includes GST and the delivery fee, after coupons) |
| `delivered_item_total`, `delivered_delivery_fees`, `gst_collected`, `commission` | sums over delivered orders of `item_total`, `delivery_fee`, `cgst_amount + sgst_amount`, `commission_amount` (**`commission` is legacy/informational: it no longer drives revenue or payables**) |
| **`fengle_revenue`** | over delivered orders: `item_total − restaurant_payable + delivery_fee` — `item_total` is what customers paid for the food after dish offers; **GST is a pass-through and is never revenue** |
| **`restaurant_payables`** (`restaurant_payables_interim` is a deprecated alias) | sum of `orders.restaurant_payable` over delivered orders = what Fengle owes kitchens: **vendor cost × quantity** per confirmed line, never reduced by coupons or offers (Fengle bears all discounts). A line whose dish had no vendor cost uses the old estimate (line subtotal − the kitchen's commission %), and its order counts in `payable_estimated_orders` — set the dish costs to make the figure exact |
| **`rider_payouts`** | sum over delivered orders of the payout frozen at delivery (`orders.rider_payout`); a delivered order without one (delivered before rider pay existed) uses the **current** rider-pay formula for that order. Split into `rider_payouts_stored`, `rider_payouts_estimated` and `rider_payouts_estimated_orders` (how many) |
| **`coupon_discounts`** | sum of `coupon_discount_amount` over delivered orders — platform-funded, so a cost to Fengle |
| **`gateway_charges`** | `RAZORPAY_FEE_PERCENT` % (default **2**) of `grand_total` over delivered orders paid by `upi`/`card`/`netbanking`. COD and wallet orders carry no fee. Fees on cancelled-and-refunded online orders are **not** included |
| `expenses` / `expenses_total` | sum of expenses in the period, per category and overall |
| **`net_profit`** | `fengle_revenue − rider_payouts − coupon_discounts − gateway_charges − expenses_total` |
| `cancelled_orders` / `cancelled_value` | count / sum of `grand_total` of orders with status `cancelled` |
| `in_progress_orders` / `in_progress_value` | orders placed in the period that are not yet delivered or cancelled |
| `offer_discounts_info` | **informational, not deducted**: sum over delivered orders' confirmed lines of `(list_price − unit_price) × quantity`. Already inside the lower `item_total`, so deducting it again would double count |
| `refunds_info` | **informational, not deducted**: customer wallet refunds (`order_refund`) for those orders. A delivered order's `grand_total` is already net of dropped items, and a cancelled order is never counted as a sale |

Why `net_profit` leaves out restaurant payables and GST: the customer's money in is `grand_total = item_total + delivery_fee + GST − coupon`; out go the kitchen's payable, the rider payout, the GST to the government and the gateway fee — what remains is `(item_total − payable) + delivery_fee − coupon − rider payout − gateway fee`, i.e. `net_profit` before expenses.

**orders.csv columns**: `order_id, placed_at, delivered_at, cancelled_at, status, payment_method, payment_status, item_total, delivery_fee, gst, coupon_discount, grand_total, fengle_revenue, restaurant_payable, payable_estimated, rider_payout, rider_payout_source (stored|estimated|empty), gateway_charge, offer_discount, refunded, net_contribution` — `net_contribution = fengle_revenue − rider_payout − coupon_discount − gateway_charge` for a delivered order, `0` otherwise; summed over the rows and minus expenses it equals `net_profit`.

## Notification centre (added 2026-10-29) — super_admin only

Compose a push notification to customers, send it now or schedule it, cancel it while it is still scheduled, and read the delivery report. All routes are **super_admin only** (ops/support → 403 `forbidden_role`).

- **Kinds**: `promotion` respects each customer's "Offers & news" switch (`notification_prefs.promotions === false` = opted out, skipped); `service` (outage, policy or safety notices) goes to **every targeted customer regardless**. Blocked customers never receive either.
- **Audience** `{ type, ... }`: `all` (every active customer) · `filtered` with `filters` using the same names as `GET /admin/customers` — `min_orders`, `max_orders` (`0` = never ordered), `inactive_days` (no order in N days, or never), `ordered_category_id` — all whole numbers ≥ 0 · `phones` with a `phones` list (≤ 5000 numbers; 10 digits or `91`-prefixed, de-duplicated).
- `POST /admin/notifications/preview { kind, audience }` → `{ customers, devices, matched, opted_out_excluded }` — how many customers/devices it would reach right now (`matched` = audience size before promotion opt-outs). Sends nothing.
- `POST /admin/notifications { title (≤100), body (≤500), kind, audience, scheduled_at? }` → **201** `{ campaign }`. Leave `scheduled_at` out to **send now** (status starts at `sending`); otherwise it must be at least a minute ahead and at most a year ahead (ISO date-time) and the campaign starts as `scheduled`.
- `GET /admin/notifications?status=&kind=&page=&limit=` → `{ campaigns, page, limit, total }`, newest first (the history). `GET /admin/notifications/:id` → `{ campaign }`.
- `POST /admin/notifications/:id/cancel` — only while `scheduled`; otherwise **409** (`sending`/`sent`/`cancelled`/`failed`), 404 unknown. The cancel is atomic with the scheduler's pick-up, so a campaign can never both send and be cancelled.
- **campaign** = `{ id, title, body, kind, audience: { type, filters, phones }, scheduled_at, status: scheduled|sending|sent|cancelled|failed, targeted_customers, targeted_devices, sent_count, failed_count, error, created_by_admin_id, created_by_admin_name, sent_at, cancelled_at, created_at }`. `targeted_customers`/`targeted_devices` are filled in when the send starts; `sent_count` = device pushes accepted by FCM/Expo, `failed_count` = pushes rejected (including dead tokens, which are also deleted). A send where devices existed but **none** accepted ends `failed` with an `error` (e.g. FCM not configured) rather than a silent "sent to 0".
- **Scheduler**: an in-process timer (`services/campaign.service.js`, started from `server.js`) runs every minute and sends due campaigns, oldest first. The API runs as a single PM2 instance; a second instance would need a different claim (the claim is an atomic `UPDATE … WHERE status='scheduled'`, so even two instances would not double-send). A campaign found still `sending` after 30 minutes on boot (the server was cut off mid-send) is marked `failed` and is **not** re-sent.
- The push carries `data: { type: "campaign", campaign_id, kind }`; the customer app may ignore it.

## Vendor cost, restaurant settlement and profit per product (added 2026-10-29)

Client decision: **kitchens are paid by vendor cost, not commission.** Every dish has two prices — the customer price (`price`, plus any offer) and a **vendor cost**, what Fengle pays the kitchen per unit. One cost per dish, the same for every kitchen (a per-kitchen override can be added later in `services/restaurantPayable.service.js`). **Fengle bears all discounts:** coupons and dish offers never reduce a kitchen's payable.

**Vendor cost on dishes** — `items.vendor_cost` (≥ 0, up to 100000; `null` clears). **Admin-only**: `POST /items` and `PATCH /items/:id` accept it from an admin (an awaiting-price dish can get its price and cost in one PATCH); a restaurant sending it gets **403** `price_admin_only`. It is **never returned to customers, kitchens or riders** (catalog, favorites, the kitchen's menu, order lines and order rows all omit it). A cost above the price is allowed (a deliberate loss-leader) but the response carries `warning`. Admin reads (`GET /admin/items`, and the `item` of an admin's POST/PATCH) add `vendor_cost`, `margin` = `effective_price − vendor_cost` and `margin_percent` (of the effective price); `GET /admin/items?missing_vendor_cost=1` lists dishes still without one. `support` admins never see vendor cost, margin, or an order's payable (super_admin and ops do).

**On orders** — at placement each line snapshots `order_items.vendor_cost`, and `orders.restaurant_payable` = Σ `vendor_cost × quantity` over the confirmed lines. It is recomputed when lines are dropped at accept and when a reject cascades to another kitchen. A line whose dish had **no** vendor cost falls back to the old formula (`subtotal − subtotal × the kitchen's commission %`) and the order is flagged `payable_estimated: true`, so admins can spot dishes still missing a cost. Orders placed before this feature were backfilled with `item_total − commission_amount` and flagged estimated. A cancelled order owes the kitchen nothing (`restaurant_payable` reads 0 on `GET /admin/orders/:id`). `commission_amount` is still computed but drives nothing. Admin order detail returns `restaurant_payable`, `payable_estimated` and each line's `vendor_cost`; no other role does.

**Settlement** (reads **super_admin + ops**, writes **ops + super_admin**; support gets 403). `outstanding = total_payable + total_adjustments − total_paid` (all time; `status` is `settled` at 0, `advance` if negative, else `due`). A payable is earned on the order's **delivery** date. Only **delivered** orders count.
- `GET /admin/restaurant-settlements?from=&to=` → `{ range, totals, restaurants: [{ restaurant_id, restaurant_name, delivered_orders, payable_earned, adjustments, paid (all three for the range), total_payable, total_adjustments, total_paid, outstanding (all time), status, estimated_orders (range), estimated_orders_total, has_estimated_payables, last_payment_at }] }`, biggest outstanding first. CSV: `GET /admin/restaurant-settlements.csv`.
- `GET /admin/restaurants/:id/settlement?from=&to=&page=&limit=` → the statement `{ restaurant, range, opening_balance, payable_earned, adjustments_total, paid_total, closing_balance, outstanding_now, status, estimated_orders, days: [{ date, orders, payable, estimated_orders }], orders (paged): [{ order_id, delivered_at, payable, estimated, customer_paid_items, items: [{ item_id, name, quantity, unit_price, line_subtotal, vendor_cost, line_cost, estimated }] }], page, limit, total_orders, payments, adjustments }`. Opening balance = owed before `from` (0 with no `from`); closing = opening + earned + adjustments − paid. CSV: `GET /admin/restaurants/:id/settlement.csv` — one running ledger (`date, type opening_balance|order|adjustment|payment, reference, detail, amount, estimated, balance`).
- `POST /admin/restaurants/:id/payments { amount, paid_at?, reference, method?: bank_transfer|upi|cash|other (default bank_transfer), notes?, allow_advance? }` → **201** `{ payment, outstanding_after }`. `reference` (UTR / transaction id, ≤100) is **required except for `cash`** and **unique per kitchen** (409 on a repeat, so a double-submit can't pay twice). **409** `{ error, outstanding }` if `amount` is more than is outstanding unless `allow_advance: true`. `paid_at` defaults to now, can't be in the future. List: `GET /admin/restaurant-payments?restaurant_id=&from=&to=&page=&limit=` → `{ payments, page, limit, total, total_amount }`.
- `POST /admin/restaurants/:id/adjustments { amount (+ owed to the kitchen, − deduction; non-zero), reason (≤255), related_order_id? }` (the order must belong to that kitchen) → **201** `{ adjustment, outstanding_after }`. List: `GET /admin/restaurant-adjustments?restaurant_id=&from=&to=&page=&limit=`.

**Profit per product** — `GET /admin/finance/products?from=&to=&category_id=` (**super_admin**; same IST placement-date basis as the P&L, no range = month so far) → `{ range, products, totals }`, one row per dish sold in delivered orders: `units_sold`; `customer_revenue` = Σ `unit_price × quantity` (after offers); `vendor_cost_total` = Σ the line's snapshotted `vendor_cost × quantity` (a line with none uses the commission estimate and counts in `estimated_units`, setting `has_estimated_cost`); `gross_profit = customer_revenue − vendor_cost_total`; `margin_percent = gross_profit / customer_revenue × 100`; plus the dish's **current** `current_price`, `current_effective_price`, `current_vendor_cost`, `current_margin`, `current_margin_percent`. Sorted by gross profit. CSV: `GET /admin/finance/products.csv`.

## Shipping rules (added 2026-10-29)

Client decision: **every delivery fee (what the customer pays) and every rider payout (what a rider earns per delivery) is admin-managed**, WooCommerce-style: *zones* and *rules* with conditions. `src/services/shippingRules.service.js` is the single source of truth. The customer fee is computed by the same engine in the **cart quote, order placement and the reject-cascade reassignment**, so a quote and the order can't disagree; the rider payout is computed by it at delivery (frozen on the order) and for `estimated_rider_payout`.

**Evaluation** (per kind): 1) **zone** = the first active zone (lowest `priority`) whose circle contains the **drop-off** (or whose pincode matches *when a pincode is known* — none is today, so v1 zones are circles only); none = the implicit "everywhere" (`zone_id` null). 2) **base** = the first matching `base` rule by priority in that zone's rules; if the zone has none, in the everywhere rules. `amount = flat + Σ per_km × (km of the trip inside each band)`; `after_kitchen_radius` (customer fee only) counts only the km beyond the kitchen's own `radius_km` (today's "free inside the radius"). 3) every matching **`add`** (flat and/or percent of the *running* amount), 4) every matching **`min`/`max`** clamp, 5) (customer fee only) any matching **`free`**, which zeroes the amount — so a minimum fee never undoes "free over ₹X". Zone rules run before everywhere rules; priority order within. Rounded to 2 dp at each step. If no active rule prices a trip the **old behaviour** answers (customer: free inside the radius then ₹5/km; rider: the legacy `rider_pay_config` formula), so a delivery is never left unpriced.

**Conditions** (all optional, ANDed; unknown keys are 400): `distance_km {min,max}` (the whole kitchen→drop-off trip), `order_value {min,max}` (`item_total` after dish offers, before GST and coupon), `time {days:[0-6], from:"HH:MM", to:"HH:MM"}` in **IST** (`REPORT_TZ_OFFSET_MINUTES`); `from > to` wraps midnight and a day means the day the window **starts**; `days` alone = the whole day. `min` inclusive, `max` exclusive. Rules can also carry `valid_from`/`valid_to`.

**Time basis**: the customer fee is evaluated at the order's **placement time** (quote = now; the reject-cascade reuses `orders.created_at`, so a reassignment can't flip a night surcharge); rider pay at **delivery time** (when the payout freezes); `estimated_rider_payout` at now. (A quote at 21:59:59 and an order at 22:00:01 can differ across a window boundary.)

**Charge by type**: `base {flat?, bands?:[{from_km,to_km|null,per_km}], after_kitchen_radius?}` (needs flat or bands; bands start at 0, are contiguous, don't overlap, only the last has `to_km` null) · `add {flat?, percent?}` (at least one) · `free {}` (customer_fee only) · `min {amount}` · `max {amount}`. Amounts 0–100000, percent 0–1000.

**Always priceable**: per kind there must always be an active, undated, **unconditional, everywhere** (`zone_id` null) base rule. Anything that would remove the last one (deactivate, delete, date it, add a condition, change its type, move it to a zone) is **409** `last_everywhere_base`; the rule list marks it `is_last_everywhere_base`.

**API** (reads and the preview: every admin role; every write: **super_admin**; errors `{ error, code? }`)
- Zones: `GET /admin/shipping/zones` → `{ zones }` by priority; `POST` `{ name, is_active?, match: { pincodes?, circles: [{lat,lng,radius_km}] } }` → 201 `{ zone }`; `PATCH /:id` (any of name/is_active/match); `DELETE /:id` (soft — its rules go with it); `POST /admin/shipping/zones/reorder { ids }` (every active zone, new order). A zone: `{ id, name, is_active, priority, match, created_at, updated_at }`. Circles need lat/lng in range and `radius_km` 0–100; pincodes are 6 digits; at least one of either.
- Rules: `GET /admin/shipping/rules?kind=&zone_id=` (`zone_id=null` for the everywhere rules) → `{ rules }` — **inactive and dated ones included**, deleted ones not; `POST` `{ kind, zone_id?, name, is_active?, type, conditions?, charge, valid_from?, valid_to? }` → 201 `{ rule }`; `PATCH /:id` (any of name/zone_id/is_active/type/conditions/charge/valid_from/valid_to; `kind` can't change); `DELETE /:id` (soft); `POST /admin/shipping/rules/reorder { kind, zone_id (or null), ids }` (every active rule of that kind + zone). A rule: `{ id, kind: customer_fee|rider_pay, zone_id, zone_name, name, is_active, priority, type, conditions, charge, valid_from, valid_to, is_in_effect_now, is_last_everywhere_base, created_by_admin_id, created_at, updated_at }`.
- `GET /admin/shipping/history?entity=rule|zone&kind=&rule_id=&page=&limit=` → `{ history: [{ id, entity, entity_id, kind, action: create|update|delete|reorder, before, after, admin_id, admin_name, created_at }], page, limit, total }` — an append-only audit of every change (zones too).
- `POST /admin/shipping/preview { kind, distance_km, order_value?, at?, zone_id? | dropoff: {lat,lng,pincode?}, restaurant_id? }` → `{ amount, zone, applied: [{ rule_id, name, type, effect: {before, after, delta} }], breakdown: { distance_km, chargeable_km, base_amount, base, steps }, warnings, fallback }` — the exact engine result for a hypothetical delivery. `restaurant_id` supplies the kitchen radius for `after_kitchen_radius` (without it the radius is treated as 0, with a warning).

**Seeded on deploy so nothing changes**: one customer base rule `{ bands: [0→∞ at ₹5/km], after_kitchen_radius: true }` (= the old fee), and the rider rules converted from the live `rider_pay_config` row: a base rule (flat `base_payout` + the per-km band, two bands when a tier was set), a `min` rule from `min_payout`, an `add` rule from `incentive_per_delivery`. One nuance: add rules run **before** min, so a non-zero incentive now counts toward the minimum (the live config has incentive 0, where payouts are identical).

**On orders**: `orders.delivery_fee` as before, plus `orders.delivery_fee_breakdown` (JSON: `source: "rules"|"legacy"`, zone, applied rules with before/after, base detail) — **admin-only** (`GET /admin/orders/:id` returns it parsed; customers, kitchens and riders never get it). A rider payout's frozen `rider_payout_breakdown` keeps every earlier key (filled when the base rule is the simple 1–2 band shape) and adds `source`, `zone` and `applied` (the rules that changed the amount). Later rule edits never touch a stored `delivery_fee` or a frozen payout.

**Retired / compatible**: `PUT /admin/settings/rider-pay` → **410**; `GET /admin/settings/rider-pay` → `{ settings | null, simple, formula, history (legacy rows), managed_at }`; `GET /riders/me/rate` → the simple numbers + `simple: true` while the rider rules are simple, otherwise `{ simple: false, formula }` (use `estimated_rider_payout` on the order).

## Rider payout account (added 2026-10-29)

Riders add their bank account (and optionally a UPI id) in the Rider app so admins can pay the weekly settlement.

- **Store**: `rider_bank_accounts` (one current account per rider) + `rider_bank_account_history` (append-only). The account number is **encrypted at rest** (AES-256-GCM, key `BANK_DATA_KEY`: 32 bytes as 64 hex chars or base64); only its **last 4 digits** are kept in the clear. There is **no plaintext fallback**: with no key set a save is refused. The history stores last-4s and non-secret fields only, never the full number. The full number is never logged and never reaches a rider, customer or kitchen response.
- **Rider** (rider token, **behind the verification gate** — an unapproved rider gets 403 `verification_required`): `PUT /riders/me/bank-account { account_holder_name, account_number, ifsc, bank_name?, upi_id? }` → **200 `{ rider }`** (exactly the `GET /riders/me` shape). `GET /riders/me` (and the `PATCH /riders/me` profile) carries `bank_account: null | { account_holder_name, account_number_last4, ifsc, bank_name, upi_id, updated_at }` — **masked, the app never gets the full number back**. The whole form is sent each time. Validation, 400 `{ error }`: holder 2–100 chars; account number — spaces and hyphens stripped, then 9–18 digits; IFSC trimmed + uppercased then `/^[A-Z]{4}0[A-Z0-9]{6}$/`; `bank_name` ≤ 100 (optional); `upi_id` optional `/^[\w.\-]{2,256}@[A-Za-z]{2,64}$/` (`null`/`""` clears an optional field). **503** `{ code: "bank_details_unavailable" }` when the server has no key (nothing is stored). Resubmitting an identical account is a 200 with no history row. **Changing an existing account** writes a history row and pushes the rider ("Payout account updated") — the account-takeover mitigation; there is deliberately no OTP re-check in v1.
- **Admin**: `GET /admin/riders/:id` gains `bank_account` — for **super_admin and ops** (who pay riders) `{ account_holder_name, account_number (FULL), account_number_last4, ifsc, bank_name, upi_id, updated_at }`; for **support** the masked form (no `account_number` key). If a stored number can't be decrypted (lost/rotated key) it reads `account_number: null` with `account_number_unavailable: true` and the masked fields still work. `bank_account_history: [{ id, action: create|update, changed_by: "rider", before: {account_holder_name, account_number_last4, ifsc, upi_id} | null, after: {...}, created_at }]` (newest first; every admin role, no full numbers). `GET /admin/riders` rows gain `has_bank_account`. Admin reads of the full number are **not** audited in v1.
- **Ops note**: set `BANK_DATA_KEY` in the server `.env` before use (`openssl rand -hex 32`) and **back it up** — without it saved account numbers can't be read back.

### Kitchen payout account (added 2026-10-30)

The kitchen equivalent, so admins can pay the vendor-cost settlement. Same secret handling, validation and messages as the rider account above (shared code: `services/restaurantBank.service.js` reuses `riderBank.service.js`'s crypto/validation).

- **Store**: `restaurant_bank_accounts` (one current account per kitchen) + `restaurant_bank_account_history` (append-only, last-4s only). Same `BANK_DATA_KEY`, no plaintext fallback (503 `bank_details_unavailable`).
- **Kitchen** (restaurant token, **behind the verification gate** — unlike `GET /restaurants/me`, this route is not `allowUnverified`): `PUT /restaurants/me/bank-account { account_holder_name, account_number, ifsc, bank_name?, upi_id? }` → **200 `{ restaurant }`** (exactly the `GET /restaurants/me` shape). `GET /restaurants/me` carries `bank_account: null | { account_holder_name, account_number_last4, ifsc, bank_name, upi_id, updated_at }` — masked, never the full number. Identical resubmit = 200, no history row. **Changing an existing account** writes a history row and pushes the kitchen ("Payout account updated", `data.type: "bank_account_updated"`).
- **Admin**: `GET /admin/restaurants/:id` gains `bank_account` (full `account_number` for **super_admin and ops**, masked for **support**; `account_number_unavailable: true` when it can't be decrypted) and `bank_account_history[]` (newest first: `{ id, action, changed_by, before, after, created_at }`, last-4s only). `GET /admin/restaurants` rows gain `has_bank_account`. Admin reads are not audited.

## Customer-app media: making-of video and dish slideshows (added 2026-12-08)

Files go to the PUBLIC bucket (like dish photos) under a new random key per upload (`media/<uuid>.mp4|webp`), served with `Cache-Control: public, max-age=31536000, immutable`, so a phone or CDN never shows a stale file. Videos are stored as sent: **MP4 only** (checked by the file's bytes; QuickTime `.mov` is refused); there is no transcoding on the server, so compress before uploading (720p, ~2-4 MB for 15-20 s is plenty for a phone). Photos and posters go through the WebP pipeline (full-screen size). Uploads are streamed to a temp folder on disk, never memory. Replaced/deleted files are removed from the bucket best-effort (needs `s3:DeleteObject` on `media/*` for the server's role; without it they just stay). Reads: every admin role; writes: `super_admin` + `ops`. No kitchen identity anywhere (dishes are shared catalog rows). Tables `app_media`, `item_media` (mig 69).

**Making-of video (one for every order)**

| Method | Path | Notes |
|---|---|---|
| GET | `/app-media/making-video` | Public, no auth, `Cache-Control: public, max-age=300`. `{ video: { url, poster_url, updated_at } \| null }`. The app plays it while the order is being prepared (until `ready_at`), then its drawn animation until pickup, then the map. |
| GET | `/admin/app-media/making-video` | `{ video: { url, poster_url, size_bytes, updated_at, updated_by_admin_id } \| null }` |
| POST | `/admin/app-media/making-video` | multipart: `video` (MP4, **max 30 MB**) + optional `poster` (JPEG/PNG/WebP, max 5 MB). Replaces the current one. **201** `{ video }`. 400 no file / wrong field, `{ code: "not_mp4" }`, `{ code: "not_an_image" }` (poster); 413 `{ code: "file_too_large" }`. |
| DELETE | `/admin/app-media/making-video` | `{ video: null }` (idempotent). |

**Dish slideshow (videos + photos, max 8 per dish)**

| Method | Path | Notes |
|---|---|---|
| GET | `/items/:id/media` | Public, `Cache-Control: public, max-age=300`. `{ media: [{ id, kind: "video"\|"photo", url, poster_url }] }` in slideshow order (`[]` when none). 404 for an unknown, inactive or not-yet-priced dish. When this dish row has none, the slideshow of a same-named dish in the same category is used (the catalog may show either row of a dish entered twice). Category/search/deals lists are unchanged (no media fields): fetch this when the dish sheet opens. |
| GET | `/admin/items/:id/media` | `{ media: [{ id, item_id, kind, url, poster_url, size_bytes, sort_order, created_at }] }`; 404 unknown dish. |
| POST | `/admin/items/:id/media` | multipart `file`: an MP4 (**max 15 MB**, optional `poster` image) or a photo (JPEG/PNG/WebP, **max 5 MB**, stored as WebP). Added at the end. **201** `{ media }`. 400 `{ code: "unsupported_file" \| "not_an_image" }`; 409 `{ code: "media_limit" }` (8 already); 413 `{ code: "file_too_large" }`; 404 unknown dish. |
| PUT | `/admin/items/:id/media/order` | `{ ids: [...] }` = every media id of the dish exactly once, in the new order → `{ media }` (admin shape). 400 `{ code: "ids_mismatch" }`. |
| DELETE | `/admin/items/:id/media/:mediaId` | `{ deleted: true }`; 404 when the id isn't this dish's. |

Proxy limits: live Apache 2.4.66 has no body limit below 1 GB; staging nginx `client_max_body_size` is 35m (`deploy/staging/nginx-staging-api.conf`).

## Home hero banners (added 2026-12-08)

Full-width slides at the top of the Customer app's Home (the address and search bar sit on top), videos or photos set by an admin. They REPLACE the app's automatic coupon/category banner; with no live slide the area hides. Same file rules as "Customer-app media" above: public bucket, new `media/<uuid>` key per upload, MP4 only (max 15 MB, optional `poster`), photos/posters JPEG/PNG/WebP max 5 MB stored as WebP. **Max 10 slides.** Reads: every admin role; writes: `super_admin` + `ops`. Table `home_banners` (mig 70). Suggested file: 1080×810 (4:3) MP4, 5-15 s, ≤ 4 MB; the top ~110 dp is behind the address/search bar.

| Method | Path | Notes |
|---|---|---|
| GET | `/home-banners` | Public, `Cache-Control: public, max-age=60`. `{ banners: [{ id, kind: "video"\|"photo", url, poster_url, action: { type: "none"\|"category"\|"item"\|"offers", target: "<id>"\|null, category_id: "<id>"\|null } }] }` (`category_id` = the dish's category for `item`, the target for `category`, else null): only slides that are switched on and inside their window, in slide order, and never one whose category is inactive or whose dish is inactive / unpriced. `[]` when none. |
| GET | `/admin/home-banners` | `{ banners: [{ id, kind, url, poster_url, size_bytes, action_type, action_target ("<id>"\|null), starts_at, ends_at, is_active, status: "live"\|"scheduled"\|"ended"\|"off", sort_order, created_at, updated_at, updated_by_admin_id }] }` |
| POST | `/admin/home-banners` | multipart: `file` (+ optional `poster` for a video) and fields `action_type` (default `none`), `action_target` (category id / dish id; required for those types, ignored otherwise), `starts_at`, `ends_at` (ISO, optional), `is_active` (`true`/`false`, default true). Added last. **201** `{ banner }`. 400 `{ code }`: `invalid_action`, `invalid_target`, `target_not_found` (unknown or hidden category/dish), `invalid_date` (bad, or end not after start), `invalid_active`, `unsupported_file`, `not_an_image`; 409 `banner_limit`; 413 `file_too_large`. |
| PATCH | `/admin/home-banners/:id` | JSON or multipart. Any of the fields above (`""`/null clears a date); a new `file` replaces the slide's file and poster; a `poster` alone replaces a video's poster (400 `poster_not_allowed` on a photo). → `{ banner }`. 400 "Nothing to change"; 404. |
| PUT | `/admin/home-banners/order` | `{ ids }` = every banner id once, new order → `{ banners }`. 400 `ids_mismatch`. |
| DELETE | `/admin/home-banners/:id` | `{ deleted: true }`; the files are removed best-effort. 404. |

Times are compared on the server's clock (status in the admin list, the public filter); a slide can appear up to 60 s after its start because of the cache.

## Delivery availability: riders online + waiting orders (added 2026-10-30)

**Online rider** = `riders.status = 'active'` AND approved AND documents in order (when enforced) AND a known location (`last_known_lat/lng`). Suspended, unapproved, offline and "active but never sent a location" riders don't count. There is no staleness filter. **Free** = online and not on an `accepted` / `picked_up` / `on_the_way` order. One module decides both: `services/riderDispatch.service.js`.

**The gate (nobody online at all)**
- `POST /cart/quote` — when a kitchen can cook the cart but **no rider is online**: `valid: false`, `delivery_available: false`, `unavailable_reason: "no_riders_online"`, `reason: "No delivery partners are online right now. Please try again in a few minutes."`; the bill is still priced and `clubbable` stays true (so no Lock sheet). When deliverable: `delivery_available: true`, `unavailable_reason: null`. (An app that only reads `valid` + `reason` already blocks correctly.)
- `POST /orders` and `POST /orders/:id/reorder` — **409** `{ code: "no_riders_online", error: "<same message>" }`, checked **before** the order or the Razorpay order is created, so nobody is charged; COD, wallet and online payments alike.
- If every online rider is merely **busy**, ordering is allowed and the order waits for the first rider to free up.

**Waiting orders** (an `accepted` order with `rider_id` null — nobody was free at accept time). `assignWaitingOrders()` gives them, **oldest first**, each to the **nearest free online rider to its kitchen** (a rider handed one earlier in the same pass counts as busy), writing with a conditional `UPDATE … WHERE rider_id IS NULL`, serialised in-process, so two triggers can never double-assign. Orders created more than `WAITING_ORDER_MAX_AGE_HOURS` (default 6) ago are never auto-assigned — a forgotten accepted order must not grab a rider days later; an admin can still reassign it. Each assignment fires the usual "new delivery" push to the rider. Triggers: (1) `PATCH /riders/me/availability` → `active`; (2) `PATCH /riders/me/location` from an `active` rider; (3) right after `POST /orders/:id/delivered`; (4) a 30-second in-process tick (`riderDispatch.startTick()` from `server.js`, single PM2 instance). The rider's own `GET /orders` / `GET /riders/me/orders` include the order as soon as it is assigned.

## Kitchen service hours (added 2026-10-30)

One **daily window** per kitchen (the same every day), in **IST** (`REPORT_TZ_OFFSET_MINUTES`). `restaurants.opens_at` / `closes_at` (TIME); both null = always open (every existing kitchen); `closes_at` earlier than `opens_at` is an overnight window (`18:00`→`02:00`). Per-weekday schedules are a later step. `utils/serviceHours.js` is the only place the rule lives.

- **Admin** (`ops` / `super_admin`): `PATCH /admin/restaurants/:id { opens_at, closes_at }` — `"HH:MM"` (24 h, two digits) or `null`; both set or both cleared (400 otherwise), not equal. `GET /admin/restaurants/:id`, `GET /admin/restaurants` rows and the PATCH response return `opens_at`, `closes_at` (`"HH:MM"` or null) and `is_open_now` (boolean).
- **Routing**: a closed kitchen is skipped when matching a cart, so auto-routing and the reject-cascade move on to the next **open** kitchen (`routing.findCandidates` has `includeClosed`, default false). An order already placed before closing can still be accepted and prepared.
- **Catalog, kitchens switched OFFLINE (changed 2026-11-09)**: a kitchen its owner has switched offline (`is_online` false) is hidden from the customer catalog everywhere **except** a category's own dish lists (next bullet): `GET /categories` (a category only offline kitchens carry disappears from the list), search, popular and deals do not include its dishes. A cart that already holds its dishes still gets the quote / order answer `kitchen_closed` (opens_at null).
- **Unavailable dishes are listed, flagged (added 2026-11-10, client request)**: `GET /categories/:id?lat&lng` (sections) and `GET /categories/:categoryId/items?lat&lng` now list **every** dish that a kitchen **within range** carries for the category (a `restaurant_items` row exists, the dish is active, the kitchen is active, approved and passes the documents gate), whether or not it can be ordered now. Each item gains **`available`** (boolean) and **`unavailable_reason`** (`null` | `"kitchen_offline"` | `"kitchen_closed"` | `"item_disabled"`). A kitchen can take a dish only if it is online AND inside its service hours AND has the dish switched on (the order path's rule); the dish is `available` when at least one in-range kitchen can. Otherwise the reason is: `kitchen_offline` when every carrying kitchen is offline; else `kitchen_closed` when none has the dish disabled (so offline and/or outside-hours kitchens only); else `item_disabled`. (Per kitchen offline beats closed beats disabled.) Order: orderable dishes first, the unavailable ones after (in `sections`, "Popular" holds only orderable dishes and the unavailable ones are at the end of "More"). Live reads, **no caching**: a kitchen's toggle shows on the next read. The reason never names a kitchen. `closed` / `opens_at` still describe the online kitchens only. **Unchanged**: `GET /categories` (list), `/items/search`, `/items/popular`, `/items/deals` (orderable dishes only, no new fields), and `POST /cart/quote` / `POST /orders` still refuse a dish nobody can take.
- **Out-of-area dishes are listed too (added 2026-11-10, second step)**: the same two endpoints now list EVERY dish an active, approved kitchen carries for the category, **including kitchens beyond the 7 km routing ceiling** (offline or not), flagged `available: false`, `unavailable_reason: "out_of_area"`. Reasons are now `null` | `"kitchen_offline"` | `"kitchen_closed"` | `"item_disabled"` | `"out_of_area"`. **One row per dish**: dishes are grouped by category + `lower(trim(name))` (several item rows / kitchens collapse to one). Best status wins: **orderable > unavailable in range (reason as above) > out_of_area**. The returned `id` is the item row routing would use from the customer's location (the nearest kitchen that can take it, then the lowest id) so adding it to the cart works; for an unavailable dish it is the nearest in-range kitchen's row, for an out_of_area one the nearest kitchen's row (never orderable). Order: orderable, then unavailable in range, then out_of_area ("Popular" = top 3 orderable only). A category no kitchen anywhere carries a dish in returns empty `sections` items (the app shows "Coming soon"). An admin dish no kitchen carries, an inactive dish and a pending/blocked kitchen's dishes are not listed. **Unchanged**: `/items/search|popular|deals`, `GET /categories` (list), and checkout - `POST /cart/quote` / `POST /orders` still refuse any dish that is not orderable from the delivery location, so an out_of_area id can never be bought.
- **Catalog** (customer): a category is **never hidden** for being closed. `GET /categories?lat&lng` entries and `GET /categories/:id` → `category` carry `closed` (true only when it has in-range kitchens and none is open now) and `opens_at` (`"HH:MM"` IST, the earliest next opening among them; null unless closed). `GET /categories/:id/items` returns `{ items, closed, opens_at }` — items are still listed. (Without coordinates: `closed: false`.)
- **Cart quote**: kitchen closed → `valid: false`, `delivery_available: false`, `unavailable_reason: "kitchen_closed"`, `opens_at`, `reason: "This kitchen is closed right now. It opens at 7:00 PM."`; still priced. Closed wins over `no_riders_online` when both apply.
- **Orders**: `POST /orders` and reorder → **409** `{ code: "kitchen_closed", opens_at: "HH:MM", error: "This kitchen is closed right now. It opens at 7:00 PM." }`; nothing is created.

## Error responses (hardened 2026-11-04)

Deliberate errors (validation, business rules — anything with a 4xx status) return `{ error: "<readable message>", code? }`. An **unexpected server fault** (a database error, a bug) returns **500** `{ error: "Something went wrong on our side. Please try again in a moment.", ref: "a1b2c3d4" }` in production — the SQL, table/column/constraint names and values are never sent; the full error is logged server-side under the same `ref` (`[error a1b2c3d4] METHOD /path`). Outside production the detail is still returned (plus `ref`) for developers. A **customer token whose user row no longer exists** (deleted account, or a token from another database) is refused with **401** `Invalid or expired token`, like any bad token, rather than failing later on a foreign key.

## Customer support tickets (added 2026-11-08)

Customers file complaints that get a reference number; any admin role works them from the panel. Table `support_tickets` (`reference` "FSP-000123" derived from the id, `category` order_issue | missing_item | payment_failed | refund | delivery_delay | general, `message`, `status` open | in_progress | resolved, `resolution_note`, `resolved_by` admin id, `resolved_at`).

**Customer** (customer token)
- `POST /support/tickets { category, order_id?, message }` → **201 `{ ticket }`**. 400 `{ error }` on a bad category, a message under 10 or over 1000 characters (after trimming), a non-numeric `order_id`, or an `order_id` that isn't the customer's own order. Abuse limits → **429** `{ error, code }`: `too_many_open_tickets` (5 open/in-progress at once), `too_many_tickets_today` (10 filed in 24 h, resolved ones included).
- `GET /support/tickets` → `{ tickets }` newest first, the customer's own, at most 50. `GET /support/tickets/:id` → `{ ticket }` (404 if it isn't theirs).
- `ticket = { id, reference, category, order_id, message, status, resolution_note, created_at, updated_at, resolved_at }`.

**Admin** (all three roles — `super_admin`, `ops`, `support` — may read **and** resolve)
- `GET /admin/support-tickets?status=&category=&q=&customer_id=&order_id=&limit=&offset=` → `{ tickets: [ticket + customer_id, resolved_by, resolved_by_name, customer: { id, name, phone }], total }`. `q` matches the reference, the customer's phone or name. Order is chosen server-side: `status=open` or `in_progress` → **oldest first** (a work queue); `resolved` or no status → **newest first**. `limit` default 25, max 100. A bad `status`/`category` is 400.
- `GET /admin/support-tickets/summary` → `{ open, in_progress }` (for a nav badge).
- `GET /admin/support-tickets/:id` → `{ ticket, customer: { id, name, phone }, order: { id, status, total, payment_method, payment_status, restaurant: { id, name }, categories: [name], placed_at } | null }`. The order block never carries the kitchen payable or vendor cost.
- `PATCH /admin/support-tickets/:id { status?, resolution_note? }` → `{ ticket }`. `resolution_note` (≤ 1000 chars) is **required to resolve** (400 otherwise; a note already stored counts). Becoming `resolved` stamps `resolved_by` / `resolved_at` and **pushes the customer once** ("Your complaint FSP-000123 is resolved", `data: { type: "support", ticket_id }`, honouring the customer's order-updates toggle). Editing the note of an already-resolved ticket doesn't push again; moving back to `open` / `in_progress` clears the stamp.

## Changing the login phone number (added 2026-11-08)

The phone is the customer's login identity, so a new number is proved with an OTP sent to **that number**. Customer token. The session token identifies the customer by **id**, so it stays valid after the change and no new token is issued.

- `POST /profile/phone/request-change { phone }` → **200 `{ message: "OTP sent", expires_in_minutes: 5 }`**. `phone` is a 10-digit string (same rule as login). 400 for an invalid number or the customer's current one; **409** `{ error: "This number is already used by another Fengle account." }` if another customer has it (the only thing revealed about other accounts; no code is created or sent); **429** on the shared per-phone SMS limits (30 s cooldown, 6 per hour per number — the same counters as login) or this customer's own cap (`PHONE_CHANGE_MAX_PER_HOUR`, default 5). Demo numbers follow the login demo rules (fixed code, no SMS). Also behind the per-IP OTP limiter.
- `POST /profile/phone/verify-change { phone, otp }` → **200 `{ profile }`** (the `GET /profile/me` shape with the new phone). 400 wrong or expired code or none pending, 429 after 5 wrong guesses, **409** if the number was taken in the meantime (the unique key on `users.phone` decides). A code is bound to the customer who asked (`otp_verifications.owner_id`), so another customer can't use it; it is consumed on success.
- `PATCH /profile/me` still ignores `phone`.
- Trace: every change writes `phone_change_history` (old → new). `GET /admin/customers/:id` returns `phone_changes: [{ old_phone, new_phone, created_at }]` newest first, to every admin role.
- Implementation: OTP issuing/checking is shared with login in `services/otpDelivery.service.js`.

## Deals and savings (added 2026-11-08)

- `GET /items/deals?lat=&lng=&limit=` — **public** (no token), like `/items/popular`: dishes whose offer is running **right now** (`offer_price` set, below the price, not past `offer_ends_at`), available at an in-range kitchen, **biggest saving first** (price − offer price in rupees, then id). Same item shape as `/items/popular` (`price`, `offer_price`, `offer_ends_at`, `effective_price`, `avgRating`, `ratingCount`, …). Default `limit` 20, max 50. 400 without `lat`/`lng`; an empty list when no kitchen is in range. An offer that ends drops out immediately.
- **Customer order rows** — `GET /orders` rows and `GET /orders/:id` (customer token only; kitchens, riders and admins don't get it) carry `offer_savings`: Σ (`list_price` − `unit_price`) × `quantity` over the order's **confirmed** lines that recorded a list price (dropped lines and orders from before list prices were recorded count 0). The raw `coupon_discount_amount` is already on the same rows, so *saved on Fengle* = Σ `coupon_discount_amount` + Σ `offer_savings` over non-cancelled orders.

### Kitchen Online / Offline switch (added 2026-11-08)

A kitchen controls its own switch (`restaurants.is_online`, default **true** — every existing kitchen stays online) for when it closes early, runs out of staff or ingredients, or is overloaded. It sits on top of the admin-set daily window: a kitchen **takes orders only when it is online AND inside its hours** (`utils/serviceHours.js`: `isOpenNow` = `isOnline` && `isWithinHours`).

- **Kitchen**: `PATCH /restaurants/me/availability { online: boolean }` → **200 `{ restaurant }`** (the `GET /restaurants/me` shape). Behind the verification gate. 400 if `online` isn't a boolean. Idempotent (no history row when nothing changes). Logging out does **not** change it. `GET /restaurants/me` gains `online` (the switch), `opens_at` / `closes_at` (`"HH:MM"` or null), `is_open_now` (inside the hours — the hours rule alone) and `accepting_orders` (both: what customers actually get).
- **Treated exactly like a closed kitchen** everywhere `isOpenNow` is used: routing skips it (auto-routing and the reject cascade); the catalog's `closed` counts it; the cart quote is `valid: false`, `unavailable_reason: "kitchen_closed"`; `POST /orders` and reorder are **409** `{ code: "kitchen_closed", opens_at, error }`. When the **only** reason is the manual switch, `opens_at` is **null** (there is no known reopening) and the text is "This kitchen isn't taking orders right now."; when an online kitchen is merely outside its hours, `opens_at` is that kitchen's next opening (offline kitchens are ignored for it) and the text is "…It opens at 7:00 PM.".
- Orders placed **before** the kitchen went offline can still be accepted and prepared; nothing is cancelled automatically. No automatic "back online at X" in v1.
- **Admin**: `GET /admin/restaurants` rows and `GET /admin/restaurants/:id` (inside `restaurant`) return `is_online`, `is_open_now` (hours) and `accepting_orders`; the detail also returns `availability_history: [{ id, is_online, changed_by: "restaurant" | "admin", admin_id, created_at }]`, newest first (when it went offline/online). `ops` / `super_admin` can force it with `PATCH /admin/restaurants/:id { is_online: boolean }` (400 if not a boolean; support 403); the override is recorded in the history with the admin id.

## Kitchen new-order alarm (added 2026-11-08)

The kitchen's phone rings until somebody reacts, and the reaction time is recorded.

- **The push** (`orderNotifications.newOrderForRestaurant`, used by every path that makes an order visible to a kitchen: placement, payment confirm, the Razorpay webhook, the reject-cascade): title **"New order received!"**, body `Fengle Order #25 · 3 items · ₹149 (Cash on delivery). Tap to view and accept.`, `data { type: "new_order", orderId }`. It is sent as a **loud** FCM message: `android.priority HIGH`, `android.notification { channel_id: "new-orders", tag: "order-<id>", notification_priority: "PRIORITY_MAX", visibility: "PUBLIC" }` — the Restaurant app creates the `new-orders` channel (siren, max importance); a later push with the same `tag` **replaces** the previous one so each reminder re-alerts instead of stacking. An old app build without that channel falls back to its default channel. Every other push stays on channel `orders`. (Expo-format tokens get `channelId: "new-orders"`.)
- **Reminders** (`services/kitchenAlert.service.js`, an in-process 15 s tick started from `server.js`; single PM2 instance): an order that is still `placed`, visible to the kitchen (COD or paid), not acknowledged, with at least `KITCHEN_REMINDER_INTERVAL_SECONDS` (default **30**) since the last push gets the same push again — title **"Reminder: order waiting"**, `data.type: "new_order_reminder"`, same loud channel and tag — up to `KITCHEN_MAX_REMINDERS` (default **10**) times. They stop as soon as the order is acknowledged, accepted, rejected, cancelled or re-routed.
- **`POST /orders/:id/acknowledge`** (restaurant token, behind the verification gate): "the kitchen has seen it and silenced the alarm" — accept / reject still decide the order. Only the order's **current** kitchen and only once the order is visible to it (paid or COD), else **404**. Body empty. Idempotent (a second call changes nothing), no error if the order is already accepted. **200 `{ order }`**.
- **Timestamps** on `orders` (server clock only; ops-only — never in a customer / kitchen / rider response): `kitchen_notified_at` (first push for the current kitchen), `kitchen_acknowledged_at`, `kitchen_acknowledged_by` (`alert` | `accept` | `reject` — the first reaction wins), `kitchen_reminders_sent`, `kitchen_last_reminder_at`. Accept and reject stamp `kitchen_acknowledged_at` when it is still null; a reject that **re-routes** the order to another kitchen resets all five (that kitchen's clock starts from zero). `GET /admin/orders/:id` returns them on the order; the admin order list rows carry `kitchen_notified_at`, `kitchen_acknowledged_at`, `kitchen_acknowledged_by`, `kitchen_reminders_sent`.

## Partner support — tickets with a reply thread (added 2026-11-08)

A kitchen or a rider (`partner_type` `restaurant` | `rider`; the rider routes are the same five under `/riders/me/support-tickets`, mounted 2026-11-08) raises a ticket and keeps a **conversation** with Fengle, with screenshots. Tables `partner_support_tickets` (`reference` "FPS-000123"), `partner_support_messages` (the first message is the complaint itself; `author` partner | admin) and `partner_support_attachments`. The customer tickets (`/support/tickets`, single message) are a separate feature. **Attachments** are JPEG / PNG / WebP / PDF checked by their bytes (not the client's Content-Type), 5 MB each, at most 3 per message, stored in the **private** bucket/directory like partner documents, and only ever streamed by an authenticated endpoint — no response carries a storage path or a public URL.

Categories (all partner types may use all): `not_receiving_orders`, `login_problem`, `payment_settlement`, `order_cancelled`, `technical`, `menu_or_prices`, `documents`, `other`, and (added 2026-11-08 for the Rider app) `order_issue`, `complaint`. Status: `open` | `in_progress` | `resolved`.

**Kitchen** (restaurant token, **`allowUnverified`** — a kitchen under review or denied can still ask for help; a token whose kitchen row is gone is 401). Multipart routes take attachments in the `attachments` field.
- `POST /restaurants/me/support-tickets` multipart `category`, `order_id?` (must be this kitchen's order), `message` (10–1000 chars), `attachments[]` → **201 `{ ticket }`**. 400 (bad category / message / order / files), 413 (file over 5 MB), **429** `{ error, code }`: `too_many_open_tickets` (5 open or in progress at once), `too_many_tickets_today` (10 in 24 h, resolved included).
- `GET /restaurants/me/support-tickets` → `{ tickets }` newest first, max 50. `ticket = { id, reference, category, order_id, status, message (the first message), message_count, last_message_by: "partner" | "admin", last_message_at, created_at, updated_at, resolved_at }`.
- `GET /restaurants/me/support-tickets/:id` → `{ ticket, messages: [{ id, author, body, created_at, attachments: [{ id, name, content_type, size }] }] }` oldest first, the complaint first. 404 if it isn't theirs. Admin identities are never shown.
- `POST /restaurants/me/support-tickets/:id/messages` multipart `message` (1–1000), `attachments[]` → **201 `{ ticket, message }`**. Allowed on any of their tickets; **replying to a resolved ticket reopens it** (status `open`, resolved stamp cleared). 429 `too_many_messages` after 20 of their messages on one ticket in 24 h.
- `GET /restaurants/me/support-tickets/:id/attachments/:attachmentId` → the bytes with the stored `Content-Type` (`private, no-store`, `nosniff`); auth required; 404 for another ticket's or another kitchen's.
- **Riders** (rider token, `allowUnverified`): `POST` / `GET /riders/me/support-tickets`, `GET /riders/me/support-tickets/:id`, `POST /riders/me/support-tickets/:id/messages`, `GET /riders/me/support-tickets/:id/attachments/:attachmentId` — identical request / response shapes, limits and push behaviour. An optional `order_id` must be an order **assigned to that rider**. The admin side is the same endpoints (`partner_type=rider` filter; `partner` carries the rider's name and phone).
- `GET /support/contact` — **public** (no token; the login screen shows it): `{ phone, whatsapp, email, hours }`, each a string or `null`; the app shows only what is non-null. The values are what an admin saved in the panel (below); until one saves them, the server env `SUPPORT_PHONE`, `SUPPORT_WHATSAPP`, `SUPPORT_EMAIL`, `SUPPORT_HOURS` (empty = null). Sent `Cache-Control: no-cache` so an edit shows the next time the screen opens.
- **Admin-editable (added 2026-11-08)**: `GET /admin/settings/support-contact` (every admin role) → `{ phone, whatsapp, email, hours, source: "admin" | "env", updated_at, updated_by }` — exactly what the apps show right now (so the panel can prefill from the env values before anyone has saved). `PUT /admin/settings/support-contact { phone, whatsapp, email, hours }` (**super_admin** only) → the same shape. **All four keys are required**; `null`, `""` or blanks hide a field. Validation (400 `{ error }`): `phone` / `whatsapp` look like `+91 98765 43210` (digits, spaces, dashes, brackets; 6–25 chars), `email` a valid address (≤ 120), `hours` one line (≤ 100), all text. Once saved, the saved values are the whole truth: a field an admin cleared stays hidden and does **not** fall back to the server env. Stored in the `app_settings` table (key `support_contact`).

**Admin** (all three roles — `super_admin`, `ops`, `support` — read and reply)
- `GET /admin/partner-support-tickets?status=&category=&partner_type=&q=&limit=&offset=` → `{ tickets: [kitchen-shaped ticket + partner_type, partner_id, resolved_by, partner: { type, id, name, phone }], total }`. `q` matches the reference or the partner's name / phone. Open / in-progress is a work queue (**oldest first**); resolved or no status → newest first. `limit` default 25, max 100.
- `GET /admin/partner-support-tickets/summary` → `{ open, in_progress, restaurant: { open, in_progress }, rider: { open, in_progress } }` (nav badge).
- `GET /admin/partner-support-tickets/:id` → `{ ticket, partner, order | null, messages }` (the order block carries no payable / vendor cost). `GET …/:id/attachments/:attachmentId` streams a partner's file.
- `POST /admin/partner-support-tickets/:id/messages` multipart `message`, `status?`, `attachments[]` → **201 `{ ticket, message }`**: Fengle's reply. A reply while the ticket is `open` moves it to `in_progress`; `status` overrides (`resolved` stamps `resolved_by` / `resolved_at`). The partner is pushed.
- `PATCH /admin/partner-support-tickets/:id { status, message? }` → `{ ticket }`. **Resolving needs a reply from Fengle**: an optional `message` is added as that reply, otherwise the ticket must already have one (400 otherwise). Moving a resolved ticket back clears who/when.
- **Push** to the partner (their normal channel `orders`, `data { type: "support", ticket_id }`): "Fengle replied to FPS-000123" on a reply, "Your ticket FPS-000123 is resolved" when it becomes resolved. No push for the partner's own messages.

## Kitchen Sales & Earnings (added 2026-11-08)

A kitchen's **own** sales and payout figures for the Restaurant app (restaurant token, **behind the verification gate**; all days are IST days, `REPORT_TZ_OFFSET_MINUTES`). It reads what the admin settlement already computes (payable on the delivery date, adjustments, payments) but returns **day-level aggregates only** — never a per-order payable, a per-line vendor cost, a dish margin, customer prices beyond `item_total`, or another kitchen's data.

- `GET /restaurants/me/sales?period=day|week|month&date=YYYY-MM-DD` (date defaults to today IST; a week is Monday–Sunday; a month is the calendar month; 400 for a bad period/date) → `{ period, date, range: { from, to }, previous_range: { from, to }, summary: S, previous: S, days: [D] }`, `S = { orders_received, orders_completed, orders_cancelled, gross_sales, cancelled_value, refunded_value, earnings, adjustments, net_payable }`, `D = { date, …the same fields }` — one row per day of the range, zeros included, oldest first. `previous` is the same `S` for the previous day / week / calendar month. Definitions: `orders_received` = orders assigned to the kitchen that it could see (COD, or paid / refunded online; abandoned unpaid ones excluded) by placement day · `orders_completed` = delivered, by delivery day · `orders_cancelled` = cancelled (abandoned unpaid excluded), by cancellation day · `gross_sales` = Σ `item_total` of completed orders · `cancelled_value` = Σ `item_total` of cancelled orders · `refunded_value` = what customers were refunded for lines the kitchen dropped as unavailable at accept time, by refund day (other refunds, e.g. a customer cancelling, are not in it) · `earnings` = Σ restaurant payable of completed orders · `adjustments` = signed adjustments an admin recorded (+ owed to the kitchen, − a deduction) by day · `net_payable` = earnings + adjustments.
- `GET /restaurants/me/payouts?page=&limit=` (limit default 20, max 100) → `{ summary: { total_sales, total_earned, total_adjustments, total_payable, total_paid, pending, status: "settled" | "due" | "advance", last_payment_at }, payments: [{ id, paid_at, amount, method, reference, notes, status: "paid" }], adjustments: [{ id, created_at, amount, reason, order_id }], page, limit, total (payments), adjustments_total }`. `pending` = `total_payable` − `total_paid` (negative = paid in advance). Payments and adjustments newest first. **Payment `notes` and adjustment `reason` are shown to the kitchen** — write them accordingly.
- `POST /restaurants/me/downloads { kind: "sales" | "ledger" | "settlement", format: "pdf" | "csv", period?, date?, from?, to?, payment_id? }` → `{ url, filename, expires_in_seconds: 300 }`. `sales` = the period report (`period` default `day`, `date` default today); `ledger` = a running ledger for `from`..`to` (both required, at most 366 days, 400 otherwise): opening balance, one row per delivery day ("3 orders delivered"), adjustments, payments, running balance, closing balance; `settlement` = the statement for one `payment_id` (404 if it isn't theirs): everything since the previous payment up to this one (earned per day, adjustments, this payment with its reference / method, balance after it). `url` is **absolute** and signed (HMAC bound to this kitchen and exactly this request, valid 5 minutes) for `GET /downloads?t=…`, which needs **no Authorization header** (the app opens it in the phone browser) and serves an attachment: a PDF statement (Fengle + kitchen name, period, figures, tables) or a CSV that opens in Excel. An edited, expired or missing token is 403. `PUBLIC_API_URL` (optional) overrides the host used in the link; `DOWNLOAD_URL_SECRET` (optional) overrides the signing key (default: derived from `JWT_SECRET`).

### Kitchen "My ratings" (added 2026-11-08)

`GET /restaurants/me/ratings?limit=&offset=` (restaurant token; `allowUnverified` — read-only, own data) → `{ summary: { average (1 decimal, null if none), count, distribution: { "1".."5": n }, last_30_days: { average, count } }, ratings: [{ order_id, rating (1–5), comment (string or null), date (the delivery time, ISO) }], limit, offset, total }`. Only orders where this kitchen is the current `restaurant_id`, `status` delivered and `restaurant_rating` set count; skipped, unrated and cancelled orders are in neither the list nor the counts. Newest delivery first, default `limit` 25, max 100. `last_30_days` covers the 30 IST days ending today. **Privacy:** only the order number, the stars, the comment and the date — never the customer's name, phone, address or id, nor the order's items or amounts.

## Rider new-delivery alarm (added 2026-11-08)

The twin of the kitchen alarm: when an order is assigned, ONLY that rider's phone rings (never a group or broadcast), repeating until they react.

- **The push** (`orderNotifications.riderAssigned`, on every assignment: auto-assign at accept, the waiting-order dispatch, and an admin reassignment — which previously told nobody): title **"New delivery request"**, body `Order #25 · Pickup: <kitchen>, <short area>. Drop: <short area>. 3.2 km · ₹45` (the order number is `orders.id`: the same "Order #N" the kitchen sees, so the rider can check the exact order at pickup) plus ` Collect ₹149 cash.` for COD, `data { type: "new_delivery", orderId }`. Riders may see the kitchen name; customers never do. "Short area" is the **end** of an address (locality, city, pin), not the house / flat. Distance is kitchen → drop-off; the figure is the engine's estimated rider payout. Loud: `alert { channelId: "new-deliveries", tag: "delivery-<id>" }` → FCM `android.priority HIGH`, `channel_id "new-deliveries"`, `tag`, `PRIORITY_MAX`, `PUBLIC` (the Rider app creates that channel; an older build falls back to its default channel). A later push with the same tag replaces the previous one.
- **Reminders** (`services/riderAlert.service.js`, 15 s in-process tick): an order still `accepted` (assigned, not picked up) whose rider hasn't acknowledged gets the same loud push again every `RIDER_REMINDER_INTERVAL_SECONDS` (default **30**), up to `RIDER_MAX_REMINDERS` (default **10**) times — title **"Reminder: delivery waiting"**, `data.type: "new_delivery_reminder"`, same channel and tag. They stop on acknowledge, pickup, cancel or reassignment.
- **`POST /orders/:id/rider-acknowledge`** (rider token): the rider tapped "View assignment" on the alert. Only the order's **current** rider, else **404**. Idempotent. **200 `{ message }`**. Picking the order up (`/picked-up`) also stamps the acknowledgement.
- **Timestamps** on `orders` (server clock, ops-only — never in a customer / kitchen / rider response): `rider_notified_at`, `rider_acknowledged_at`, `rider_reminders_sent`, `rider_last_reminder_at`. They reset to zero whenever the order gets a different rider (auto-assign, admin reassignment). `GET /admin/orders/:id` returns them on the order; the admin order list rows carry `rider_notified_at`, `rider_acknowledged_at`, `rider_reminders_sent`.
- Not built (waiting on the client): an offer / accept / reject / timeout / re-offer flow. Today auto-assignment picks one rider and a rider cannot decline.

## Rider arrival buttons (added 2026-11-08)

"Reached Restaurant" and "Reached Customer". **Restaurant**: the rider taps on arrival, with GPS and the time; a manual exception is allowed and nothing blocks on distance. **Customer (2026-12-06)**: recorded **automatically from the rider's location pings** and matched to the location, and delivery needs it — see below.

- `POST /orders/:id/reached-restaurant` (allowed while the order is `accepted`) and `POST /orders/:id/reached-customer` (while `picked_up` or `on_the_way`) — rider token, behind the verification gate, only the order's **assigned** rider (404 otherwise). Body `{ lat?, lng?, accuracy_m?, manual? }`: `lat` and `lng` together or neither, real coordinates; `accuracy_m` >= 0; `manual` a boolean (400 otherwise). Any other status is 409.
- **200 `{ arrival: { kind, reached_at (ISO, the server's clock), lat, lng, accuracy_m, distance_m, manual }, already_recorded }`**. `distance_m` is computed server-side from the GPS to the kitchen / the drop-off (null without GPS). `manual` is true when the app says so, when there was no GPS, or when `distance_m` is above `ARRIVAL_RADIUS_M` (env, default 300). **Idempotent**: a repeat returns the stored values with `already_recorded: true`, whatever the status by then, and writes nothing.
- Picking up (`/picked-up`) does not depend on it, so older apps keep working. Reaching the restaurant also counts as the rider's acknowledgement of the delivery alarm and **pushes the kitchen**: "Rider has arrived for order #N", `data { type: "rider_arrived", orderId }`, the normal channel (no alarm). No customer push.
- **Reached customer is location-matched (2026-12-06).** Every `PATCH /riders/me/location` ping that is within `CUSTOMER_ARRIVAL_RADIUS_M` (env, default 150 m) of the delivery point, with `accuracy` <= 100 m (or none sent), records `reached_customer_at` by itself (`manual: false`, distance and accuracy stored) on each order the rider carries (`picked_up` / `on_the_way`, not yet arrived); once only. The Rider app shows "on the way" until the order read carries `reached_customer_at`, then flips by itself (no button to press). `POST /orders/:id/reached-customer` still exists for older apps but only works from inside the radius: **409** `{ code: "not_at_customer", distance_m, error }` when farther away (`manual: true` does not bypass it), `{ code: "location_required" }` without lat/lng, `{ code: "location_not_accurate" }` when `accuracy_m` > 100. **`POST /orders/:id/delivered` is 409 `{ code: "not_at_customer", error }` until the arrival is recorded**, then needs the OTP (+ the COD amount) as before. The admin `POST /admin/orders/:id/mark-delivered` override needs no arrival. `CUSTOMER_ARRIVAL_ENFORCED=false` (env, default on) switches the strict rules off (manual presses and delivery never block again; the automatic arrival from pings still records). The simulated ride (staging) triggers it like a real rider.
- Columns on `orders`: `reached_restaurant_*` and `reached_customer_*` (`at`, `lat`, `lng`, `accuracy_m`, `distance_m`, `manual`).
- **Who sees what**: riders' order reads carry only `reached_restaurant_at` and `reached_customer_at` (to restore the app's state); kitchens' carry `rider_arrived_at`; customers' carry nothing; the GPS, distance and manual flag are admin-only. `GET /admin/orders/:id` returns every field; the admin order list rows carry `reached_restaurant_at`, `reached_customer_at` and `minutes_to_arrival` (from the rider's assignment alert to arrival at the kitchen).

## Road distance — one distance per order (added 2026-11-09)

The trip **kitchen -> drop-off** is measured by **road** (Google Routes API), once per order, and that single number is used for the **customer's delivery fee** (cart quote, placement and the reject-cascade), **rider pay** (the estimate and the amount frozen at delivery) and the **rider alert**. Matching kitchens and the catalog radius stay **straight-line** (they are service-area rules, not trip lengths). `services/routeDistance.service.js`.

- **Source** (`route_source`): `road` = the Routes API answered (TWO_WHEELER, then DRIVE as a fallback, one overall timeout `ROUTE_API_TIMEOUT_MS`, default 4000); `estimate` = the key is set but the API failed or timed out, so straight line x `ROUTE_FALLBACK_FACTOR` (default 1.3) — never blocks or fails an order; `straight` = **no `GOOGLE_ROUTES_API_KEY` is configured**, so the distance is exactly the old straight line and nothing changes until the key is set.
- **Cache** (`route_cache`, origin and destination rounded to 5 decimals): a cart quote and the order placed after it get the **same** number (quote == order) and a repeat address costs nothing. `road` is kept for good; an `estimate` for 15 minutes (so a recovered API is tried again soon).
- **On the order**: `route_distance_km` (2 dp), `route_duration_min`, `route_source`, stored at placement and recomputed for the new kitchen on a reject-cascade (with the new fee). An order without them (placed before this, or with no key) is measured lazily on first read and stored once it is a real `road` / `estimate` figure. A frozen rider payout never changes.
- **Exposure**: the three fields are on every order read the apps use — `GET /orders`, `GET /orders/:id` (customer, kitchen, rider, admin) and `GET /riders/me/orders` — and on `GET /admin/orders/:id`.
- **ETA**: the pickup ETA (`POST /orders/:id/picked-up` -> `eta_minutes`) uses the road route's own `route_duration_min` when there is one, otherwise the old straight line at 20 km/h.
- **Server env**: `GOOGLE_ROUTES_API_KEY` (a Google Cloud key with the **Routes API** enabled and billing on; separate from the geocoding `GOOGLE_MAPS_API_KEY`), optional `ROUTE_FALLBACK_FACTOR`, `ROUTE_API_TIMEOUT_MS`.
- **Pricing consequence**: a road is longer than the straight line (roughly 20-40% in a city), so with the key set delivery fees and rider pay rise accordingly; the shipping rules themselves are unchanged.

## Delivery details, and what a rider may see before pickup (added 2026-11-09)

- **New optional fields** on `POST /orders` (and on `POST /orders/:id/reorder`): `delivery_building` (flat / house no., building, floor; <= 120), `delivery_landmark` (<= 120), `delivery_instructions` (<= 250). Trimmed; blank, empty or `null` = null; not text or too long = **400** `{ error }`. `delivery_address` stays the **map address**. Older customer apps keep merging that text into `delivery_address` and send none of these: that keeps working (unknown fields are simply ignored by an older server). Reorder: fields sent with the request win (an empty string clears one); if it sends none and the drop-off is the same place as the original order, the original's are reused, otherwise they are null. Stored on `orders`.
- **Who sees them**: the **customer** (their own order responses, including the `POST /orders` response, `GET /orders`, `GET /orders/:id`), **admin** (`GET /admin/orders/:id`, in full, with the customer's name and phone), and a **rider only after pickup**. A **kitchen never gets them** (nor the customer's name or phone) and still sees `delivery_address` exactly as before.
- **Rider reads** (`GET /orders`, `GET /orders/:id`, `GET /riders/me/orders`) are gated by the order's status, server-side:
  - **before pickup** (`accepted`, and again once `delivered` or `cancelled`): `delivery_address` is the **area only** (the end of the address: locality, city, pin, at most about 40 characters, `…` prefix when cut; the same text as the push), `delivery_lat` / `delivery_lng` rounded to **2 decimals (~1 km)**, and `customer_phone`, `customer_name`, `delivery_building`, `delivery_landmark`, `delivery_instructions` are **null**. Always present: `delivery_area` (the short area) and `customer_details_visible: false`.
  - **`picked_up` / `on_the_way`**: the full `delivery_address`, exact `delivery_lat` / `delivery_lng`, `customer_phone`, `customer_name` (may be null), the three delivery fields, and `customer_details_visible: true`.
  - Server-side logic (the road distance, the arrival distance, the OTP check, COD, payouts) always uses the **real** coordinates. A rider's earnings and history are unaffected.
- **Fixed in passing**: `GET /riders/me/orders` used to return the raw order row; it now goes through the same privacy as every other order read (no delivery code, no kitchen payable or other internal fields).
- **Behaviour change**: the rider could previously call the customer as soon as the order was assigned; now the customer's phone is shown only from pickup.

## System health (admin, super_admin only; added 2026-11-09)

`GET /admin/health` (optional `?refresh=1`). **super_admin only**: ops and support get **403** `{ code: "forbidden_role" }`. Read-only. Sent with `Cache-Control: no-store`.

```
{ checked_at, overall: "ok"|"warn"|"down",
  checks: [ { key, group, label, status: "ok"|"warn"|"down"|"unknown", summary, value: number|null,
              details?: { [label]: string|number|boolean|null }, checked_at } ] }
```

- `key` is `<group>.<name>`; `group` is one of `server`, `data`, `messaging`, `payments`, `google`, `domains`, `aws`; checks come back grouped in that order. `summary` is one short human line. `value` is the headline number (percent, latency, rupees, days, hours...) or null. `status: "unknown"` means it cannot be checked from here (not configured, no permission): not a failure. `overall` is the worst status (`unknown` does not count).
- Every check runs in parallel under a **5 s** timeout (a hang becomes `down`, summary `No response in 5 s`); one check failing never fails the response. Nothing in the response is a secret.
- **Caching**: a plain `GET /admin/health` reuses cached results and **never counts against any limit**: cheap checks 15-60 s, Fast2SMS wallet and Razorpay 10 min, Google Routes 1 h, certificates 6 h, domain registration 24 h, AWS cost 24 h. A failed result is cached for much less (5 s - 10 min) than a good one.
- **"Check now" = `?refresh=1`**: re-runs **every** check, bypassing every cache, billed ones included. **2 per IST calendar day, for all admins together** (resets at 00:00 IST). Over the limit: **429** `{ error, code: "refresh_limit", next_at }` and nothing is re-run.
- **One check = `?key=<check key>`** (e.g. `messaging.fast2sms_wallet`): re-runs just that check and returns the normal full response. Free checks: at least **20 s** between forced runs of the same key. Paid checks (`google.routes`, `aws.cost_mtd`): **2 forced runs per key per IST day**. Over the limit: **429** `refresh_limit` with `next_at`. Unknown key: **400** `{ error, code: "unknown_key" }`. A full "Check now" also starts each free check's 20 s gap, but does not use up a paid check's per-key count. (`key` wins when both are sent.)
- **Fields for the timers**: every check has `paid: boolean` and `refresh: { allowed, next_at, used?, max? }` (`next_at` = when it can be forced again, null when allowed now; `used`/`max` only on paid checks). The top level has `universal_refresh: { allowed, used, max: 2, next_at }`.
- The limits are in memory inside the health service only (a restart resets them). They share nothing with the apps' rate limiters, the route-distance cache or the push service.

| key | what | thresholds |
|---|---|---|
| `server.memory` | RAM used %, plus swap (reads MemAvailable) | warn > 85, down > 95 |
| `server.disk` | root filesystem used % | warn > 80, down > 92 |
| `server.load_uptime` | load avg (1/5/15 min) vs CPU count, system and API-process uptime, PM2 restart count when known | warn when 5-min load > 1.5 x CPUs, down > 3 x |
| `data.mysql` | ping latency and database size / table count | down if the ping fails, warn > 500 ms |
| `data.s3_uploads`, `data.s3_private` | writes then reads back one tiny object `_health/ping.txt` (overwritten each time, never deleted: the server role may not delete) and times both | down on any failure, warn > 2 s; `unknown` when the bucket env is not set |
| `data.backup` | last success line in `~/fengle-backup/backup.log` (`BACKUP_DIR` overrides the folder), and the newest local dump's size | warn > 26 h, down > 50 h or when an error line comes after the last success |
| `messaging.fast2sms_wallet` | wallet balance in rupees plus the SMS count Fast2SMS reports for it (`GET /dev/wallet` returns `wallet` and `sms_count`): summary `₹105.75 left (~423 SMS)`, `details.sms_left`. `FAST2SMS_RATE_PER_SMS` is only a fallback when `sms_count` is missing | by `sms_count`: warn < 800, down < 200 (without it: balance warn < ₹200, down < ₹50); down when the key is rejected |
| `messaging.push` | FCM configured and signed in, delivery counters, registered devices | down if FCM is not configured in production or cannot sign in; warn if >= 5 failed and >= 25% of attempts |
| `payments.razorpay` | keys valid (`GET /v1/payments?count=1`), `mode` test/live from the key prefix, webhook secret configured | down if rejected; warn if the webhook secret is missing |
| `google.routes` | one tiny computeRoutes call (billed, so cached an hour) | ok / down with Google's reason |
| `domains.ssl_<host>` (`fengle_in`, `api_fengle_in`, `admin_fengle_in`, `partner_fengle_in`; override the list with `HEALTH_SSL_HOSTS`) | days to certificate expiry, and whether the chain is trusted | warn < 20, down < 7 or untrusted |
| `domains.registration` | expiry of `HEALTH_DOMAIN` (default fengle.in) from public RDAP (the .in registry, rdap.org as the fallback) | warn < 30, down < 7 |
| `aws.cost_mtd` | month-to-date unblended cost via Cost Explorer `GetCostAndUsage` (billed ~$0.01, cached 24 h) plus a straight-line month-end estimate in `details` | always `ok` unless `HEALTH_COST_WARN_USD` is set; `unknown` with summary `Needs the ce:GetCostAndUsage permission` until the instance role has it |

Push counters (`sent_last_24h`, `failed_last_24h`, `dead_tokens_removed_last_24h`) are in memory: they start at zero on every server restart and the check says over how many hours they were counted (`counted_over_hours`). A dead token (app uninstalled) is counted apart and is not a failure.

IAM policy for the cost check (attach to the EC2 instance role; the Cost Explorer endpoint is global, `Resource` must be `*`):

```json
{ "Version": "2012-10-17", "Statement": [ { "Effect": "Allow", "Action": ["ce:GetCostAndUsage"], "Resource": "*" } ] }
```

If it is still denied after that, the AWS root user must switch on "IAM user and role access to Billing information" (Account page).

## Known gaps / placeholders

**Needs a real value from the client before go-live**
- Rider earning rate (₹8/km, ₹15/delivery) — `RIDER_RATE_PER_KM` / `RIDER_MIN_EARNING_PER_DELIVERY`.
- Invoice issuer legal name / GSTIN / address — `INVOICE_ISSUER_*` env vars (currently obvious placeholders).
- Restaurant/rider in-app agreement text (both apps have TODO(client) placeholder copy — see "In-app agreement + selfie verification" above).

**Not built**
- Dashboard/order/rider "Admin Panel" reads are all correctness-tested, but the customer campaign filters (`GET /admin/customers`) paginate **in-memory after the promo_opt_in JS filter** (it reads a JSON column that isn't cheaply filterable in SQL) — fine at current scale, would need revisiting if the customer base grows large.
- **Push notifications: sending is live (2026-09-27)**, direct to FCM (see Notifications); **promotional pushes shipped 2026-09-30** with the coupon system (`sendPromoBroadcast` in `push.service.js`, gated on `notification_prefs.promotions` — a different toggle from order-update pushes' `order_updates`). iOS needs an APNs key added in Firebase before iPhones can receive (Phase 1.5). Still missing: tapping an order-update push doesn't open the order in the apps yet, and reading Expo's delivery receipts (only the immediate send tickets are checked).
- **Both calling directions are unmasked real phone numbers** — rider's phone on `GET /orders/:id/rider` (customer→rider), and now customer's phone via `customer_phone` on `GET /orders`/`GET /orders/:id` (rider→customer) — needs a telephony proxy before real numbers are exchanged either way.
- **No saved payment methods** (saved cards / UPI handles) and **no direct server-side card charging** against live Razorpay.
- **No promotional credits** (welcome credit, late-delivery goodwill) — the ledger has no such reasons; only `order_payment` / `order_refund`.
- **No hybrid payment** (credits + UPI/card on one order) — `wallet` is all-or-nothing.
- **`GET /coupons/mine` does one eligibility check per candidate coupon** (a DB round trip or two each) rather than a single batched query — fine while the number of live coupons stays small (this is an admin-curated list, not user-generated), would need revisiting if that assumption stops holding.
- **A coupon is never applied to a clubbed cart's fallback split into two orders** — a deliberate scope cut, not an oversight; see "Coupons" above.
- Coupon discount math (percent applies to `item_total`, GST computed pre-discount, discount capped at `item_total`) is a documented default, **not confirmed by the client** — revisit if it doesn't match their expectation once real coupons go live.
- **JWT logout is client-side only** (no token blocklist).
- No `accepted_at` / `on_the_way_at` timestamps on orders (tracking shows times only for placed/picked-up/delivered/cancelled).
- No rate-limiting or body-size limits; no scheduled rider-settlement job; admin analytics beyond dashboard counts.
- `GET /categories`'s `clubPartnerIds` is platform-wide, not location-aware (use `/cart/quote` for the real answer).
## Per-kitchen vendor cost (admin kitchen menu)

- **Per-kitchen vendor cost (added 2026-11-16, client request)**:`restaurant_items.vendor_cost` (nullable) is a kitchen's own price for a dish; null = `items.vendor_cost`. The `order_items.vendor_cost` snapshot at placement is `COALESCE(restaurant_items.vendor_cost, items.vendor_cost)` for the kitchen the order is routed to (`restaurantPayable.getVendorCosts`). When a kitchen rejects and the order cascades to another kitchen (`rejectOrder`), the snapshot is re-taken from the NEW kitchen's prices and `restaurant_payable` recomputed (`repriceForKitchen`). Placed orders never change when a price is edited later. Kitchen settlement, P&L and profit-per-dish read the stored snapshots (`order_items.vendor_cost`, `orders.restaurant_payable`), so they follow automatically; the Profit-per-dish `current_vendor_cost` column still shows the dish default. A kitchen never sees any vendor cost (`GET /restaurants/me/menu` is unchanged). `GET /admin/restaurants` rows gain `menu_off_count` (live dishes of the kitchen's categories that are switched off or have no row).

## Admin browser Web Push (support alerts)

Standard Web Push (VAPID) for the admin panel's service worker, so an alert arrives even when the panel is closed. Needs `WEB_PUSH_PUBLIC_KEY`, `WEB_PUSH_PRIVATE_KEY`, `WEB_PUSH_SUBJECT` (`mailto:...`) in the server `.env`; without them everything below is a silent no-op and `public-key` answers `null`. Every admin role manages its OWN browsers' subscriptions; all routes need an admin token.

| Method | Path | Notes |
|---|---|---|
| GET | `/admin/push/public-key` | `{ public_key }` (null when not configured). |
| POST | `/admin/push/subscriptions` | `{ endpoint, keys: { p256dh, auth }, user_agent? }` -> `201 { ok: true }`. Upsert by `endpoint` and re-bound to the caller. 400 for a missing field or an endpoint that is not https on a real browser push service (Chrome/Edge/Brave: `fcm.googleapis.com`, Firefox: `*.push.services.mozilla.com`, Safari: `*.push.apple.com`, legacy Edge: `*.notify.windows.com`); the server POSTs to this URL, so arbitrary hosts are refused. |
| DELETE | `/admin/push/subscriptions` | `{ endpoint }` -> `{ ok: true }`. Idempotent; only removes the caller's own row. |
| GET | `/admin/push/subscriptions/me` | `{ count }` = the caller's subscribed browsers. |
| POST | `/admin/push/test` | Sends a test notification to the CALLER's browsers only -> `{ sent, failed }`. 503 `web_push_not_configured` when the keys are not set. |

**When it is sent** (to every subscription of every ACTIVE admin, all roles; fire-and-forget after the request, TTL 24 h, urgency high): a new customer complaint (`FSP-`: title `New complaint FSP-000123`, body `<category label> · <first 80 chars>`, url `/support?ticket=<id>`), a new partner ticket (`FPS-`: title `New kitchen request FPS-000045` / `New rider request ...`, body `<partner name> · <category label> · <first 80 chars>`, url `/partner-support?ticket=<id>`) and a new PARTNER message on an existing partner ticket (title `Reply on FPS-000045`, body `<partner name>: <first 80 chars>`, same url); never on an admin's own reply. Payload JSON `{ title, body, url, tag }`, `tag` = the ticket reference so repeat alerts for one ticket replace each other. A 404 / 410 from the push service deletes that subscription; other failures are logged and never reach the request. No other customer, kitchen or rider data is in the payload.

**New orders** (added 2026-11-16, same subscriptions / sender / payload shape, no new endpoints): one alert per order, the moment it becomes a REAL order: COD and Fengle-credits orders at placement (`POST /orders`, also each half of a clubbed split), online (UPI / card) orders only once payment is confirmed (`POST /orders/:id/confirm-payment`, the Razorpay webhook, or the dev-stub card charge), whichever marks it paid first; only that single paid transition sends, so verify + webhook never double up. Never for an unpaid / abandoned checkout, a cancelled order, a reject-cascade to another kitchen or a rider re-assignment. Payload `{ title: "New order #<id> · ₹<grand_total>", body: "<kitchen name or 'Finding a kitchen'> · <n> item(s) · <COD|UPI|Card|Fengle credits>", url: "/orders/<id>", tag: "order-<id>" }`, TTL 1 hour (support alerts keep 24 h), urgency high, to every subscription of every active admin. No customer phone, address, landmark or delivery code in it (and no customer area: the address text is full-address data).

**Refunds waiting to be paid** (added 2026-12-04, same subscriptions / sender): one alert when a refund becomes a pending bank / UPI refund (a new one at cancel, reject or dropped-items time, or a credited one moved to the bank), sent only after the transaction committed; never for credits refunds or mark-paid. `{ title: "Refund to pay · ₹<amount>", body: "Order #<id> · <customer name or 'Customer'> · <UPI | Bank account ending 1234>", url: "/refunds", tag: "refund-<id>" }`, TTL 24 h, urgency normal, every active admin. No account number, UPI id or phone in it.

## Two-layer kitchen menu (admin lists, kitchen switches)

Client rule (2026-11-16): an ADMIN first LISTS which dishes a kitchen may sell (`restaurant_items.is_listed`, migration 65); the kitchen then switches its own LISTED dishes on/off (`is_available`, as before). An unlisted dish does not exist for that kitchen. A new `restaurant_items` row is unlisted by default; the migration set every row that existed to listed (keeping its `is_available`), so nothing changed for customers on day one. No new endpoints; the existing ones were extended:

- `GET /admin/restaurants/:id/menu`: each item gains `is_listed` (no row = false). Same item set (every dish in the kitchen's categories).
- `PATCH /admin/restaurants/:id/menu/:itemId` (super_admin + ops): also accepts `is_listed: boolean` (strict, else 400). Listing a dish the kitchen has no row for creates it listed and switched OFF; unlisting keeps the row (its `is_available` and `vendor_cost`), so relisting restores the kitchen's earlier choice. The admin's `is_available` is only a backup and only works on a listed dish (or one listed in the same request): otherwise `400 { code: "item_not_listed" }`. A price-only change on a dish with no row creates it unlisted and OFF.
- `GET /restaurants/me/menu` (Restaurant app): only LISTED dishes, plus the kitchen's own dishes still awaiting a price (so it sees what it created).
- `PATCH /restaurants/:restaurantId/items/:itemId/availability` (the kitchen's on/off): refuses an unlisted dish or one with no row: `400 { code: "item_not_listed" }`, and no longer creates a row.
- Routing, cascade, the cart quote and order placement, the catalog (`GET /categories`, `/categories/:id`, `/categories/:id/items`, `/items/search|popular|deals`) and its `available` / `unavailable_reason`: a dish is in stock at a kitchen only if `is_listed` AND `is_available`. An unlisted dish counts as 'no kitchen has it' (it is not listed in the category dish lists at all).
- Auto-list: when an admin prices a dish a kitchen created (`PATCH /items/:id` taking `awaiting_price` to false), the dish is listed for the creating kitchen (an existing on/off value is kept; with no row, a new row is created listed and OFF). A kitchen-created dish's own stock row starts unlisted. Pricing a dish no kitchen created lists nothing.
- `GET /admin/restaurants` rows: `menu_listed_count` = live dishes listed for the kitchen, `menu_off_count` = how many of those the kitchen has switched off (unlisted dishes count as neither).

## Live delivery tracking (Phase 2)

The customer sees their rider's EXACT position FROM PICKUP until delivery (owner's decision 2026-12-04, replacing "from acceptance"). Before pickup (phases `placed`, `finding_rider`, `to_pickup`, `at_pickup`) `rider.location`, `distance_km` and `route` are null (the app shows an animation, so a waiting rider never reveals the kitchen); `rider.name`/`phone`, `phase`, `eta_minutes` and `delayed` are still given. Never returned: the kitchen's name, address or coordinates. Everything here is additive: `GET /orders/:id/status` and the one-time `eta_minutes` are unchanged for installed apps.

### GET /orders/:id/tracking  (customer, own order; 401 / 403 / 404)

```
{ "status": "<order status>", "phase": "placed|finding_rider|to_pickup|at_pickup|to_customer|arrived|ended",
  "rider": null | { "name", "phone", "location": null | { "lat", "lng", "heading": number|null, "age_seconds": int } },
  "destination": { "lat", "lng" }, "route": null | { "polyline": "<Google encoded polyline, precision 5>" },
  "distance_km": number|null, "eta_minutes": int|null, "delayed": bool, "poll_after_ms": 3000 }
```

- All numbers are JSON numbers; `Cache-Control: no-store`.
- **phase**: `placed`; accepted without a rider = `finding_rider`; accepted with a rider = `to_pickup`; `at_pickup` once the rider pressed Reached Restaurant or is within 100 m of the kitchen; picked_up / on_the_way = `to_customer`; `arrived` once Reached Customer; delivered / cancelled = `ended` (rider, route, distance_km, eta_minutes null).
- **rider** only while accepted / picked_up / on_the_way and only the rider assigned to this order. **location** is null when: the rider has not pinged since this feature, the position is older than 10 minutes, or the rider is carrying a DIFFERENT order first (admin reassign can give one rider two active orders: an order not yet picked up while another is carried, or the later-picked-up of two carried ones, shows name and phone but no position, distance or route, and its phase does not use the position).
- **route**: only after pickup, rider -> customer. Null with no Routes key or no successful fetch yet.
- **distance_km** (2 dp): only after pickup: the remaining road distance along the route (straight line rider -> destination when there is no route); null before pickup or without a position.
- **eta_minutes** (min 1): before pickup `max(prep left, rider -> kitchen travel) + kitchen -> drop route duration` (prep = the middle of the slowest category's min-max, counted from Start preparing or acceptance, 0 once Marked ready; a placed order shows the full prep); after pickup the remaining share of the route duration (straight-line estimate without a route; the one-time pickup ETA counted down without a position); 1 once arrived; null when ended.
- **delayed**: the predicted arrival is more than 5 minutes after the first estimate this order was given (stored at the first tracking read once accepted). False while placed and once arrived.
- **Google cost**: never a call per poll. The route is fetched at the first poll after pickup, refetched only if the rider is more than 100 m off it or it is 3 minutes old, at least 30 s apart, at most 20 times per order. Table `order_tracking`.

### PATCH /riders/me/location

`{ lat, lng, heading?, speed?, accuracy?, recorded_at? }` -> `{ message: "Location updated" }` (`ignored: true` when `recorded_at` is older than the stored one and that one arrived within the last 2 minutes). `lat`/`lng` required and range-checked (400). `heading` 0-360, anything else (e.g. -1) = unknown. `recorded_at` ISO string or epoch ms, clamped to at most a minute ahead. `speed` and `accuracy` are accepted, not stored. Older apps sending only lat/lng work unchanged. Pings no longer run the waiting-order dispatch every time: only a rider with no delivery, at most once per 15 s (immediately on the rider's first ever position); the 30 s tick and delivery events still run it.

### Rate limit and logging

The tracking poll and the location ping have their own per-IP bucket (`RATE_LIMIT_LIVE_PER_MIN`, default 6000) and do not count against the general 1200/min one. Their successful requests are not written to the access log.

## Customer refunds: Fengle credits

Every order refund (customer cancel, admin cancel, no kitchen after a reject, items dropped at accept, money captured after a cancellation) goes through `refunds.recordRefund` and is added to the customer's Fengle credits. Customers' bank / UPI details are never asked for or stored (owner's decision 2026-12-04; the short-lived `/profile/refund-settings` endpoints and the admin pay / move actions were removed). Table `order_refunds`; finance `refunded` and the kitchen sales report read it.

| Method | Path | Notes |
|---|---|---|
| GET | `/orders/:id` | (customer) `refunds: [{ id, amount, method: "credits", status: "credited", destination: null, reference: null, paid_at: null, created_at }]`. |
| GET | `/admin/refunds?status=&method=&q=&from=&to=&page=&limit=` | Read-only, every admin role. `{ refunds: [...], total, page, limit, pending: { count: 0, amount: 0 } }`. `q` = customer name / phone / reference / order number. Refund: `{ id, order_id, customer_id, customer_name, customer_phone, amount, method, status, kind: dropped_items\|customer_cancel\|admin_cancel\|no_kitchen\|late_payment\|other, reason, payment_method, destination: null, account: null, reference, paid_at, paid_by_name: null, created_at, can_move_to_credits: false, can_move_to_bank: false }`. |

`GET /admin/orders/:id` also returns `refunds` (customer shape).

### Refund to the original payment method (added 2026-12-08, super admin only)

The exception to "credits only" (owner's decision 2026-12-08): when a customer asks support to have their money back on the UPI / card they paid with, a **super admin** can send it back through Razorpay. The same amount is taken back out of the customer's Fengle credits at the same moment, so nobody is paid twice. No bank or UPI details are asked for or stored: Razorpay returns the money to wherever the payment came from. `services/sourceRefunds.service.js`, table `source_refunds` (mig 68).

Rules: only orders paid **online through Razorpay** (`upi`/`card`/`netbanking`, `payment_status` paid or refunded, with a `razorpay_payment_id`); cash and credits orders stay credits. The amount can't be more than the customer's credit balance, nor more than is left of that payment at Razorpay (checked live with Razorpay on every start, so dashboard refunds count too). A support ticket (`FSP-…`) of that customer, about this order or about no order, is required: it is the record that support agreed. Only one refund to source at a time per order: while one is `initiated`, the next is blocked (`refund_in_progress`) until Razorpay's webhook settles it. `GET /admin/refunds` stays the credits list (`order_refunds`) and does NOT include these: a refund to source moves money the customer already got as credits, so adding it would count the refund twice; they are shown on the order. Razorpay keeps its fee on a refund.

| Method | Path | Notes |
|---|---|---|
| POST | `/admin/orders/:id/refund-to-source` | **super_admin only** (ops/support 403). Body `{ amount, reason (3-500), ticket_ref ("FSP-000123") }`. **201** `{ refund }` (sent to Razorpay; `status` initiated, or processed if Razorpay finished at once). **202** `{ refund, warning }` when Razorpay didn't answer: the credits stay taken, `needs_check: true`, the webhook settles it (don't start another one; check the Razorpay dashboard). **400** `{ error }` bad body, or `{ error, code: ticket_not_found \| ticket_other_order }`. **404** unknown order. **409** `{ error, code }`, code = `cash_order` \| `credits_order` \| `not_paid_online` \| `razorpay_not_configured` \| `fully_refunded` \| `refund_in_progress` (one is still `initiated`: only one at a time per order) \| `no_credit_balance` \| `not_enough_credits` \| `amount_too_high` (with `refundable_to_source`) \| `busy` (another start on this order is running). **502** `{ error, code: razorpay_unavailable }` (couldn't read the payment; nothing changed) or `{ error, code: razorpay_refused, refund }` (Razorpay said no: the row is `failed` and the credits are back). |
| GET | `/admin/orders/:id` | Adds `source_refunds: [refund]`, `can_refund_to_source`, `refund_to_source_blocked_reason` (one of the 409 codes above, or null) and `refundable_to_source` (estimate = min(paid online − already sent to source, credit balance); the start re-checks with Razorpay). |
| GET | `/orders/:id`, `/orders` | (customer) each order adds `source_refunds: [{ id, amount, status: initiated\|processed\|failed, created_at, processed_at, reference }]` (`reference` = Razorpay refund id, may be null). Nothing else (no reason, ticket or admin). |
| GET | `/wallet/ledger` | (customer) ledger reasons `refund_to_source` (debit, when it starts) and `refund_to_source_reversed` (credit, when it failed), both with `related_order_id`. |
| GET | `/admin/support-tickets?customer_id=&order_id=` | New filters for the ticket picker (positive integers, else 400). |

Admin `refund` = `{ id, amount, status, created_at, processed_at, reference, razorpay_refund_id, razorpay_payment_id, reason, ticket_ref, support_ticket_id, created_by_admin_id, created_by_name, failure_reason, failed_at, needs_check }`.

Statuses: `initiated` → `processed` (webhook `refund.processed`) or `failed` (Razorpay refused at once, or webhook `refund.failed`; the credits are given back exactly once). Customer pushes (`data = { type: "refund", kind: "refund_to_source", status, order_id, orderId }`): "Refund initiated", "Refund completed", "Refund didn't go through".

**Webhook:** the same `POST /payments/razorpay/webhook` handles `refund.processed` and `refund.failed` → `{ received: true, handled, result: processed | failed_credits_returned | already_settled | not_ours }`. The row is found by the Razorpay refund id, or (when the start never got an answer) by `notes.source_refund_id` together with the payment id. Refunds started from the Razorpay dashboard are `not_ours` and ignored. **These two events must be enabled on the webhook in the Razorpay dashboard.**

Known gap: if the server stops between taking the credits and calling Razorpay, the row stays `initiated` with no Razorpay refund id and no webhook will ever settle it; there is no admin "mark failed" tool yet (fix by hand after checking the Razorpay dashboard).

## Business (Restaurant) app — staff accounts, notification history, closure, special instructions (added 2026-12-09)

### Staff accounts (the owner adds people to a kitchen)
A **kitchen** is the owner's login (the `restaurants` row's phone) plus any number of **staff** (max 10, `MAX_STAFF_PER_RESTAURANT`). Staff sign in with **their own phone** through the same OTP flow (`purpose: "restaurant_login"`); `POST /auth/otp/request` and `/verify` look the phone up as a kitchen first, then as staff. A phone is unique across owners and staff (`409 phone_taken`; admin onboarding checks it too). A switched-off person, or a suspended kitchen, gets no OTP and no session (403). Staff **never sign the agreement or take the selfie** (the kitchen did, through its owner); the verification and documents gates apply to the kitchen.

The staff token is the **kitchen's token** (`id` = restaurant id, `type: "restaurant"`) plus `staff_id` and `role`, so every existing endpoint returns the kitchen's data. `user` on verify: `{ id (restaurant id), phone, name, type, staff_id, role, permissions }` (owner: `staff_id: null, role: "owner"`, all permissions). The staff row is re-read on **every request**: switch someone off (or remove them) and their token is refused at once with `401 { code: "account_disabled" }`.

| Role | Label | Permissions |
|---|---|---|
| `owner` | Owner | all (orders, menu, availability, reports, payouts, bank, ratings, support, staff, documents, agreement) |
| `manager` | Restaurant Manager | orders, menu, availability, reports, payouts, ratings, support (**not** bank, staff, documents, agreement) |
| `kitchen` | Kitchen Staff | orders, menu, availability |
| `orders` | Order Handler | orders |

Enforced server-side on every route: a staff token without the permission gets **`403 { code: "permission_denied" }`**; a route that names no permission is closed to staff (secure by default). Mapping: `orders` = `GET /orders`, `GET /orders/:id[/status]`, accept / reject / acknowledge / start-preparing / mark-ready, `GET /restaurants/me/dashboard`; `menu` = `GET /restaurants/me/menu`, `category-options`, `POST /restaurants/me/categories`, `POST/PATCH /items`, `POST /uploads/image`; `availability` = `PATCH /restaurants/me/availability`, `GET .../availability/history`, the per-dish stock switch; `reports` = `/me/sales`, `POST /me/downloads` (kind `sales`); `payouts` = `/me/payouts` and downloads of kind `ledger` / `settlement`; `bank` = `PUT /me/bank-account`; `ratings` = `/me/ratings`; `support` = `/me/support-tickets*`; `staff` = the endpoints below; `documents` = the partner-portal documents; `agreement` = `accept-agreement`. Any signed-in person: `GET /restaurants/me`, `GET /auth/session`, `POST /auth/logout`, `POST /notifications/register-device`, `GET/POST /restaurants/me/notifications*`.

`GET /restaurants/me` (any person) now returns `restaurant.role`, `restaurant.permissions` and a `me` block `{ staff_id, is_owner, role, role_label, name, phone, permissions }`; for staff `bank_account`, `documents` and `documentsPortalUrl` are `null` unless their role has the permission, and `agreementRequired` is always `false`. `GET /auth/session` returns the person (staff: their name/phone, the kitchen's `id`, plus `staff_id`, `role`, `permissions`).

**Owner endpoints (permission `staff` = owner only):**
- `GET /restaurants/me/staff` → `{ staff: [owner row, ...staff], limit, count }`; each row `{ id (null for the owner), name, phone, role, role_label, is_owner, active, permissions, last_login_at, created_at }`.
- `POST /restaurants/me/staff { name (2-80), phone (10 digits), role: manager|kitchen|orders, active? }` → 201 `{ staff }`. 400 `invalid_name|invalid_phone|invalid_role|invalid_active`; 409 `phone_taken|staff_limit`.
- `PATCH /restaurants/me/staff/:id { name?, role?, active? }` → `{ staff }`. A phone can't change (400 `phone_locked`: remove and re-add); `active:false` ends their session at once and drops their push devices; 404 `not_found` for an id that isn't this kitchen's.
- `DELETE /restaurants/me/staff/:id` → removes the person (their phone is free again). Past actions keep their name.

**Who did it (admin audit):** accept / acknowledge / start-preparing / mark-ready / reject write `order_kitchen_actions` (order, person, action, time; the staff name is snapshotted). `GET /admin/orders/:id` returns `kitchen_actions: [{ action: acknowledged|accepted|rejected|started_preparing|ready, at, staff_id (null = owner), by ("Owner" or the staff name) }]`. Admin: `GET /admin/restaurants/:id/staff` (every admin role, read-only) and `staff` on `GET /admin/restaurants/:id`.

**Pushes:** `device_tokens.staff_id` says whose phone a token is (`register-device` sets it from the token). A kitchen push goes to the owner's phones and to every **active** staff member whose role has the push's permission: new-order pushes and reminders (permission `orders`) reach everyone; the bank-account-changed push (`bank`) reaches the owner only.

### Notification history
`GET /restaurants/me/notifications?limit=&before=` → `{ notifications: [{ id, type, title, body, data, created_at, read_at }], unread_count, next_before }`, newest first (limit 1-100, default 30; pass `next_before` as `before` for the next page). Every push sent to the kitchen is logged once (new-order **reminders are not logged again**) and kept **30 days**. A staff member sees the pushes their role could receive; `read_at` and `unread_count` are **per person**. `POST /restaurants/me/notifications/read { ids?: number[] }` → `{ marked, unread_count }` (no ids = everything this person can see).

### Temporary closure and status history
`PATCH /restaurants/me/availability` now takes `{ online?: boolean, closure?: { from?, until, reason? } | null }` (at least one). `until` is an ISO date-time in the future (required), `from` optional (default now, may be later), at most 30 days long, `reason` ≤ 200 chars; `closure: null` cancels it. Errors: 400 `invalid_date | closure_too_long | invalid_reason | invalid_closure`. A kitchen inside its closure is closed everywhere (routing, catalog, quote, order: `kitchen_closed`, with `opens_at` = the closure's end when it is within a day) and **reopens by itself**. Responds with the `GET /restaurants/me` shape, which gains `temporarily_closed` and `closure: { from, until, reason, active } | null`; `accepting_orders` includes it. Admin kitchen reads show `closure` too.
`GET /restaurants/me/availability/history?limit=&offset=` → `{ history: [{ id, at, online, source: "kitchen"|"admin"|"closure", by, note }] }`, newest first. `by` = the owner's name, the staff member's name, or "Fengle" for an admin override; closures appear as `online:false` (set) / `online:true` (cancelled) with `note`. Opening hours are not events and aren't listed. **Operating hours stay admin-set** (the kitchen cannot edit them yet: pending the owner's decision).

### Special instructions, dish photos, dashboard
- `POST /orders` (and reorder) accept `special_instructions` (≤ 200 chars, trimmed, blank = null; 400 if too long or not text), stored on `orders.special_instructions`. The **customer, the kitchen and admin** get it back on order reads (`GET /orders`, `GET /orders/:id`; admin `GET /admin/orders/:id`); a **rider never does**. A reorder reuses the original's note unless a new one is sent.
- Each order line on `GET /orders` and `GET /orders/:id` carries `image_url` (the dish photo the menu uses, or null).
- `GET /restaurants/me/dashboard` (permission `orders`) → `{ date, waiting_orders, by_status: { placed, accepted, picked_up, on_the_way, delivered, cancelled } (orders placed today by where they are now), today / yesterday: { orders_received, orders_completed, orders_cancelled, earnings, gross_sales }, vs_yesterday_percent: { orders_received, orders_completed, earnings } }` — percent change, `null` when yesterday was zero. The money fields (`earnings`, `gross_sales`, and the earnings %) are included only for the owner and roles with `payouts`; they are the same day-level aggregates as Sales & Earnings, never a per-order payable or any commission/margin.
