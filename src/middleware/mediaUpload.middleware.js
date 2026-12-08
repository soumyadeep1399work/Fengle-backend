const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");

// Customer-app media uploads (making-of video, dish slideshow). Videos are big (up to 30 MB), so they are written to a temp directory on
// the DISK, never held in memory and never put in /tmp (on the EC2 server /tmp is RAM-backed and the box has 1 GB). The temp files are
// always removed when the response ends, whatever happened.
const TMP_DIR = path.join(__dirname, "../../tmp-uploads");
fs.mkdirSync(TMP_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, TMP_DIR),
  filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.part`), // the client's file name is never used
});

function cleanup(req) {
  const files = Object.values(req.files || {}).flat();
  for (const f of files) fs.promises.unlink(f.path).catch(() => {});
}

/**
 * mediaUpload({ field, maxBytes }) parses multipart with one `field` file and an optional `poster` image. `maxBytes` bounds every
 * file (the poster's own, smaller, limit is checked by the controller). Errors: 413 { code: "file_too_large" }, 400 for anything
 * else multer refuses (wrong field, more than one file).
 */
function mediaUpload({ field, maxBytes }) {
  const upload = multer({ storage, limits: { fileSize: maxBytes, files: 2, fields: 5 } })
    .fields([{ name: field, maxCount: 1 }, { name: "poster", maxCount: 1 }]);
  return (req, res, next) => {
    let cleaned = false;
    const done = () => { if (!cleaned) { cleaned = true; cleanup(req); } };
    res.on("finish", done);
    res.on("close", done);
    upload(req, res, (err) => {
      if (!err) {
        req.mediaFile = req.files && req.files[field] ? req.files[field][0] : null;
        req.posterFile = req.files && req.files.poster ? req.files.poster[0] : null;
        return next();
      }
      done();
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ error: `The file is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB)`, code: "file_too_large" });
      }
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ error: `Send one file in the '${field}' field (and optionally one image in 'poster')` });
      }
      return next(err);
    });
  };
}

module.exports = { mediaUpload, TMP_DIR };
