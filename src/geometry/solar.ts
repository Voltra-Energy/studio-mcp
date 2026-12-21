/**
 * Solar array fill in pure TypeScript, following Studio's layout engine:
 * shrink the boundary by the setback, rotate it to the layout azimuth,
 * step a panel grid over its bounding box (column pitch = panel width +
 * 2 cm gap, row pitch = tilted panel depth + row spacing) and keep every
 * panel whose four corners lie inside the boundary and whose centre is not
 * in a keepout. kWdc is `modules * module watts / 1000`.
 */
import { EPS, RAD_PER_DEG, bbox, centroid, metresPerDegree, pointInRing, pointInsideOrOn, rotate, shrinkPolygon, signedArea, toLocalMetres, type LngLat, type XY } from "./polygon.js";

export const DEFAULT_MODULE = {
  moduleId: "solar-cs7l-620ms",
  moduleWattage: 620,
  moduleWidth: 1.303,
  moduleHeight: 2.384,
} as const;

export const PANEL_GAP_M = 0.02;
export const DEFAULT_ROW_SPACING_M = 2;
export const DEFAULT_SETBACK_M = 0.5;
export const DEFAULT_LATITUDE = 35;

export interface SolarArraySpec {
  ring: LngLat[];
  keepouts?: LngLat[][];
  placement?: "roof" | "ground" | "carport";
  moduleWattage?: number;
  moduleWidth?: number;
  moduleHeight?: number;
  orientation?: "portrait" | "landscape";
  tiltDeg?: number;
  azimuthDeg?: number;
  rowSpacing?: number;
  setbackM?: number;
  latitude?: number;
  parentFaceId?: string | undefined;
  layoutRotationDeg?: number;
  layoutAzimuthDeg?: number;
}

export interface SolarFillResult {
  moduleCount: number;
  totalCapacityKw: number;
  areaSqM: number;
  gcr: number;
  tiltDeg: number;
  azimuthDeg: number;
  rowSpacing: number;
  setbackM: number;
  rows: number;
  /** Panel centres as [lng, lat]. */
  panels: LngLat[];
}

export function arrayCapacityKw(moduleCount: number, moduleWattage: number): number {
  return (moduleCount * moduleWattage) / 1000;
}

export function defaultRacking(placement: SolarArraySpec["placement"], latitude = DEFAULT_LATITUDE): { tiltDeg: number; azimuthDeg: number } {
  if (placement === "carport") return { tiltDeg: 5, azimuthDeg: 180 };
  return { tiltDeg: Math.abs(latitude), azimuthDeg: 180 };
}

// Matches the candidate budget and gridCount in LayoutModel 5101d90b77.
export const MAX_SOLAR_GRID_CELLS = 250_000;

function gridCount(min: number, max: number, size: number, pitch: number): number {
  if (![min, max, pitch].every(Number.isFinite) || pitch <= 0 || min + pitch <= min || max + pitch <= max) return NaN;
  return Math.max(0, Math.floor((max - min - size + EPS) / pitch) + 1);
}

function bottomEdgeAngle(local: XY[]): number | undefined {
  let best: { y: number; length: number; angle: number } | undefined;
  for (const [i, a] of local.entries()) {
    const b = local[(i + 1) % local.length]!;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const length = Math.hypot(dx, dy);
    const y = (a[1] + b[1]) / 2;
    if (length < 0.001) continue;
    if (!best || y < best.y - 0.001 || (Math.abs(y - best.y) <= 0.001 && length > best.length)) {
      best = { y, length, angle: Math.atan2(dy, dx) / RAD_PER_DEG + 180 };
    }
  }
  return best?.angle;
}

export function fillSolarArray(spec: SolarArraySpec): SolarFillResult {
  const moduleWattage = spec.moduleWattage ?? DEFAULT_MODULE.moduleWattage;
  const moduleWidth = spec.moduleWidth ?? DEFAULT_MODULE.moduleWidth;
  const moduleHeight = spec.moduleHeight ?? DEFAULT_MODULE.moduleHeight;
  const orientation = spec.orientation ?? "portrait";
  const valid = ([lng, lat]: LngLat) => Number.isFinite(lng) && Math.abs(lng) <= 180 && Number.isFinite(lat) && Math.abs(lat) <= 90;
  if (spec.ring.length < 3 || !spec.ring.every(valid) || spec.keepouts?.some(k => !k.every(valid))) {
    throw new RangeError("Invalid solar layout bounds");
  }
  const origin = centroid(spec.ring);
  const latitude = spec.latitude ?? origin[1];
  const racking = defaultRacking(spec.placement, latitude);
  const tiltDeg = spec.tiltDeg ?? racking.tiltDeg;
  const azimuthDeg = spec.azimuthDeg ?? racking.azimuthDeg;
  const rowSpacing = spec.rowSpacing ?? DEFAULT_ROW_SPACING_M;
  const setbackM = spec.setbackM ?? DEFAULT_SETBACK_M;
  if (![moduleWidth, moduleHeight, moduleWattage, tiltDeg, rowSpacing, setbackM, azimuthDeg, spec.layoutRotationDeg ?? 0, spec.layoutAzimuthDeg ?? 0].every(Number.isFinite)
      || moduleWidth <= 0 || moduleHeight <= 0 || moduleWattage <= 0 || tiltDeg < 0 || tiltDeg > 90
      || rowSpacing < 0 || setbackM < 0 || (tiltDeg === 90 && rowSpacing === 0)) {
    throw new RangeError("Invalid solar module dimensions, angles or spacing");
  }
  const project = (ring: LngLat[]): XY[] => {
    const pts = toLocalMetres(ring, origin);
    const first = pts[0], last = pts.at(-1);
    if (first && last && Math.abs(first[0] - last[0]) < 0.001 && Math.abs(first[1] - last[1]) < 0.001) pts.pop();
    return pts;
  };
  const local = project(spec.ring);
  const area = Math.abs(signedArea(local));
  const shrunk = shrinkPolygon(local, setbackM);
  const base: SolarFillResult = { moduleCount: 0, totalCapacityKw: 0, areaSqM: area, gcr: 0, tiltDeg, azimuthDeg, rowSpacing, setbackM, rows: 0, panels: [] };
  if (shrunk.length < 3) return base;

  const cosTilt = Math.cos(tiltDeg * RAD_PER_DEG);
  const panelW = orientation === "landscape" ? moduleHeight : moduleWidth;
  const panelD = (orientation === "landscape" ? moduleWidth : moduleHeight) * cosTilt;
  const colPitch = panelW + PANEL_GAP_M;
  const rowPitch = panelD + rowSpacing;
  const faceAngle = spec.parentFaceId ? spec.layoutAzimuthDeg ?? bottomEdgeAngle(local) : undefined;
  const angle = (faceAngle === undefined ? azimuthDeg : faceAngle + (spec.layoutRotationDeg ?? 0)) % 360;
  const azimuthRad = ((angle < 0 ? angle + 360 : angle) - 180) * RAD_PER_DEG;

  const pivot: XY = [shrunk.reduce((s, p) => s + p[0], 0) / shrunk.length, shrunk.reduce((s, p) => s + p[1], 0) / shrunk.length];
  const toGrid = ([x, y]: XY) => rotate([x - pivot[0], y - pivot[1]], [0, 0], -azimuthRad);
  const rotated = shrunk.map(toGrid);
  const keepouts = (spec.keepouts ?? []).map(project).filter(k => k.length >= 3).map(k => k.map(toGrid));
  const box = bbox(rotated);

  const panels: XY[] = [];
  let rows = 0;
  const rowCount = gridCount(box.minY, box.maxY, panelD, rowPitch);
  const cols = gridCount(box.minX, box.maxX, panelW, colPitch);
  if (!Number.isSafeInteger(rowCount) || !Number.isSafeInteger(cols) || rowCount * cols > MAX_SOLAR_GRID_CELLS) {
    throw new RangeError("Invalid solar grid pitch or grid exceeds the cell budget");
  }
  if (!rowCount || !cols) return base;
  for (let row = 0; row < rowCount; row++) {
    const y = box.minY + panelD / 2 + row * rowPitch;
    let rowHasPanel = false;
    for (let col = 0; col < cols; col++) {
      const x = box.minX + panelW / 2 + col * colPitch;
      const corners: XY[] = [
        [x - panelW / 2, y - panelD / 2],
        [x + panelW / 2, y - panelD / 2],
        [x + panelW / 2, y + panelD / 2],
        [x - panelW / 2, y + panelD / 2],
      ];
      if (!corners.every((c) => pointInsideOrOn(c, rotated))) continue;
      if (keepouts.some((k) => pointInRing([x, y], k))) continue;
      panels.push([x, y]);
      rowHasPanel = true;
    }
    if (rowHasPanel) rows++;
  }

  const m = metresPerDegree(origin[1]);
  const centres: LngLat[] = panels.map((p) => {
    const [x, y] = rotate(p, [0, 0], azimuthRad);
    return [origin[0] + (x + pivot[0]) / m.east, origin[1] + (y + pivot[1]) / m.north];
  });
  const moduleCount = panels.length;
  const panelGroundArea = moduleCount * moduleWidth * moduleHeight;
  return {
    ...base,
    moduleCount,
    totalCapacityKw: arrayCapacityKw(moduleCount, moduleWattage),
    gcr: area > 0 ? panelGroundArea / area : 0,
    rows,
    panels: centres,
  };
}
