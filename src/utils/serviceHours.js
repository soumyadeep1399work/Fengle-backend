const { OFFSET_MIN } = require("./reportRange");

/**
 * A kitchen takes orders when it is ONLINE (its own manual switch, restaurants.is_online, default on) AND inside its service hours.
 * isOpenNow is that combination — the one test routing, the catalog, the quote and order placement use. isWithinHours is the
 * admin-set window alone; a row that doesn't carry is_online counts as online.
 *
 * Kitchen service hours: ONE daily window per kitchen (same every day), in IST (REPORT_TZ_OFFSET_MINUTES).
 * restaurants.opens_at / closes_at are TIME columns; both NULL = always open. closes_at earlier than opens_at is an overnight
 * window (e.g. 18:00 -> 02:00). opens_at === closes_at is rejected on write (it would mean "never" or "always" depending on taste).
 *
 * A TEMPORARY CLOSURE (restaurants.closed_from / closed_until, set by the kitchen in the Business app, 2026-12-09) closes the kitchen between
 * those two instants whatever its switch or hours say, and it reopens by itself: isClosedByClosure is part of isOpenNow.
 */

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const DAY_MIN = 24 * 60;

/** "HH:MM" or "HH:MM:SS" (what MySQL returns for TIME) -> minutes since midnight, or null if not a time. */
function toMinutes(value) {
  if (value === null || value === undefined) return null;
  const m = HHMM.exec(String(value).trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** minutes since midnight -> "HH:MM" */
function toHHMM(min) {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/** Normalises a stored TIME ("19:00:00") to "HH:MM", or null. */
function normaliseTime(value) {
  const min = toMinutes(value);
  return min === null ? null : toHHMM(min);
}

/** Minutes since midnight in the business timezone for an instant. */
function nowMinutesIst(now = new Date()) {
  const shifted = new Date(now.getTime() + OFFSET_MIN * 60000);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

/** True when the kitchen has a window set. */
function hasHours(restaurant) {
  return toMinutes(restaurant.opens_at) !== null && toMinutes(restaurant.closes_at) !== null;
}

/** The kitchen's own Online/Offline switch. */
function isOnline(restaurant) {
  return restaurant.is_online === undefined || restaurant.is_online === null ? true : Boolean(restaurant.is_online);
}

/** Inside the admin-set daily window (no window = always). Says nothing about the manual switch. */
function isWithinHours(restaurant, now = new Date()) {
  const opens = toMinutes(restaurant.opens_at);
  const closes = toMinutes(restaurant.closes_at);
  if (opens === null || closes === null) return true; // no hours = always open
  const t = nowMinutesIst(now);
  if (opens < closes) return t >= opens && t < closes;
  if (opens > closes) return t >= opens || t < closes; // overnight
  return true; // equal can't be stored; treat a stray one as always open rather than never
}

/** Inside a temporary closure right now (from <= now < until; no 'from' = from the moment it was set). */
function isClosedByClosure(restaurant, now = new Date()) {
  if (!restaurant.closed_until) return false;
  const until = new Date(restaurant.closed_until);
  if (Number.isNaN(until.getTime()) || until <= now) return false;
  if (restaurant.closed_from && new Date(restaurant.closed_from) > now) return false;
  return true;
}

/** Taking orders right now: switched online AND inside its hours AND not temporarily closed. */
function isOpenNow(restaurant, now = new Date()) {
  return isOnline(restaurant) && isWithinHours(restaurant, now) && !isClosedByClosure(restaurant, now);
}

/** Minutes until the kitchen next opens (0 if open now, null if it has no hours). */
function minutesUntilOpen(restaurant, now = new Date()) {
  if (!hasHours(restaurant)) return null;
  if (isWithinHours(restaurant, now)) return 0;
  return (toMinutes(restaurant.opens_at) - nowMinutesIst(now) + DAY_MIN) % DAY_MIN;
}

/**
 * Minutes until an ONLINE kitchen that is closed right now takes orders again: the next opening of its hours, or for a temporary closure
 * the end of the closure (plus the wait for its hours after that). null when that is more than a day away (nothing useful to promise).
 */
function minutesUntilReopen(restaurant, now = new Date()) {
  if (!isClosedByClosure(restaurant, now)) return minutesUntilOpen(restaurant, now);
  const until = new Date(restaurant.closed_until);
  const wait = Math.ceil((until.getTime() - now.getTime()) / 60000);
  const total = wait + (hasHours(restaurant) && !isWithinHours(restaurant, until) ? minutesUntilOpen(restaurant, until) : 0);
  return total > DAY_MIN ? null : total;
}

/**
 * Of these kitchens, "closed" is true when none is open right now (and there is at least one); opens_at is the earliest
 * next opening ("HH:MM") among the ones that are online but outside their hours. A kitchen switched offline has no known
 * reopening, so when that is the only reason opens_at is null. closed:false -> opens_at null.
 */
function openStatus(restaurants, now = new Date()) {
  if (restaurants.length === 0 || restaurants.some((r) => isOpenNow(r, now))) return { closed: false, opens_at: null };
  let best = null;
  for (const r of restaurants) {
    if (!isOnline(r)) continue;
    const wait = minutesUntilReopen(r, now);
    if (wait === null) continue;
    // A closure can end at any minute, so its reopening time is the instant itself (IST); normal hours reopen at opens_at.
    const label = isClosedByClosure(r, now) ? toHHMM(nowMinutesIst(new Date(now.getTime() + wait * 60000))) : normaliseTime(r.opens_at);
    if (best === null || wait < best.wait) best = { wait, opens_at: label };
  }
  return { closed: true, opens_at: best ? best.opens_at : null };
}

/** "19:00" -> "7:00 PM" for customer-facing text. */
function friendlyTime(hhmm) {
  const min = toMinutes(hhmm);
  if (min === null) return String(hhmm);
  const h = Math.floor(min / 60);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(min % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

function closedMessage(opensAt) {
  return opensAt ? `This kitchen is closed right now. It opens at ${friendlyTime(opensAt)}.` : "This kitchen isn't taking orders right now.";
}

/**
 * Validates an admin's { opens_at, closes_at } patch (either may be omitted). Both null clears the hours; setting only one of the
 * pair is rejected, as is opens_at === closes_at. `current` is the stored row, so patching one field can still be checked against
 * the other. Returns { error } or { value: { opens_at, closes_at } } ("HH:MM" or null each), or { value: null } if nothing was given.
 */
function validateHoursPatch(body, current) {
  const has = (k) => body[k] !== undefined;
  if (!has("opens_at") && !has("closes_at")) return { value: null };
  const parse = (k) => {
    const v = body[k];
    if (v === null || v === "") return { ok: true, value: null };
    if (typeof v !== "string" || !HHMM.test(v.trim())) return { ok: false };
    return { ok: true, value: normaliseTime(v.trim()) };
  };
  const o = has("opens_at") ? parse("opens_at") : { ok: true, value: normaliseTime(current.opens_at) };
  const c = has("closes_at") ? parse("closes_at") : { ok: true, value: normaliseTime(current.closes_at) };
  if (!o.ok) return { error: "opens_at must be a time like 09:30 (24-hour HH:MM) or null" };
  if (!c.ok) return { error: "closes_at must be a time like 22:00 (24-hour HH:MM) or null" };
  if ((o.value === null) !== (c.value === null)) return { error: "Set both opens_at and closes_at, or clear both (a kitchen with no hours is always open)" };
  if (o.value !== null && o.value === c.value) return { error: "opens_at and closes_at can't be the same time" };
  return { value: { opens_at: o.value, closes_at: c.value } };
}

/**
 * Adds the availability fields to a restaurant row: opens_at / closes_at ("HH:MM" or null), is_online (the kitchen's own switch),
 * is_open_now (inside the admin-set hours — the hours rule alone) and accepting_orders (both: what customers actually get).
 */
function presentHours(restaurant, now = new Date()) {
  return {
    ...restaurant, opens_at: normaliseTime(restaurant.opens_at), closes_at: normaliseTime(restaurant.closes_at),
    is_online: isOnline(restaurant), is_open_now: isWithinHours(restaurant, now), accepting_orders: isOpenNow(restaurant, now),
  };
}

/** The kitchen's current or upcoming temporary closure as { from, until, reason, active } (ISO), or null when none is pending. */
function presentClosure(restaurant, now = new Date()) {
  if (!restaurant.closed_until || new Date(restaurant.closed_until) <= now) return null;
  return {
    from: restaurant.closed_from ? new Date(restaurant.closed_from).toISOString() : null, until: new Date(restaurant.closed_until).toISOString(),
    reason: restaurant.closure_reason || null, active: isClosedByClosure(restaurant, now),
  };
}

module.exports = { toMinutes, normaliseTime, nowMinutesIst, hasHours, isOnline, isWithinHours, isClosedByClosure, isOpenNow, minutesUntilOpen, minutesUntilReopen, openStatus, presentClosure, friendlyTime, closedMessage, validateHoursPatch, presentHours };
