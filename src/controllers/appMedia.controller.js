const fs = require("fs");
const db = require("../config/db");
const storage = require("../services/storage.service");
const { toWebp } = require("../services/imageProcess.service");

/**
 * Customer-app media (2026-12-08, client request). Two things, both in the PUBLIC bucket, each upload under a new key:
 *  - the "making of your food" video: ONE for every order, shown while an order is being prepared (app_media slot 'making_video');
 *  - a slideshow of videos and photos per dish (item_media, max 8), shown above the dish's description.
 * Admin writes: super_admin + ops (routes). Customer reads are public and carry no kitchen identity: dishes are shared catalog rows.
 * Videos are stored as sent (mp4 only; no transcoding on this server); photos and posters go through the WebP pipeline.
 */
const MAKING_SLOT = "making_video";
const MAKING_VIDEO_MAX_BYTES = 30 * 1024 * 1024;
const ITEM_FILE_MAX_BYTES = 15 * 1024 * 1024; // the multer limit for /admin/items/:id/media (a video; photos have their own below)
const PHOTO_MAX_BYTES = 5 * 1024 * 1024; // same as POST /uploads/image
const MAX_ITEM_MEDIA = 8;
const PUBLIC_CACHE = "public, max-age=300"; // the app caches the files themselves; the list may change, so only 5 minutes here

class MediaError extends Error {
  constructor(status, error, code) { super(error); this.status = status; this.code = code; }
}

const iso = (v) => (v ? new Date(v).toISOString() : null);

async function head(filePath, n = 16) {
  const fh = await fs.promises.open(filePath, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Absolute URL for what storage.savePublicMedia returned (disk mode in dev builds it from PUBLIC_BASE_URL or the request's host). */
function urlOf(saved, req) {
  if (saved.url) return saved.url;
  const base = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
  return `${base}${saved.publicPath}`;
}

/** An uploaded image file -> WebP in the public bucket. `large` keeps a full-screen size. Returns { key, url }. */
async function storePhoto(file, req, { large = true, label = "image" } = {}) {
  if (file.size > PHOTO_MAX_BYTES) throw new MediaError(413, `The ${label} is too large (max ${PHOTO_MAX_BYTES / (1024 * 1024)} MB)`, "file_too_large");
  if (!storage.detectImageType(await head(file.path))) throw new MediaError(400, `The ${label} must be a JPEG, PNG or WebP image`, "not_an_image");
  let webp;
  try {
    webp = await toWebp(await fs.promises.readFile(file.path), { large });
  } catch {
    throw new MediaError(400, `That ${label} could not be read. Try a different picture.`, "not_an_image");
  }
  const saved = await storage.savePublicMedia(webp, "webp");
  return { key: saved.key, url: urlOf(saved, req), size: webp.length };
}

/** An uploaded mp4 -> the public bucket, streamed from the temp file. */
async function storeVideo(file, req) {
  if (storage.detectVideoType(await head(file.path)) !== "mp4") throw new MediaError(400, "The video must be an MP4 file", "not_mp4");
  const saved = await storage.savePublicMedia(file.path, "mp4");
  return { key: saved.key, url: urlOf(saved, req), size: file.size };
}

function sendError(res, err) {
  if (err instanceof MediaError) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  throw err;
}

// ---------------------------------------------------------------- making-of video

const presentMakingAdmin = (r) => (r ? { url: r.url, poster_url: r.poster_url || null, size_bytes: r.size_bytes, updated_at: iso(r.updated_at), updated_by_admin_id: r.updated_by_admin_id } : null);
const presentMakingPublic = (r) => (r ? { url: r.url, poster_url: r.poster_url || null, updated_at: iso(r.updated_at) } : null);

/** GET /app-media/making-video (public) */
async function getMakingVideoPublic(req, res) {
  const row = await db("app_media").where({ slot: MAKING_SLOT }).first();
  res.set("Cache-Control", PUBLIC_CACHE);
  res.json({ video: presentMakingPublic(row) });
}

/** GET /admin/app-media/making-video */
async function getMakingVideoAdmin(req, res) {
  res.json({ video: presentMakingAdmin(await db("app_media").where({ slot: MAKING_SLOT }).first()) });
}

/** POST /admin/app-media/making-video — multipart `video` (mp4, max 30 MB) + optional `poster` image. Replaces the current one. */
async function setMakingVideo(req, res) {
  if (!req.mediaFile) return res.status(400).json({ error: "A video file is required (multipart/form-data, field name 'video')" });
  const stored = [];
  try {
    const video = await storeVideo(req.mediaFile, req);
    stored.push(video.key);
    const poster = req.posterFile ? await storePhoto(req.posterFile, req, { label: "poster" }) : null;
    if (poster) stored.push(poster.key);

    const old = await db("app_media").where({ slot: MAKING_SLOT }).first();
    const fields = { url: video.url, storage_key: video.key, poster_url: poster ? poster.url : null, poster_key: poster ? poster.key : null, size_bytes: video.size, updated_by_admin_id: req.auth.id, updated_at: db.fn.now() };
    if (old) await db("app_media").where({ id: old.id }).update(fields);
    else await db("app_media").insert({ slot: MAKING_SLOT, ...fields });
    stored.length = 0;
    if (old) { storage.deletePublicMedia(old.storage_key); storage.deletePublicMedia(old.poster_key); }

    res.status(201).json({ video: presentMakingAdmin(await db("app_media").where({ slot: MAKING_SLOT }).first()) });
  } catch (err) {
    for (const k of stored) storage.deletePublicMedia(k); // nothing points at them
    return sendError(res, err);
  }
}

/** DELETE /admin/app-media/making-video — the app then shows its drawn animation instead. Idempotent. */
async function deleteMakingVideo(req, res) {
  const old = await db("app_media").where({ slot: MAKING_SLOT }).first();
  if (old) {
    await db("app_media").where({ id: old.id }).delete();
    storage.deletePublicMedia(old.storage_key);
    storage.deletePublicMedia(old.poster_key);
  }
  res.json({ video: null });
}

// ---------------------------------------------------------------- dish slideshow

const presentItemAdmin = (r) => ({ id: r.id, item_id: r.item_id, kind: r.kind, url: r.url, poster_url: r.poster_url || null, size_bytes: r.size_bytes, sort_order: r.sort_order, created_at: iso(r.created_at) });
const presentItemPublic = (r) => ({ id: r.id, kind: r.kind, url: r.url, poster_url: r.poster_url || null });
const mediaOf = (itemId) => db("item_media").where({ item_id: itemId }).orderBy([{ column: "sort_order" }, { column: "id" }]);

function itemIdParam(req) {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** GET /admin/items/:id/media */
async function listItemMediaAdmin(req, res) {
  const id = itemIdParam(req);
  if (!id || !(await db("items").where({ id }).first("id"))) return res.status(404).json({ error: "Dish not found" });
  res.json({ media: (await mediaOf(id)).map(presentItemAdmin) });
}

/** POST /admin/items/:id/media — multipart `file`: an mp4 (max 15 MB, optional `poster` image) or a photo (max 5 MB, made WebP). */
async function addItemMedia(req, res) {
  const id = itemIdParam(req);
  if (!id || !(await db("items").where({ id }).first("id"))) return res.status(404).json({ error: "Dish not found" });
  if (!req.mediaFile) return res.status(400).json({ error: "A file is required (multipart/form-data, field name 'file')" });
  const { n } = await db("item_media").where({ item_id: id }).count({ n: "*" }).first();
  if (Number(n) >= MAX_ITEM_MEDIA) return res.status(409).json({ error: `A dish can have at most ${MAX_ITEM_MEDIA} videos and photos. Delete one first.`, code: "media_limit" });

  const stored = [];
  try {
    const first = await head(req.mediaFile.path);
    let row;
    if (storage.detectVideoType(first) === "mp4") {
      const video = await storeVideo(req.mediaFile, req);
      stored.push(video.key);
      const poster = req.posterFile ? await storePhoto(req.posterFile, req, { label: "poster" }) : null;
      if (poster) stored.push(poster.key);
      row = { kind: "video", url: video.url, storage_key: video.key, poster_url: poster ? poster.url : null, poster_key: poster ? poster.key : null, size_bytes: video.size };
    } else if (storage.detectImageType(first)) {
      const photo = await storePhoto(req.mediaFile, req, { label: "photo" });
      stored.push(photo.key);
      row = { kind: "photo", url: photo.url, storage_key: photo.key, size_bytes: photo.size };
    } else {
      throw new MediaError(400, "Send an MP4 video or a JPEG, PNG or WebP photo", "unsupported_file");
    }
    const { max } = await db("item_media").where({ item_id: id }).max({ max: "sort_order" }).first();
    const [mediaId] = await db("item_media").insert({ item_id: id, ...row, sort_order: max === null ? 0 : Number(max) + 1, created_by_admin_id: req.auth.id });
    stored.length = 0;
    res.status(201).json({ media: presentItemAdmin(await db("item_media").where({ id: mediaId }).first()) });
  } catch (err) {
    for (const k of stored) storage.deletePublicMedia(k);
    return sendError(res, err);
  }
}

/** PUT /admin/items/:id/media/order — { ids: [every media id of this dish, in the new order] } */
async function reorderItemMedia(req, res) {
  const id = itemIdParam(req);
  if (!id || !(await db("items").where({ id }).first("id"))) return res.status(404).json({ error: "Dish not found" });
  const ids = req.body && req.body.ids;
  const current = (await mediaOf(id)).map((r) => r.id);
  const valid = Array.isArray(ids) && ids.length === current.length && ids.every((x) => Number.isInteger(x)) && new Set(ids).size === ids.length && ids.every((x) => current.includes(x));
  if (!valid) return res.status(400).json({ error: "ids must list every video and photo of this dish exactly once", code: "ids_mismatch" });
  await db.transaction(async (trx) => {
    for (let i = 0; i < ids.length; i++) await trx("item_media").where({ id: ids[i], item_id: id }).update({ sort_order: i });
  });
  res.json({ media: (await mediaOf(id)).map(presentItemAdmin) });
}

/** DELETE /admin/items/:id/media/:mediaId — removes the row and (best effort) the file(s) from the bucket. */
async function deleteItemMedia(req, res) {
  const id = itemIdParam(req);
  const mediaId = Number(req.params.mediaId);
  const row = id && Number.isInteger(mediaId) ? await db("item_media").where({ id: mediaId, item_id: id }).first() : null;
  if (!row) return res.status(404).json({ error: "Not found" });
  await db("item_media").where({ id: row.id }).delete();
  storage.deletePublicMedia(row.storage_key);
  storage.deletePublicMedia(row.poster_key);
  res.json({ deleted: true });
}

/**
 * GET /items/:id/media (public) — the dish's slideshow, in order. The same dish can exist as more than one items row (kitchens may have
 * created it twice in a category; the catalog shows one of them), so when this row has nothing, the slideshow of a same-named dish in the
 * same category is used. Hidden dishes (inactive, or still awaiting a price) are 404.
 */
async function listItemMediaPublic(req, res) {
  const id = itemIdParam(req);
  const item = id ? await db("items").where({ id }).first("id", "category_id", "name", "is_active", "awaiting_price") : null;
  if (!item || !item.is_active || item.awaiting_price) return res.status(404).json({ error: "Dish not found" });
  let rows = await mediaOf(id);
  if (!rows.length) {
    const sibling = await db("item_media as m").join("items as i", "i.id", "m.item_id")
      .where("i.category_id", item.category_id).whereRaw("LOWER(TRIM(i.name)) = ?", [String(item.name).trim().toLowerCase()]).andWhere("i.id", "!=", id)
      .min({ item_id: "m.item_id" }).first();
    if (sibling && sibling.item_id) rows = await mediaOf(sibling.item_id);
  }
  res.set("Cache-Control", PUBLIC_CACHE);
  res.json({ media: rows.map(presentItemPublic) });
}

module.exports = {
  MediaError, head, storeVideo, storePhoto, sendError, // shared with homeBanners.controller.js
  MAKING_VIDEO_MAX_BYTES, ITEM_FILE_MAX_BYTES, PHOTO_MAX_BYTES, MAX_ITEM_MEDIA,
  getMakingVideoPublic, getMakingVideoAdmin, setMakingVideo, deleteMakingVideo,
  listItemMediaAdmin, addItemMedia, reorderItemMedia, deleteItemMedia, listItemMediaPublic,
};
