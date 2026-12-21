/**
 * Pure geometry for the map tab: validation of rings, WGS84 metres per
 * degree (the same formula as `@voltra/layout-model`), local-metre
 * projection, inward offset and point-in-polygon tests.
 */

export type LngLat = [number, number];
export type XY = [number, number];

const WGS84_A = 6_378_137;
const WGS84_F = 1 / 298.257_223_563;
const E2 = WGS84_F * (2 - WGS84_F);
const EARTH_MEAN_RADIUS_KM = 6_371.0088;
export const RAD_PER_DEG = Math.PI / 180;

export function haversineKm(a: LngLat, b: LngLat): number {
  const dLat = (b[1] - a[1]) * RAD_PER_DEG;
  const dLng = (b[0] - a[0]) * RAD_PER_DEG;
  const lat1 = a[1] * RAD_PER_DEG;
  const lat2 = b[1] * RAD_PER_DEG;
  const sLat = Math.sin(dLat / 2);
  const sLng = Math.sin(dLng / 2);
  const h = sLat * sLat + Math.cos(lat1) * Math.cos(lat2) * sLng * sLng;
  return 2 * EARTH_MEAN_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function metresPerDegree(latDeg: number): { north: number; east: number } {
  const lat = latDeg * RAD_PER_DEG;
  const s = Math.sin(lat);
  const w = Math.sqrt(1 - E2 * s * s);
  return {
    north: ((WGS84_A * (1 - E2)) / (w * w * w)) * RAD_PER_DEG,
    east: (WGS84_A / w) * Math.cos(lat) * RAD_PER_DEG,
  };
}

export interface RingProblem {
  code: "too_few_vertices" | "not_finite" | "out_of_range" | "degenerate_area" | "self_intersecting" | "duplicate_vertex";
  message: string;
  index?: number;
}

export function validateRing(ring: unknown, label = "ring"): { ring: LngLat[]; problems: RingProblem[] } {
  const problems: RingProblem[] = [];
  if (!Array.isArray(ring)) return { ring: [], problems: [{ code: "too_few_vertices", message: `${label} must be an array of [lng, lat] pairs` }] };
  const pts: LngLat[] = [];
  ring.forEach((p, i) => {
    if (!Array.isArray(p) || p.length < 2 || typeof p[0] !== "number" || typeof p[1] !== "number" || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) {
      problems.push({ code: "not_finite", message: `${label}[${i}] must be a finite [lng, lat] pair`, index: i });
      return;
    }
    const [lng, lat] = p as [number, number];
    if (lng < -180 || lng > 180 || lat < -90 || lat > 90) problems.push({ code: "out_of_range", message: `${label}[${i}] is outside lng [-180,180] / lat [-90,90]`, index: i });
    pts.push([lng, lat]);
  });
  if (problems.length > 0) return { ring: pts, problems };

  if (pts.length >= 2) {
    const [f, l] = [pts[0]!, pts[pts.length - 1]!];
    if (f[0] === l[0] && f[1] === l[1]) pts.pop();
  }
  if (pts.length < 3) {
    problems.push({ code: "too_few_vertices", message: `${label} needs at least 3 distinct vertices (got ${pts.length})` });
    return { ring: pts, problems };
  }
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    if (a[0] === b[0] && a[1] === b[1]) problems.push({ code: "duplicate_vertex", message: `${label}[${i}] repeats the next vertex`, index: i });
  }
  if (problems.length > 0) return { ring: pts, problems };

  const lat0 = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const local = toLocalMetres(pts, [pts[0]![0], lat0]);
  if (Math.abs(signedArea(local)) < 0.5) problems.push({ code: "degenerate_area", message: `${label} encloses less than 0.5 m²` });
  if (selfIntersects(local)) problems.push({ code: "self_intersecting", message: `${label} crosses itself` });
  return { ring: pts, problems };
}

export function toLocalMetres(ring: LngLat[], origin: LngLat): XY[] {
  const m = metresPerDegree(origin[1]);
  return ring.map(([lng, lat]) => [(lng - origin[0]) * m.east, (lat - origin[1]) * m.north]);
}

export function fromLocalMetres(ring: XY[], origin: LngLat): LngLat[] {
  const m = metresPerDegree(origin[1]);
  return ring.map(([x, y]) => [origin[0] + x / m.east, origin[1] + y / m.north]);
}

export function signedArea(ring: XY[]): number {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i]!;
    const [x2, y2] = ring[(i + 1) % ring.length]!;
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}

export function centroid(ring: LngLat[]): LngLat {
  const n = ring.length;
  return [ring.reduce((s, p) => s + p[0], 0) / n, ring.reduce((s, p) => s + p[1], 0) / n];
}

export function areaSqM(ring: LngLat[]): number {
  if (ring.length < 3) return 0;
  const c = centroid(ring);
  return Math.abs(signedArea(toLocalMetres(ring, c)));
}

function segmentsIntersect(p1: XY, p2: XY, p3: XY, p4: XY): boolean {
  const d = (a: XY, b: XY, c: XY): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const d1 = d(p3, p4, p1);
  const d2 = d(p3, p4, p2);
  const d3 = d(p1, p2, p3);
  const d4 = d(p1, p2, p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

export function selfIntersects(ring: XY[]): boolean {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsIntersect(ring[i]!, ring[(i + 1) % n]!, ring[j]!, ring[(j + 1) % n]!)) return true;
    }
  }
  return false;
}

export function pointInRing(pt: XY, ring: XY[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    const intersect = yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

// LayoutModel 5101d90b77: use distances in metres for edge tolerance.
export const EPS = 1e-6;

function distanceToEdge(p: XY, a: XY, b: XY): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

export function pointInsideOrOn(pt: XY, ring: XY[]): boolean {
  return pointInRing(pt, ring) || ring.some((a, i) => distanceToEdge(pt, a, ring[(i + 1) % ring.length]!) <= EPS);
}

/** Intersect adjacent inward offset lines, then verify clearance against every original edge. */
export function shrinkPolygon(ring: XY[], d: number): XY[] {
  if (d <= 0 || ring.length < 3) return ring.slice();
  const ccw = signedArea(ring) < 0 ? ring.slice().reverse() : ring;
  const edges: [number, number, number, number][] = [];
  for (const [i, a] of ccw.entries()) {
    const b = ccw[(i + 1) % ccw.length]!;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.sqrt(dx * dx + dy * dy);
    if (!len) continue;
    const x = -dy / len * d, y = dx / len * d;
    edges.push([a[0] + x, a[1] + y, b[0] + x, b[1] + y]);
  }
  const out: XY[] = [];
  for (const [i, [x1, y1, x2, y2]] of edges.entries()) {
    const [x3, y3, x4, y4] = edges[(i + 1) % edges.length]!;
    const denom = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
    if (Math.abs(denom) < 1e-12) continue;
    const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / denom;
    out.push([x1 + t * (x2 - x1), y1 + t * (y2 - y1)]);
  }
  if (out.length < 3 || Math.abs(signedArea(out)) <= EPS * EPS) return [];
  for (const p of out) {
    if (!pointInRing(p, ccw) || ccw.some((a, i) => distanceToEdge(p, a, ccw[(i + 1) % ccw.length]!) + EPS < d)) return [];
  }
  return out;
}

export function rotate(pt: XY, about: XY, rad: number): XY {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dx = pt[0] - about[0];
  const dy = pt[1] - about[1];
  return [about[0] + dx * c - dy * s, about[1] + dx * s + dy * c];
}

export function bbox(ring: XY[]): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [x, y] of ring) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { minX, minY, maxX, maxY };
}
