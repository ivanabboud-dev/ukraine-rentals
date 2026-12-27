// Distance from a listing to the nearest danger line.
// Danger lines are: territory DeepState marks as occupied or of unknown status
// (the grey zone), occupied Crimea and the pre-2022 occupied parts of Donetsk and
// Luhansk, plus the land border with Russia.

const KM_PER_DEG_LAT = 110.574;
const kmPerDegLon = (lat) => 111.32 * Math.cos((lat * Math.PI) / 180);
const CELL = 0.25; // grid cell size in degrees
const key = (x, y) => x * 100000 + y;

const THREAT_NAME = /status\.occupied|status\.unknown|territories\.ordlo|territories\.crimea|territories\.tuzla/;

/** Picks the threat polygons out of a DeepState map snapshot. */
export function parseDeepState(json) {
  const features = json?.map?.features;
  if (!Array.isArray(features)) return [];
  const polygons = [];
  for (const feature of features) {
    const name = feature?.properties?.name || '';
    if (!THREAT_NAME.test(name)) continue;
    const geometry = feature.geometry;
    if (!geometry) continue;
    const parts =
      geometry.type === 'Polygon'
        ? [geometry.coordinates]
        : geometry.type === 'MultiPolygon'
          ? geometry.coordinates
          : [];
    let kind = 'occupied';
    if (name.includes('status.unknown')) kind = 'unknown';
    else if (name.includes('territories.crimea')) kind = 'crimea';
    else if (name.includes('territories.ordlo')) kind = 'ordlo';
    else if (name.includes('territories.tuzla')) kind = 'tuzla';
    for (const part of parts) {
      const rings = part
        .map((ring) => ring.map((c) => [Number(c[0]), Number(c[1])]).filter((c) => Number.isFinite(c[0]) && Number.isFinite(c[1])))
        .filter((ring) => ring.length >= 4);
      if (!rings.length) continue;
      polygons.push({ kind, rings, bbox: bboxOf(rings[0]) });
    }
  }
  return polygons;
}

/**
 * The frontline filter must never run on broken data. A usable snapshot has Crimea,
 * the old occupied Donbas area, several currently occupied areas and a lot of detail.
 */
export function validateThreat(polygons) {
  const count = (kind) => polygons.filter((p) => p.kind === kind).length;
  const vertices = polygons.reduce((sum, p) => sum + p.rings.reduce((n, r) => n + r.length, 0), 0);
  const problems = [];
  if (count('crimea') < 1) problems.push('no Crimea polygon');
  if (count('ordlo') < 1) problems.push('no occupied Donbas polygon');
  if (count('occupied') < 3) problems.push('fewer than 3 occupied areas');
  if (vertices < 2000) problems.push(`only ${vertices} points`);
  return { ok: problems.length === 0, problems, vertices, polygons: polygons.length };
}

function bboxOf(ring) {
  let minX = 180, minY = 90, maxX = -180, maxY = -90;
  for (const [x, y] of ring) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

/** Builds a grid index over every polygon edge and every border segment. */
export function buildThreatIndex(polygons, borderLines) {
  const flat = [];
  for (const polygon of polygons) {
    for (const ring of polygon.rings) {
      for (let i = 0; i < ring.length - 1; i++) flat.push(ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1]);
    }
  }
  for (const line of borderLines) {
    for (let i = 0; i < line.length - 1; i++) flat.push(line[i][0], line[i][1], line[i + 1][0], line[i + 1][1]);
  }
  const segments = new Float64Array(flat);
  const grid = new Map();
  for (let i = 0; i < segments.length; i += 4) {
    const x0 = Math.floor(Math.min(segments[i], segments[i + 2]) / CELL);
    const x1 = Math.floor(Math.max(segments[i], segments[i + 2]) / CELL);
    const y0 = Math.floor(Math.min(segments[i + 1], segments[i + 3]) / CELL);
    const y1 = Math.floor(Math.max(segments[i + 1], segments[i + 3]) / CELL);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const k = key(x, y);
        let bucket = grid.get(k);
        if (!bucket) {
          bucket = [];
          grid.set(k, bucket);
        }
        bucket.push(i);
      }
    }
  }
  return { segments, grid, polygons };
}

function pointInRings(lon, lat, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1];
      const xj = ring[j][0], yj = ring[j][1];
      if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/**
 * Kilometres from a point to the nearest danger line. 0 means the point is inside
 * occupied territory. Anything farther than maxKm comes back as maxKm.
 */
export function distanceKm(index, lon, lat, maxKm = 400) {
  for (const polygon of index.polygons) {
    const b = polygon.bbox;
    if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
    if (pointInRings(lon, lat, polygon.rings)) return 0;
  }
  const kx = kmPerDegLon(lat);
  const ky = KM_PER_DEG_LAT;
  const cellKm = Math.min(CELL * kx, CELL * ky);
  const maxRing = Math.ceil(maxKm / cellKm) + 1;
  const cx = Math.floor(lon / CELL);
  const cy = Math.floor(lat / CELL);
  const s = index.segments;
  let best = Infinity;
  for (let r = 0; r <= maxRing; r++) {
    // Every segment in ring r is at least (r - 1) cells away, so stop once nothing closer can exist.
    if (best <= (r - 1) * cellKm) break;
    for (let x = cx - r; x <= cx + r; x++) {
      for (let y = cy - r; y <= cy + r; y++) {
        if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== r) continue;
        const bucket = index.grid.get(key(x, y));
        if (!bucket) continue;
        for (const i of bucket) {
          const ax = (s[i] - lon) * kx;
          const ay = (s[i + 1] - lat) * ky;
          const bx = (s[i + 2] - lon) * kx;
          const by = (s[i + 3] - lat) * ky;
          const dx = bx - ax;
          const dy = by - ay;
          const len2 = dx * dx + dy * dy;
          let t = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
          const px = ax + t * dx;
          const py = ay + t * dy;
          const d = Math.sqrt(px * px + py * py);
          if (d < best) best = d;
        }
      }
    }
  }
  return Math.min(best, maxKm);
}
