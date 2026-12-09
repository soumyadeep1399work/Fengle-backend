const staffService = require("../services/restaurantStaff.service");

// The owner's staff management (Business app). The route gate (permission "staff") is the owner only.
function respondError(res, err) {
  if (err instanceof staffService.StaffError) return res.status(err.status).json({ error: err.message, code: err.code });
  throw err;
}

/** GET /restaurants/me/staff -> { staff: [owner row first, then staff], limit, count } */
async function list(req, res) {
  res.json(await staffService.list(req.auth.id));
}

/** POST /restaurants/me/staff { name, phone, role: manager|kitchen|orders, active? } -> 201 { staff } */
async function create(req, res) {
  try {
    res.status(201).json({ staff: await staffService.create(req.auth.id, req.body) });
  } catch (err) { return respondError(res, err); }
}

/** PATCH /restaurants/me/staff/:id { name?, role?, active? } -> { staff }. active:false = can't log in, their session ends at once. */
async function update(req, res) {
  try {
    res.json({ staff: await staffService.update(req.auth.id, req.params.id, req.body) });
  } catch (err) { return respondError(res, err); }
}

/** DELETE /restaurants/me/staff/:id -> 200 { message }. Removes the person for good (their phone is free again). */
async function remove(req, res) {
  try {
    await staffService.remove(req.auth.id, req.params.id);
    res.json({ message: "Staff member removed" });
  } catch (err) { return respondError(res, err); }
}

module.exports = { list, create, update, remove };
