const crypto = require("crypto");

/**
 * Which deployment this is. NODE_ENV stays "production" on the staging server too (so it behaves exactly like the live one: generic 5xx
 * messages, https links, no in-memory OTP). APP_ENV is the label on top: unset (the live server, local dev) = NODE_ENV, "staging" = the
 * separate test server. /health reports it so anyone can see which server they are talking to.
 *
 * Staging is the ONLY place the dev tools (/dev/*: advance an order, add credit, last OTP) can run with NODE_ENV=production, and only with
 * ENABLE_DEV_TOOLS=true plus a DEV_TOOLS_KEY sent as `X-Dev-Key`. And a server labelled staging refuses to start if its config reaches
 * anything of the live system (stagingProblems below), so a mistake in one .env can't make staging touch live data or live money.
 */
const environment = () => (process.env.APP_ENV || "").trim().toLowerCase() || process.env.NODE_ENV || "development";
const isStaging = () => environment() === "staging";

const devToolsEnabled = () => process.env.NODE_ENV !== "production" || (isStaging() && process.env.ENABLE_DEV_TOOLS === "true");

// Outside NODE_ENV=production (a developer's own machine) the dev tools stay open as they always were; behind the staging override they need the key.
function requireDevKey(req, res, next) {
  if (process.env.NODE_ENV !== "production") return next();
  const expected = process.env.DEV_TOOLS_KEY || "";
  const given = String(req.get("x-dev-key") || "");
  const a = Buffer.from(given), b = Buffer.from(expected);
  if (expected.length >= 16 && a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  return res.status(403).json({ error: "Dev tools need the X-Dev-Key header" });
}

/** What is wrong with a staging server's config (empty list = isolated from live). Only meaningful when APP_ENV=staging. */
function stagingProblems(env = process.env) {
  const problems = [];
  const set = (name) => Boolean((env[name] || "").trim());
  if (set("AWS_S3_BUCKET") || set("AWS_S3_PRIVATE_BUCKET")) problems.push("AWS_S3_BUCKET / AWS_S3_PRIVATE_BUCKET must be unset: staging keeps photos and documents on its own disk, never in the live buckets");
  if (set("AWS_ACCESS_KEY_ID") || set("AWS_SECRET_ACCESS_KEY")) problems.push("AWS keys must be unset on staging");
  if (set("FAST2SMS_API_KEY")) problems.push("FAST2SMS_API_KEY must be unset: staging never sends a real SMS (use DEMO_LOGIN_PHONES + DEMO_LOGIN_OTP)");
  if ((env.RAZORPAY_KEY_ID || "").trim().startsWith("rzp_live_")) problems.push("RAZORPAY_KEY_ID is a LIVE key: staging takes rzp_test_ keys only");
  if (!["127.0.0.1", "localhost", "::1"].includes((env.DB_HOST || "").trim())) problems.push("DB_HOST must be this machine (127.0.0.1): staging has its own database");
  if (/\/\/(api|admin|partner)\.fengle\.in/i.test(`${env.PUBLIC_BASE_URL || ""} ${env.PUBLIC_API_URL || ""}`)) problems.push("PUBLIC_BASE_URL / PUBLIC_API_URL point at the live domain");
  // The partner portal link the apps show ("Upload your documents") defaults to the LIVE portal, which talks to the live API: staging must name its own
  if (!set("PARTNER_PORTAL_URL") || /\/\/partner\.fengle\.in/i.test(env.PARTNER_PORTAL_URL)) problems.push("PARTNER_PORTAL_URL must be set to a non-live address (its default is the live partner portal, partner.fengle.in)");
  // Without Razorpay keys an online payment "succeeds" by itself (the dev stub), so staging must either switch online payment off (cash on delivery
  // only: the apps then show UPI / card as unavailable) or have real TEST keys.
  const hasRazorpayKeys = set("RAZORPAY_KEY_ID") && set("RAZORPAY_KEY_SECRET");
  if (!hasRazorpayKeys && String(env.ONLINE_PAYMENTS_ENABLED ?? "true").trim().toLowerCase() !== "false") problems.push("Without Razorpay test keys set ONLINE_PAYMENTS_ENABLED=false (cash on delivery only); otherwise online payments would be faked as successful");
  if (!/^\d{6}$/.test(env.DEMO_LOGIN_OTP || "") || !set("DEMO_LOGIN_PHONES")) problems.push("DEMO_LOGIN_PHONES and a 6-digit DEMO_LOGIN_OTP are needed: with no SMS the fixed codes are the only way in");
  if (env.ENABLE_DEV_TOOLS === "true" && (env.DEV_TOOLS_KEY || "").length < 16) problems.push("ENABLE_DEV_TOOLS=true needs a DEV_TOOLS_KEY of at least 16 characters");
  return problems;
}

/** Called at startup. Throws (so the process exits) when a server labelled staging could reach live things. No-op everywhere else. */
function assertStagingIsolated(env = process.env) {
  if ((env.APP_ENV || "").trim().toLowerCase() !== "staging") return;
  const problems = stagingProblems(env);
  if (problems.length) throw new Error(`Refusing to start as staging:\n - ${problems.join("\n - ")}`);
}

module.exports = { environment, isStaging, devToolsEnabled, requireDevKey, stagingProblems, assertStagingIsolated };
