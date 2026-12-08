const db = require("../config/db");
const storage = require("../services/storage.service");
const { MediaError, head, storeVideo, storePhoto, sendError } = require("./appMedia.controller");

/**
 * Home hero banners (2026-12-08, client request). Full-width slides at the top of the Customer app's Home (videos or photos), replacing
 * the automatic coupon/category banner. Each slide: a tap action (none / a category / a dish / the Offers tab), an on/off switch and an
 * optional start/end time. Admin reads: every role; writes: super_admin + ops (routes). The customer read is public and only lists
 * slides that are switched on, inside their window, and whose category / dish target is still shown to customers.
 */
const MAX_BANNERS = 10;
const ACTIONS = ["none", "category", "item", "offers"];
const PUBLIC_CACHE = "public, max-age=60";

const iso = (v) => (v ? new Date(v).toISOString() : null);

/** 'off' (switched off) | 'scheduled' (not started) | 'ended' | 'live'. In JS on the driver's Date values, like app notices. */
function status(r, now = new Date()) {
  if (!r.is_active) return "off";
  if (r.starts_at && new Date(r.starts_at) > now) return "scheduled";
  if (r.ends_at && new Date(r.ends_at) <= now) return "ended";
  return "live";
}

const presentAdmin = (r) => ({
  id: r.id, kind: r.kind, url: r.url, poster_url: r.poster_url || null, size_bytes: r.size_bytes,
  action_type: r.action_type, action_target: r.action_target === null || r.action_target === undefined ? null : String(r.action_target),
  starts_at: iso(r.starts_at), ends_at: iso(r.ends_at), is_active: Boolean(r.is_active), status: status(r), sort_order: r.sort_order,
  created_at: iso(r.created_at), updated_at: iso(r.updated_at), updated_by_admin_id: r.updated_by_admin_id,
});

const allBanners = () => db("home_banners").orderBy([{ column: "sort_order" }, { column: "id" }]);

/** Is a tap target still something a customer can open? Categories: active. Dishes: active and priced. */
async function targetShown(type, id) {
  if (type === "category") return Boolean(await db("categories").where({ id, is_active: true }).first("id"));
  if (type === "item") return Boolean(await db("items").where({ id, is_active: true, awaiting_price: false }).first("id"));
  return true;
}

function parseBool(v) {
  if (v === true || v === false) return v;
  if (v === 1 || v === "1" || v === "true") return true;
  if (v === 0 || v === "0" || v === "false") return false;
  return undefined;
}

function parseWhen(v, field) {
  if (v === null || v === "" || v === "null") return { value: null };
  const d = new Date(v);
  if (typeof v !== "string" || Number.isNaN(d.getTime())) return { error: `${field} must be an ISO date-time or empty` };
  return { value: d };
}

/**
 * Validates the editable fields present in `b` (multipart fields arrive as strings). `current` = the existing row on PATCH, null on
 * POST. Returns { fields } or throws MediaError 400 with a code.
 */
async function readFields(b, current) {
  const fields = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined;

  if (has("action_type") || has("action_target") || !current) {
    const type = has("action_type") ? String(b.action_type) : current ? current.action_type : "none";
    if (!ACTIONS.includes(type)) throw new MediaError(400, `action_type must be one of ${ACTIONS.join(", ")}`, "invalid_action");
    let target = null;
    if (type === "category" || type === "item") {
      const raw = has("action_target") ? b.action_target : current && current.action_type === type ? current.action_target : null;
      const id = Number(raw);
      if (raw === null || raw === "" || !Number.isInteger(id) || id <= 0) throw new MediaError(400, `action_target must be the ${type === "item" ? "dish" : "category"} id`, "invalid_target");
      if (!(await targetShown(type, id))) throw new MediaError(400, `That ${type === "item" ? "dish" : "category"} doesn't exist or isn't shown to customers`, "target_not_found");
      target = id;
    }
    fields.action_type = type;
    fields.action_target = target;
  }
  for (const k of ["starts_at", "ends_at"]) {
    if (has(k)) {
      const w = parseWhen(b[k], k);
      if (w.error) throw new MediaError(400, w.error, "invalid_date");
      fields[k] = w.value;
    }
  }
  const starts = "starts_at" in fields ? fields.starts_at : current ? current.starts_at : null;
  const ends = "ends_at" in fields ? fields.ends_at : current ? current.ends_at : null;
  if (starts && ends && new Date(ends) <= new Date(starts)) throw new MediaError(400, "ends_at must be after starts_at", "invalid_date");
  if (has("is_active")) {
    const v = parseBool(b.is_active);
    if (v === undefined) throw new MediaError(400, "is_active must be true or false", "invalid_active");
    fields.is_active = v;
  }
  return fields;
}

/** Stores the uploaded `file` (+ optional `poster` for a video). Returns the row's media fields; pushes stored keys into `stored`. */
async function storeFile(req, stored) {
  const first = await head(req.mediaFile.path);
  if (storage.detectVideoType(first) === "mp4") {
    const video = await storeVideo(req.mediaFile, req);
    stored.push(video.key);
    const poster = req.posterFile ? await storePhoto(req.posterFile, req, { label: "poster" }) : null;
    if (poster) stored.push(poster.key);
    return { kind: "video", url: video.url, storage_key: video.key, poster_url: poster ? poster.url : null, poster_key: poster ? poster.key : null, size_bytes: video.size };
  }
  if (storage.detectImageType(first)) {
    const photo = await storePhoto(req.mediaFile, req, { label: "photo" });
    stored.push(photo.key);
    return { kind: "photo", url: photo.url, storage_key: photo.key, poster_url: null, poster_key: null, size_bytes: photo.size };
  }
  throw new MediaError(400, "Send an MP4 video or a JPEG, PNG or WebP photo", "unsupported_file");
}

/** GET /home-banners (public) — the live slides, in order. */
async function listPublic(req, res) {
  const now = new Date();
  const rows = (await allBanners()).filter((r) => status(r, now) === "live");
  const out = [];
  for (const r of rows) {
    if ((r.action_type === "category" || r.action_type === "item") && !(await targetShown(r.action_type, r.action_target))) continue;
    // category_id: the category to open — the dish's own category for an item (the app opens a dish through its category), the
    // target itself for a category, null otherwise.
    let categoryId = null;
    if (r.action_type === "category") categoryId = String(r.action_target);
    if (r.action_type === "item") categoryId = String((await db("items").where({ id: r.action_target }).first("category_id")).category_id);
    out.push({ id: r.id, kind: r.kind, url: r.url, poster_url: r.poster_url || null, action: { type: r.action_type, target: r.action_target === null ? null : String(r.action_target), category_id: categoryId } });
  }
  res.set("Cache-Control", PUBLIC_CACHE);
  res.json({ banners: out });
}

/** GET /admin/home-banners — every slide with its status. */
async function listAdmin(req, res) {
  res.json({ banners: (await allBanners()).map(presentAdmin) });
}

/** POST /admin/home-banners — multipart `file` (+ `poster`) and fields action_type, action_target, starts_at, ends_at, is_active. */
async function create(req, res) {
  if (!req.mediaFile) return res.status(400).json({ error: "A file is required (multipart/form-data, field name 'file')" });
  const { n } = await db("home_banners").count({ n: "*" }).first();
  if (Number(n) >= MAX_BANNERS) return res.status(409).json({ error: `At most ${MAX_BANNERS} banners. Delete one first.`, code: "banner_limit" });
  const stored = [];
  try {
    const fields = await readFields(req.body || {}, null);
    const media = await storeFile(req, stored);
    const { max } = await db("home_banners").max({ max: "sort_order" }).first();
    const [id] = await db("home_banners").insert({ ...media, ...fields, sort_order: max === null ? 0 : Number(max) + 1, updated_by_admin_id: req.auth.id });
    stored.length = 0;
    res.status(201).json({ banner: presentAdmin(await db("home_banners").where({ id }).first()) });
  } catch (err) {
    for (const k of stored) storage.deletePublicMedia(k);
    return sendError(res, err);
  }
}

/**
 * PATCH /admin/home-banners/:id — JSON or multipart. Any of action_type, action_target, starts_at, ends_at (empty = clear), is_active;
 * a new `file` replaces the slide's file (and poster); a `poster` alone replaces a video's poster.
 */
async function update(req, res) {
  const id = Number(req.params.id);
  const current = Number.isInteger(id) && id > 0 ? await db("home_banners").where({ id }).first() : null;
  if (!current) return res.status(404).json({ error: "Banner not found" });
  const stored = [];
  try {
    const fields = await readFields(req.body || {}, current);
    let media = {};
    const oldKeys = [];
    if (req.mediaFile) {
      media = await storeFile(req, stored);
      oldKeys.push(current.storage_key, current.poster_key);
    } else if (req.posterFile) {
      if (current.kind !== "video") throw new MediaError(400, "Only a video banner has a poster", "poster_not_allowed");
      const poster = await storePhoto(req.posterFile, req, { label: "poster" });
      stored.push(poster.key);
      media = { poster_url: poster.url, poster_key: poster.key };
      oldKeys.push(current.poster_key);
    }
    if (!Object.keys(fields).length && !Object.keys(media).length) return res.status(400).json({ error: "Nothing to change" });
    await db("home_banners").where({ id }).update({ ...fields, ...media, updated_by_admin_id: req.auth.id, updated_at: db.fn.now() });
    stored.length = 0;
    for (const k of oldKeys) storage.deletePublicMedia(k);
    res.json({ banner: presentAdmin(await db("home_banners").where({ id }).first()) });
  } catch (err) {
    for (const k of stored) storage.deletePublicMedia(k);
    return sendError(res, err);
  }
}

/** PUT /admin/home-banners/order — { ids: [every banner id, once each, in the new order] } */
async function reorder(req, res) {
  const ids = req.body && req.body.ids;
  const current = (await allBanners()).map((r) => r.id);
  const valid = Array.isArray(ids) && ids.length === current.length && ids.every((x) => Number.isInteger(x)) && new Set(ids).size === ids.length && ids.every((x) => current.includes(x));
  if (!valid) return res.status(400).json({ error: "ids must list every banner exactly once", code: "ids_mismatch" });
  await db.transaction(async (trx) => {
    for (let i = 0; i < ids.length; i++) await trx("home_banners").where({ id: ids[i] }).update({ sort_order: i });
  });
  res.json({ banners: (await allBanners()).map(presentAdmin) });
}

/** DELETE /admin/home-banners/:id — removes the slide and (best effort) its files. */
async function remove(req, res) {
  const id = Number(req.params.id);
  const row = Number.isInteger(id) && id > 0 ? await db("home_banners").where({ id }).first() : null;
  if (!row) return res.status(404).json({ error: "Banner not found" });
  await db("home_banners").where({ id }).delete();
  storage.deletePublicMedia(row.storage_key);
  storage.deletePublicMedia(row.poster_key);
  res.json({ deleted: true });
}

module.exports = { MAX_BANNERS, status, listPublic, listAdmin, create, update, reorder, remove };
