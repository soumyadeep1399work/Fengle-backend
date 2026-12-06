# Fengle STAGING server: runbook

A separate test server so nobody has to order or test on the live system. **It shares nothing with live**: own VM (Oracle Cloud Always Free), own
database, own secrets, own files on its own disk, no real SMS, Razorpay test keys only. Live is on AWS and is never touched by anything in this folder.

| | Live | Staging |
|---|---|---|
| Where | AWS EC2 (`api.fengle.in`) | Oracle Cloud Always Free VM, AMD micro, ~1 GB RAM (`staging-api.fengle.in`) |
| App folder / pm2 name | `~/fengle-backend` / `fengle-backend` | `~/fengle-backend-staging` / `fengle-staging` |
| `NODE_ENV` / `APP_ENV` | `production` / unset | `production` / `staging` |
| `GET /health` | `"environment":"production"` | `"environment":"staging"` |
| SMS | Fast2SMS (real) | none: fixed code `DEMO_LOGIN_OTP` for the listed phones |
| Payments | Razorpay (test keys now, live later) | **Cash on delivery only** (`ONLINE_PAYMENTS_ENABLED=false`, no Razorpay keys) |
| Photos, selfies, documents | AWS S3 buckets | local disk on the VM |
| Dev tools (`/dev/*`) | never mounted | on, behind the `X-Dev-Key` header |
| Data | real | seeded from scratch (`seed-staging.js`), disposable |

## What the user has to provide

1. **The Oracle VM** (steps below) and then tell the backend session: its **public IP** and the **path to the SSH private key**.
2. **A DNS A record**: `staging-api` under `fengle.in` -> the VM's public IP (TTL low). Nothing else under `fengle.in` changes.
3. **Payments: none needed.** Staging is cash on delivery only. `ONLINE_PAYMENTS_ENABLED=false` makes UPI / card unavailable in the apps (greyed out with a message)
   and refused by the server, and the server refuses to start as staging without it unless Razorpay *test* keys are present (without keys an online payment would
   be faked as successful). To test online payment later: put Razorpay TEST keys and a test webhook secret (URL `https://staging-api.fengle.in/api/v1/payments/razorpay/webhook`,
   event `payment.captured`) into `~/fengle-backend-staging/.env` on the VM and set `ONLINE_PAYMENTS_ENABLED=true`. A `rzp_live_` key always stops the server.
4. *(optional)* an e-mail address for Let's Encrypt expiry notices (`STAGING_CERT_EMAIL`); without one, notices are off.
5. *(optional)* the **area the testers will order from**: the seeded kitchens sit around Newtown, Kolkata. A tester elsewhere must be within ~7 km of a kitchen,
   so give the coordinates and the seed is centred there (`SEED_CENTER_LAT` / `SEED_CENTER_LNG`).
6. *(optional)* testers' own phone numbers (10 digits) to add to `DEMO_LOGIN_PHONES`, so they can log in as a new customer with the fixed code.

Still **open questions for the user** (defaults chosen, nothing blocks on them):
- **Google Routes key**: not reused. Without `GOOGLE_ROUTES_API_KEY` distances are straight-line and nothing is billed. The live key may be locked to the live
  server's IP or share its quota, so a separate staging key (or adding the VM's IP to the allowed list) is the user's call in Google Cloud. Without it the Customer
  app's live-tracking route line is also missing on staging. The same applies to `GOOGLE_MAPS_API_KEY` (geocoding).
- **Phone push notifications** (Firebase): off. They would need the Firebase service-account JSON copied to the VM (`FCM_SERVICE_ACCOUNT_FILE`). That is the same
  Firebase project as live; pushes only ever go to device tokens stored in the staging database.
- **Admin panel and partner portal on staging** are not part of this backend job. For the admin panel to use staging it needs its own build pointing at
  `https://staging-api.fengle.in` and its own host (for example `staging-admin.fengle.in`).

## 1. Create the VM (Oracle Cloud console)

- Compute -> Instances -> Create. Image: **Ubuntu 24.04**. Shape: **VM.Standard.A1.Flex** (ARM, 2 OCPU / 12 GB) when Oracle has capacity, otherwise the Always Free
  **VM.Standard.E2.1.Micro** (AMD, 1 GB RAM: the current staging VM). Never a paid shape. The scripts work on either; on the micro they keep memory small
  (MySQL buffer pool 96 MB, no performance schema, one nginx worker, Node capped and restarted at 300 MB) and need a **2 GB swapfile** (swappiness 20) before setup.
- Boot volume: 50 GB is plenty. Give it a **public IPv4 address**. Add the user's **SSH public key** (the matching private key is what the user hands over).
- **Network (VCN) security list**: Networking -> your VCN -> Security Lists -> Default -> Add Ingress Rules: source `0.0.0.0/0`, TCP, destination ports **80** and **443**
  (port 22 is already open). The VM's own firewall is opened by the setup script, but this cloud-side rule is separate and must also exist.
- Oracle can reclaim Always Free instances that sit idle for long periods. If staging disappears, create it again and re-run steps 2-4 (the seed rebuilds all data).

## 2. One-time setup and first deploy (from the developer's machine, in `fengle-backend/`)

```bash
export STAGING_HOST=<the VM's public IP>
export STAGING_KEY=<path to the VM's SSH private key>
# export STAGING_CERT_EMAIL=<optional>
# current staging VM: STAGING_HOST=129.225.99.165  STAGING_KEY=<repo root>/secrets/oracle-staging/fengle-staging (ed25519, never committed)

./deploy/staging/deploy-staging.sh setup      # packages, Node 20, MySQL, nginx, pm2 at boot, firewall, a fresh .env with its own random secrets
# now: the DNS record must exist (staging-api.fengle.in -> the VM's IP). No payment keys are needed (cash on delivery only)
./deploy/staging/deploy-staging.sh deploy     # uploads the committed code (git archive HEAD), npm install, migrations, new web-push keys, pm2 start
./deploy/staging/deploy-staging.sh https      # Let's Encrypt certificate (needs the DNS record to resolve to the VM)
SEED_CENTER_LAT=22.58 SEED_CENTER_LNG=88.47 ./deploy/staging/deploy-staging.sh seed
curl https://staging-api.fengle.in/health     # {"status":"ok","environment":"staging",...}
```

`deploy [ref]` takes any git ref, so a branch can be tried on staging before it is merged. Day to day only `deploy` is needed. `reset` wipes the database and
seeds it again (it asks for the word RESET). `status` and `logs` look at the server.

## 3. What is seeded

Kitchens `9000000101`-`107` (7 kitchens, the same catalog as the dev seed), riders `9000000201`-`203` (online, with a location), customers `9000000301`-`305` with
Rs 2000 of Fengle credits each (`304` and `305` have not accepted the terms popup, so that flow can be tried). Kitchens and riders are already approved and have
accepted the agreement (`STAGING_FRESH_PARTNERS=true` before `seed` leaves them fresh to test the agreement + selfie flow). One admin per role
(`super@`, `ops@`, `support@staging.fengle.test`); their password is written to `~/staging-credentials.txt` on the VM (mode 600, never printed).
The three riders also get an approved placeholder Aadhaar (the same upload + admin-review code as the partner portal and the admin panel), so their documents status is complete and the apps show no "Upload your documents" banner; `PARTNER_PORTAL_URL` must be set to a non-live address (the default is the live portal; the server refuses to boot as staging otherwise). Everyone logs in with the phone and `DEMO_LOGIN_OTP` from `.env` (`482916` in the template). Any other phone gets "OTP sent" but no code, because nothing is sent.

## 4. Dev tools

Always send the key: `curl -X POST -H "X-Dev-Key: $KEY" "https://staging-api.fengle.in/api/v1/dev/orders/<id>/advance?to=delivered"`.
`POST /dev/wallet/credit {phone, amount}` adds credit; `GET /dev/last-otp` returns nothing useful (no SMS is ever "sent"). The key is `DEV_TOOLS_KEY` in the VM's `.env`.

### Simulated ride (live tracking from one chair)

```bash
bash deploy/staging/ride.sh start  <order_id> [speed_kmh] [last_km]   # speed default 25; 5 = test the "slight delay", 100 = quick
bash deploy/staging/ride.sh stop   <order_id>
bash deploy/staging/ride.sh status <order_id>
```

The order must have a rider and be `accepted` (the rider rides to the kitchen: tests `at_pickup`; the customer sees no position yet) or `picked_up` / `on_the_way` (the rider rides from the kitchen to the customer: the Customer app shows the moving dot and the route). `last_km` starts it that many km before the end (`start 123 40 0.3` reaches "arrived" in about a minute). It stops itself at the destination or when the order is delivered or cancelled; starting twice is harmless; real pings from the rider's phone are ignored while it runs. A road path needs `GOOGLE_ROUTES_API_KEY` in the VM's `.env` (without it the ride is a straight line and the app shows no route line). The server refuses this tool unless it is the staging server (details in `docs/API.md`).

## 5. Safety rails (why staging cannot touch live)

- `deploy-staging.sh` refuses the live IP / hosts / SSH key and refuses any server whose `.env` does not say `APP_ENV=staging`.
- A server started with `APP_ENV=staging` **refuses to boot** if its config has an S3 bucket, AWS keys, a Fast2SMS key, a `rzp_live_` key, a non-local database,
  the live domain as its public URL, no demo OTP, or a weak dev key (`src/utils/appEnv.js`, tested). The live server never sets `APP_ENV`, so the dev tools can never be mounted there.
- `scripts/seed-staging.js` refuses to run without `APP_ENV=staging`.
- Secrets are generated on the VM (`JWT_SECRET`, `BANK_DATA_KEY`, `DEV_TOOLS_KEY`, VAPID keys): a token or encrypted value from one server never works on the other.

## 6. Pointing the apps at staging

Customer / Rider / Restaurant builds for staging use `https://staging-api.fengle.in/api/v1` as the API base. Test builds should look different from the live ones
(another app name or icon badge) so nobody mistakes them; and the apps' own `GET /health` call shows `environment`.

## Troubleshooting

- `pm2 logs fengle-staging` (or `deploy-staging.sh logs`). The first line of a refused start lists every problem with the config.
- Out of memory on the 1 GB micro: `deploy-staging.sh status` shows `free -m` and pm2; check swap is on (`swapon --show`). `npm install` is the heaviest step (it runs under a Node heap cap); MySQL uses ~150 MB with the settings above.
- 502 from nginx: the API is not running (`pm2 list`, then `logs`). Cannot reach the VM from outside: check the security-list rules in step 1.
- `certbot` fails: the DNS record is missing or not yet propagated (`dig +short staging-api.fengle.in` must equal the VM's IP).
- Both live and staging use the same Node major (20). Staging is a good place to try Node 22 before live moves (change the NodeSource line in `setup-vm.sh` on a throw-away VM).
