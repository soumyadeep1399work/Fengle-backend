const express = require("express");

const router = express.Router();
router.use(require("../utils/appEnv").requireDevKey); // only bites on staging (NODE_ENV=production); a developer's own machine stays open

// Dev/test tools — this whole router is NOT mounted when NODE_ENV=production
// (see routes/index.js). Never move any of these into an always-mounted router:
// last-otp in particular lets anyone log in as any phone number.
const { advanceOrder, addCredit } = require("../services/devtools.service");
const { getLastDevOtp } = require("../utils/sms");

// GET /dev/last-otp?phone=<10 digits> — the last OTP requested for that phone
// since the server started (only populated when no SMS provider is configured).
router.get("/last-otp", (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: "phone query param is required" });
  const entry = getLastDevOtp(phone);
  if (!entry) return res.status(404).json({ error: "No OTP has been requested for this phone since the server started" });
  res.json({ phone, otp: entry.otp, requestedAt: entry.requestedAt });
});

// POST /dev/orders/:id/advance  body/query: { to? } — one step by default;
// to = accepted | picked_up | on_the_way | delivered runs up to that step.
router.post("/orders/:id/advance", async (req, res) => {
  try {
    res.json(await advanceOrder(req.params.id, { to: (req.body && req.body.to) || req.query.to }));
  } catch (err) {
    res.status(409).json({ error: err.message });
  }
});

// Staging-only ride simulator (services/rideSimulator.service.js): moves the order's rider along the road with a ping every ~3 s. Refuses (403)
// unless APP_ENV=staging. Parameters come from the body or the query string, so a plain curl works.
//   POST /dev/orders/:id/ride            { speed_kmh = 25, interval_ms = 3000, last_km?, restart? }
//   POST /dev/orders/:id/ride/stop       GET /dev/orders/:id/ride  (status)
const rideSimulator = require("../services/rideSimulator.service");
const rideReply = (res, fn) => Promise.resolve().then(fn).then((body) => res.json(body)).catch((err) => {
  if (err instanceof rideSimulator.SimError) return res.status(err.status).json({ error: err.message });
  console.error("[ride-sim]", err);
  res.status(500).json({ error: "Ride simulator failed" });
});
const rideOpts = (req) => ({ ...req.query, ...(req.body || {}) });
router.post("/orders/:id/ride", (req, res) => rideReply(res, () => rideSimulator.start(req.params.id, rideOpts(req))));
router.post("/orders/:id/ride/stop", (req, res) => rideReply(res, () => rideSimulator.stop(req.params.id)));
router.get("/orders/:id/ride", (req, res) => rideReply(res, () => rideSimulator.status(req.params.id)));

// POST /dev/wallet/credit  body: { phone, amount }
router.post("/wallet/credit", async (req, res) => {
  try {
    res.json(await addCredit(req.body && req.body.phone, req.body && req.body.amount));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
