/**
 * Google "encoded polyline" (precision 5) decoding and the two measurements live tracking needs: how far a position is from the line, and how
 * much of the line is still ahead of it. Distances use a local flat projection, which is accurate to well under a metre over a city trip.
 */
function decode(encoded) {
  const points = [];
  let index = 0, lat = 0, lng = 0;
  const next = () => {
    let result = 0, shift = 0, byte;
    do {
      if (index >= encoded.length) return null; // truncated input
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < encoded.length) {
    const dLat = next(), dLng = next();
    if (dLat === null || dLng === null) break;
    lat += dLat; lng += dLng;
    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return points;
}

const M_PER_DEG = 111320;
/** Metres east / north of `origin`. */
const project = (origin, p) => ({ x: (p.lng - origin.lng) * M_PER_DEG * Math.cos((origin.lat * Math.PI) / 180), y: (p.lat - origin.lat) * M_PER_DEG });
const hypot = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Where `pos` sits on the path: { off_m: distance from the line, remaining_m: line still ahead from the closest point, total_m }.
 * null for a path with fewer than two points.
 */
function locate(points, pos) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const xy = points.map((p) => project(pos, p)); // pos is the origin
  const me = { x: 0, y: 0 };
  const lengths = [];
  for (let i = 0; i + 1 < xy.length; i++) lengths.push(hypot(xy[i], xy[i + 1]));
  const total = lengths.reduce((s, l) => s + l, 0);
  let best = { off: Infinity, seg: 0, t: 0 };
  for (let i = 0; i + 1 < xy.length; i++) {
    const a = xy[i], b = xy[i + 1];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((me.x - a.x) * dx + (me.y - a.y) * dy) / len2));
    const off = hypot(me, { x: a.x + t * dx, y: a.y + t * dy });
    if (off < best.off) best = { off, seg: i, t };
  }
  const remaining = lengths[best.seg] * (1 - best.t) + lengths.slice(best.seg + 1).reduce((s, l) => s + l, 0);
  return { off_m: best.off, remaining_m: remaining, total_m: total };
}

module.exports = { decode, locate };
