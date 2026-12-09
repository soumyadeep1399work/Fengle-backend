const notifications = require("../services/restaurantNotifications.service");

/**
 * GET /restaurants/me/notifications?limit=&before= -> { notifications: [{ id, type, title, body, data, created_at, read_at }], unread_count,
 * next_before }. Newest first (limit 1-100, default 30); pass next_before as `before` for the next page. 30 days of history; a staff member
 * sees the pushes their role could have received. read_at is this person's own.
 */
async function list(req, res) {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
  const before = parseInt(req.query.before, 10) > 0 ? parseInt(req.query.before, 10) : null;
  res.json(await notifications.list(req.auth, { limit, before }));
}

/** POST /restaurants/me/notifications/read { ids?: number[] } -> { marked, unread_count }. No ids = mark everything as read. */
async function markRead(req, res) {
  const { ids } = req.body || {};
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 500 || !ids.every((i) => Number.isInteger(i) && i > 0))) {
    return res.status(400).json({ error: "ids must be a list of notification ids" });
  }
  const marked = await notifications.markRead(req.auth, ids === undefined ? null : ids);
  res.json({ marked, unread_count: (await notifications.list(req.auth, { limit: 1 })).unread_count });
}

module.exports = { list, markRead };
