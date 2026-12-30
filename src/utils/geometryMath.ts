import { CanonicalBuilding, Floor, Opening, Point2D, Room, Wall } from '../types/architecture';

export interface WallSegmentPiece {
  startOffset: number;
  endOffset: number;
  bottomY: number;
  topY: number;
  kind: 'solid' | 'lintel' | 'sill';
}

export function distance2D(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.z - a.z);
}

export function wallLength(wall: Wall): number {
  return distance2D(wall.start, wall.end);
}

export function wallAngle(wall: Wall): number {
  return Math.atan2(wall.end.z - wall.start.z, wall.end.x - wall.start.x);
}

export function computePolygonArea(boundary: Point2D[]): number {
  if (boundary.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < boundary.length; i++) {
    const p1 = boundary[i];
    const p2 = boundary[(i + 1) % boundary.length];
    sum += p1.x * p2.z - p2.x * p1.z;
  }
  return Math.abs(sum) * 0.5;
}

export function computeRoomBounds(boundary: Point2D[]): {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  width: number;
  depth: number;
  centerX: number;
  centerZ: number;
} {
  if (boundary.length === 0) {
    return { minX: 0, maxX: 0, minZ: 0, maxZ: 0, width: 0, depth: 0, centerX: 0, centerZ: 0 };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of boundary) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  return {
    minX,
    maxX,
    minZ,
    maxZ,
    width: Math.max(0, maxX - minX),
    depth: Math.max(0, maxZ - minZ),
    centerX: (minX + maxX) * 0.5,
    centerZ: (minZ + maxZ) * 0.5,
  };
}

export function computeRoomCentroid(room: Room): Point2D {
  const b = computeRoomBounds(room.boundary);
  return { x: b.centerX, z: b.centerZ };
}

export function pointToSegmentDistance(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-8) return distance2D(p, a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.z - (a.z + t * dz));
}

export function isPointInPolygon(p: Point2D, polygon: Point2D[]): boolean {
  if (polygon.length < 3) return false;
  // Treat points sitting tightly on boundary edges as inside
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    if (pointToSegmentDistance(p, a, b) <= 0.04) return true;
  }
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const zi = polygon[i].z;
    const xj = polygon[j].x;
    const zj = polygon[j].z;
    const intersect =
      zi > p.z !== zj > p.z && p.x < ((xj - xi) * (p.z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Checks whether an axis-aligned rectangle (plus optional inset margin) sits cleanly
 * inside an arbitrary polygon (handles L-shaped and concave rooms accurately).
 */
export function isRectInsidePolygon(
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  polygon: Point2D[],
  margin = 0.05,
): boolean {
  if (polygon.length < 3) return false;
  const x0 = minX - margin;
  const x1 = maxX + margin;
  const z0 = minZ - margin;
  const z1 = maxZ + margin;
  const mx = (x0 + x1) * 0.5;
  const mz = (z0 + z1) * 0.5;
  const testPts: Point2D[] = [
    { x: x0, z: z0 },
    { x: x1, z: z0 },
    { x: x1, z: z1 },
    { x: x0, z: z1 },
    { x: mx, z: z0 },
    { x: mx, z: z1 },
    { x: x0, z: mz },
    { x: x1, z: mz },
    { x: mx, z: mz },
  ];
  return testPts.every((p) => isPointInPolygon(p, polygon));
}

/**
 * Returns the 4 exact world-space corners of a rotated rectangular footprint (e.g. furniture).
 */
export function getRotatedRectCorners(
  center: Point2D,
  width: number,
  depth: number,
  rotation: number,
): Point2D[] {
  const hw = width * 0.5;
  const hd = depth * 0.5;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const local: Array<[number, number]> = [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ];
  return local.map(([lx, lz]) => ({
    x: center.x + lx * cos - lz * sin,
    z: center.z + lx * sin + lz * cos,
  }));
}

export interface OBB2D {
  center: Point2D;
  width: number;
  depth: number;
  rotation: number; // radians around Y
}

export function signedPolygonArea(polygon: Point2D[]): number {
  if (polygon.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    sum += a.x * b.z - b.x * a.z;
  }
  return sum * 0.5;
}

export function ensureCCW(polygon: Point2D[]): Point2D[] {
  const copy = [...polygon];
  if (signedPolygonArea(copy) < 0) copy.reverse();
  return copy;
}

export function obbAxes(obb: OBB2D): { ax: Point2D; az: Point2D } {
  const cos = Math.cos(obb.rotation);
  const sin = Math.sin(obb.rotation);
  return {
    ax: { x: cos, z: sin },
    az: { x: -sin, z: cos },
  };
}

export function getOBBCorners(obb: OBB2D): Point2D[] {
  return getRotatedRectCorners(obb.center, obb.width, obb.depth, obb.rotation);
}

export function getOBBAABB(obb: OBB2D): { minX: number; maxX: number; minZ: number; maxZ: number } {
  const cs = getOBBCorners(obb);
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const c of cs) {
    if (c.x < minX) minX = c.x;
    if (c.x > maxX) maxX = c.x;
    if (c.z < minZ) minZ = c.z;
    if (c.z > maxZ) maxZ = c.z;
  }
  return { minX, maxX, minZ, maxZ };
}

export function pointInOBB(p: Point2D, obb: OBB2D, tolerance = 0): boolean {
  const { ax, az } = obbAxes(obb);
  const dx = p.x - obb.center.x;
  const dz = p.z - obb.center.z;
  const lx = dx * ax.x + dz * ax.z;
  const lz = dx * az.x + dz * az.z;
  return (
    Math.abs(lx) <= obb.width * 0.5 + tolerance &&
    Math.abs(lz) <= obb.depth * 0.5 + tolerance
  );
}

export function distancePointToOBB(p: Point2D, obb: OBB2D): number {
  const { ax, az } = obbAxes(obb);
  const dx = p.x - obb.center.x;
  const dz = p.z - obb.center.z;
  const lx = Math.abs(dx * ax.x + dz * ax.z);
  const lz = Math.abs(dx * az.x + dz * az.z);
  const ox = Math.max(0, lx - obb.width * 0.5);
  const oz = Math.max(0, lz - obb.depth * 0.5);
  return Math.hypot(ox, oz);
}

function projectCornersOntoAxis(corners: Point2D[], axis: Point2D): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (const c of corners) {
    const p = c.x * axis.x + c.z * axis.z;
    if (p < min) min = p;
    if (p > max) max = p;
  }
  return [min, max];
}

/**
 * Separating Axis Theorem (SAT) overlap test for two oriented rectangles (in metres).
 * Returns whether they overlap beyond `tolerance` and the minimum penetration depth.
 */
export function obbOverlapSAT(
  a: OBB2D,
  b: OBB2D,
  tolerance = 0,
): { overlapping: boolean; penetrationDepth: number } {
  const ca = getOBBCorners(a);
  const cb = getOBBCorners(b);
  const axesA = obbAxes(a);
  const axesB = obbAxes(b);
  const axes = [axesA.ax, axesA.az, axesB.ax, axesB.az];

  let minPen = Infinity;
  for (const axis of axes) {
    const [aMin, aMax] = projectCornersOntoAxis(ca, axis);
    const [bMin, bMax] = projectCornersOntoAxis(cb, axis);
    const overlap = Math.min(aMax, bMax) - Math.max(aMin, bMin);
    if (overlap <= tolerance) {
      return { overlapping: false, penetrationDepth: 0 };
    }
    if (overlap < minPen) minPen = overlap;
  }
  return { overlapping: true, penetrationDepth: minPen };
}

function lineIntersectionXZ(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): Point2D | null {
  const d1x = a2.x - a1.x;
  const d1z = a2.z - a1.z;
  const d2x = b2.x - b1.x;
  const d2z = b2.z - b1.z;
  const denom = d1x * d2z - d1z * d2x;
  if (Math.abs(denom) < 1e-9) return null;
  const t = ((b1.x - a1.x) * d2z - (b1.z - a1.z) * d2x) / denom;
  return { x: a1.x + d1x * t, z: a1.z + d1z * t };
}

function clipPolygonByEdge(poly: Point2D[], p1: Point2D, p2: Point2D): Point2D[] {
  if (poly.length === 0) return [];
  const ex = p2.x - p1.x;
  const ez = p2.z - p1.z;
  const inside = (p: Point2D) => ex * (p.z - p1.z) - ez * (p.x - p1.x) >= -1e-7;
  const out: Point2D[] = [];
  for (let i = 0; i < poly.length; i++) {
    const cur = poly[i];
    const nxt = poly[(i + 1) % poly.length];
    const curIn = inside(cur);
    const nxtIn = inside(nxt);
    if (curIn) out.push(cur);
    if (curIn !== nxtIn) {
      const hit = lineIntersectionXZ(p1, p2, cur, nxt);
      if (hit) out.push(hit);
    }
  }
  return out;
}

/**
 * Exact intersection area (m²) of two oriented rectangles via Sutherland-Hodgman clipping.
 */
export function obbIntersectionArea(a: OBB2D, b: OBB2D): number {
  let poly = ensureCCW(getOBBCorners(a));
  const clip = ensureCCW(getOBBCorners(b));
  for (let i = 0; i < clip.length; i++) {
    const p1 = clip[i];
    const p2 = clip[(i + 1) % clip.length];
    poly = clipPolygonByEdge(poly, p1, p2);
    if (poly.length < 3) return 0;
  }
  return Math.abs(signedPolygonArea(poly));
}

/**
 * Minimum Euclidean gap distance (m) between two oriented rectangles (0 if overlapping).
 */
export function obbGapDistance(a: OBB2D, b: OBB2D): number {
  if (obbOverlapSAT(a, b, 0).overlapping) return 0;
  const ca = getOBBCorners(a);
  const cb = getOBBCorners(b);
  let best = Infinity;
  for (const p of ca) {
    for (let i = 0; i < 4; i++) {
      best = Math.min(best, pointToSegmentDistance(p, cb[i], cb[(i + 1) % 4]));
    }
  }
  for (const p of cb) {
    for (let i = 0; i < 4; i++) {
      best = Math.min(best, pointToSegmentDistance(p, ca[i], ca[(i + 1) % 4]));
    }
  }
  return Number.isFinite(best) ? best : 0;
}

/**
 * Detects crossing or touching intersections between two line segments in X/Z space.
 */
export function segmentsIntersectInclusive(
  a1: Point2D,
  a2: Point2D,
  b1: Point2D,
  b2: Point2D,
  eps = 1e-6,
): boolean {
  const d1x = a2.x - a1.x;
  const d1z = a2.z - a1.z;
  const d2x = b2.x - b1.x;
  const d2z = b2.z - b1.z;
  const denom = d1x * d2z - d1z * d2x;
  if (Math.abs(denom) < 1e-9) return false;
  const bx = b1.x - a1.x;
  const bz = b1.z - a1.z;
  const t = (bx * d2z - bz * d2x) / denom;
  const u = (bx * d1z - bz * d1x) / denom;
  return t >= -eps && t <= 1 + eps && u >= -eps && u <= 1 + eps;
}

/**
 * Accurate polygon containment for an oriented rectangle (handles rotated items
 * and concave/L-shaped rooms). Requires every shrunk corner inside the polygon
 * AND zero edge crossings against any room boundary wall.
 */
export function obbInsidePolygon(
  obb: OBB2D,
  polygon: Point2D[],
  tolerance = 0.015,
): boolean {
  if (polygon.length < 3) return false;
  const shrunk: OBB2D = {
    center: obb.center,
    width: Math.max(0.02, obb.width - tolerance * 2),
    depth: Math.max(0.02, obb.depth - tolerance * 2),
    rotation: obb.rotation,
  };
  const corners = getOBBCorners(shrunk);
  if (!corners.every((c) => isPointInPolygon(c, polygon))) return false;
  for (let i = 0; i < 4; i++) {
    const e1 = corners[i];
    const e2 = corners[(i + 1) % 4];
    for (let j = 0; j < polygon.length; j++) {
      const w1 = polygon[j];
      const w2 = polygon[(j + 1) % polygon.length];
      if (segmentsProperlyIntersect(e1, e2, w1, w2, 0.005)) {
        return false;
      }
    }
  }
  return true;
}

export function segmentsProperlyIntersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D, eps = 0.04): boolean {
  const orient = (p: Point2D, q: Point2D, r: Point2D) =>
    (q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x);
  const d1 = orient(a, b, c);
  const d2 = orient(a, b, d);
  const d3 = orient(c, d, a);
  const d4 = orient(c, d, b);
  if (((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))) {
    return true;
  }
  return false;
}

export function collinearOverlapLength(a: Point2D, b: Point2D, c: Point2D, d: Point2D, distTol = 0.08): number {
  const lenAB = distance2D(a, b);
  const lenCD = distance2D(c, d);
  if (lenAB < 0.05 || lenCD < 0.05) return 0;
  const ux = (b.x - a.x) / lenAB;
  const uz = (b.z - a.z) / lenAB;
  const vx = (d.x - c.x) / lenCD;
  const vz = (d.z - c.z) / lenCD;
  // Must be parallel (|cross| < 0.05)
  if (Math.abs(ux * vz - uz * vx) > 0.05) return 0;
  // Distance from c and d to line AB
  const perpC = Math.abs((c.x - a.x) * -uz + (c.z - a.z) * ux);
  const perpD = Math.abs((d.x - a.x) * -uz + (d.z - a.z) * ux);
  if (perpC > distTol || perpD > distTol) return 0;
  const tC = (c.x - a.x) * ux + (c.z - a.z) * uz;
  const tD = (d.x - a.x) * ux + (d.z - a.z) * uz;
  const start = Math.max(0, Math.min(tC, tD));
  const end = Math.min(lenAB, Math.max(tC, tD));
  return Math.max(0, end - start);
}

export type WallOverlapKind = 'none' | 'exact_duplicate' | 'partial_collinear';

export interface WallOverlapInfo {
  kind: WallOverlapKind;
  overlapLength: number;
  maxEndpointDelta: number;
}

/**
 * Classifies collinear overlap between two wall centerlines without modifying geometry.
 * Distinguishes exact duplicate walls (matching endpoints within endpointTol) from partial
 * collinear overlaps.
 */
export function classifyWallOverlap(
  a: Point2D,
  b: Point2D,
  c: Point2D,
  d: Point2D,
  distTol = 0.09,
  endpointTol = 0.09,
  minOverlap = 0.35,
): WallOverlapInfo {
  const overlapLength = collinearOverlapLength(a, b, c, d, distTol);
  if (overlapLength < minOverlap) {
    return { kind: 'none', overlapLength: Number(overlapLength.toFixed(4)), maxEndpointDelta: Infinity };
  }
  const directDelta = Math.max(distance2D(a, c), distance2D(b, d));
  const reversedDelta = Math.max(distance2D(a, d), distance2D(b, c));
  const maxEndpointDelta = Math.min(directDelta, reversedDelta);
  return {
    kind: maxEndpointDelta <= endpointTol ? 'exact_duplicate' : 'partial_collinear',
    overlapLength: Number(overlapLength.toFixed(4)),
    maxEndpointDelta: Number(maxEndpointDelta.toFixed(4)),
  };
}

function pointInTriangleXZ(p: Point2D, a: Point2D, b: Point2D, c: Point2D): boolean {
  const cross = (u: Point2D, v: Point2D, w: Point2D) =>
    (v.x - u.x) * (w.z - u.z) - (v.z - u.z) * (w.x - u.x);
  const c1 = cross(a, b, p);
  const c2 = cross(b, c, p);
  const c3 = cross(c, a, p);
  return c1 >= -1e-7 && c2 >= -1e-7 && c3 >= -1e-7;
}

function removeDuplicateSequentialPoints(poly: Point2D[], eps = 1e-5): Point2D[] {
  const out: Point2D[] = [];
  for (const pt of poly) {
    if (out.length === 0 || distance2D(out[out.length - 1], pt) > eps) {
      out.push(pt);
    }
  }
  if (out.length > 2 && distance2D(out[0], out[out.length - 1]) <= eps) {
    out.pop();
  }
  return out;
}

function triangulateSimplePolygon(poly: Point2D[]): Array<[Point2D, Point2D, Point2D]> {
  const cleaned = ensureCCW(removeDuplicateSequentialPoints(poly));
  if (cleaned.length < 3) return [];
  if (cleaned.length === 3) {
    return Math.abs(signedPolygonArea(cleaned)) > 1e-6 ? [[cleaned[0], cleaned[1], cleaned[2]]] : [];
  }

  const remaining = [...cleaned];
  const tris: Array<[Point2D, Point2D, Point2D]> = [];
  let guard = 0;
  const maxIter = cleaned.length * cleaned.length + 16;

  while (remaining.length > 3 && guard < maxIter) {
    guard++;
    let clipped = false;
    const n = remaining.length;
    for (let i = 0; i < n; i++) {
      const prev = remaining[(i + n - 1) % n];
      const curr = remaining[i];
      const next = remaining[(i + 1) % n];
      const cross = (curr.x - prev.x) * (next.z - prev.z) - (curr.z - prev.z) * (next.x - prev.x);
      if (cross <= 1e-7) continue; // reflex or collinear corner
      let containsOther = false;
      for (let k = 0; k < n; k++) {
        if (k === (i + n - 1) % n || k === i || k === (i + 1) % n) continue;
        if (pointInTriangleXZ(remaining[k], prev, curr, next)) {
          containsOther = true;
          break;
        }
      }
      if (containsOther) continue;
      tris.push([prev, curr, next]);
      remaining.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }

  if (remaining.length === 3 && Math.abs(signedPolygonArea(remaining)) > 1e-6) {
    tris.push([remaining[0], remaining[1], remaining[2]]);
  }
  return tris;
}

function minDistanceToPolygonBoundary(p: Point2D, poly: Point2D[]): number {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const d = pointToSegmentDistance(p, poly[i], poly[(i + 1) % poly.length]);
    if (d < best) best = d;
  }
  return best;
}

export interface RoomOverlapInfo {
  areaSqm: number;
  maxDepthMeters: number;
  isMeaningful: boolean;
}

/**
 * Exact interior intersection area between two simple polygons (handles rectangles and concave
 * L/U-shaped rooms accurately) using ear-clipping triangulation and Sutherland-Hodgman clipping.
 * Shared boundaries and near-touching gaps produce zero area. Thin boundary slivers whose
 * interior encroachment never exceeds `sliverDepthTol` (default 0.05 m) are flagged non-meaningful.
 */
export function computeRoomInteriorOverlapArea(
  polyA: Point2D[],
  polyB: Point2D[],
  sliverDepthTol = 0.05,
  minAreaSqm = 0.25,
): RoomOverlapInfo {
  if (polyA.length < 3 || polyB.length < 3) {
    return { areaSqm: 0, maxDepthMeters: 0, isMeaningful: false };
  }
  const a = computeRoomBounds(polyA);
  const b = computeRoomBounds(polyB);
  if (a.maxX <= b.minX || b.maxX <= a.minX || a.maxZ <= b.minZ || b.maxZ <= a.minZ) {
    return { areaSqm: 0, maxDepthMeters: 0, isMeaningful: false };
  }

  const trisA = triangulateSimplePolygon(polyA);
  const trisB = triangulateSimplePolygon(polyB);
  if (trisA.length === 0 || trisB.length === 0) {
    const fallback = computeRoomOverlapAreaApprox(polyA, polyB);
    return {
      areaSqm: fallback,
      maxDepthMeters: fallback >= minAreaSqm ? sliverDepthTol * 2 : 0,
      isMeaningful: fallback >= minAreaSqm,
    };
  }

  let totalArea = 0;
  let maxDepth = 0;

  for (const tA of trisA) {
    const ba = computeRoomBounds(tA);
    for (const tB of trisB) {
      const bb = computeRoomBounds(tB);
      if (ba.maxX <= bb.minX || bb.maxX <= ba.minX || ba.maxZ <= bb.minZ || bb.maxZ <= ba.minZ) {
        continue;
      }
      let inter: Point2D[] = [tA[0], tA[1], tA[2]];
      for (let e = 0; e < 3; e++) {
        inter = clipPolygonByEdge(inter, tB[e], tB[(e + 1) % 3]);
        if (inter.length < 3) break;
      }
      if (inter.length < 3) continue;
      const pieceArea = Math.abs(signedPolygonArea(inter));
      if (pieceArea <= 1e-5) continue;
      totalArea += pieceArea;

      // Estimate interior encroachment depth of this intersection piece relative to both rooms.
      // A hairline strip of thickness d has centroid distance <= d/2 from each room edge.
      let cx = 0;
      let cz = 0;
      for (const p of inter) {
        cx += p.x;
        cz += p.z;
      }
      const centroid = { x: cx / inter.length, z: cz / inter.length };
      const depth =
        Math.min(
          minDistanceToPolygonBoundary(centroid, polyA),
          minDistanceToPolygonBoundary(centroid, polyB),
        ) * 2;
      if (depth > maxDepth) maxDepth = depth;
    }
  }

  const roundedArea = Number(totalArea.toFixed(2));
  const roundedDepth = Number(maxDepth.toFixed(3));
  const isMeaningful = roundedArea >= minAreaSqm && roundedDepth > sliverDepthTol;
  return {
    areaSqm: roundedArea,
    maxDepthMeters: roundedDepth,
    isMeaningful,
  };
}

/**
 * Checks whether two room polygons share meaningful interior overlap (ignoring shared walls).
 * Uses a conservative inset grid sampling inside the intersection of bounding boxes.
 */
export function computeRoomOverlapAreaApprox(polyA: Point2D[], polyB: Point2D[]): number {
  const a = computeRoomBounds(polyA);
  const b = computeRoomBounds(polyB);
  const minX = Math.max(a.minX, b.minX) + 0.08;
  const maxX = Math.min(a.maxX, b.maxX) - 0.08;
  const minZ = Math.max(a.minZ, b.minZ) + 0.08;
  const maxZ = Math.min(a.maxZ, b.maxZ) - 0.08;
  if (maxX <= minX || maxZ <= minZ) return 0;

  const cols = 10;
  const rows = 10;
  const dx = (maxX - minX) / cols;
  const dz = (maxZ - minZ) / rows;
  let insideCount = 0;
  for (let ix = 0; ix < cols; ix++) {
    for (let iz = 0; iz < rows; iz++) {
      const pt = { x: minX + (ix + 0.5) * dx, z: minZ + (iz + 0.5) * dz };
      if (isPointInPolygon(pt, polyA) && isPointInPolygon(pt, polyB)) {
        insideCount++;
      }
    }
  }
  return Number((insideCount * dx * dz).toFixed(2));
}

/**
 * Splits a wall into exact solid, sill, and lintel rectangular segments so doors
 * and windows form clean physical cutouts with zero overlapping wall faces.
 */
export function clampOpeningOffset(wallLen: number, opWidth: number, offsetAlongWall: number): number {
  const usableHalf = Math.max(0, wallLen * 0.5 - 0.05);
  return opWidth * 0.5 >= usableHalf
    ? wallLen * 0.5
    : Math.max(opWidth * 0.5 + 0.05, Math.min(wallLen - opWidth * 0.5 - 0.05, offsetAlongWall));
}

export function computeWallSegments(wall: Wall, openings: Opening[]): WallSegmentPiece[] {
  const length = wallLength(wall);
  const wallH = wall.height;
  if (length <= 0.01) return [];

  const relevant = openings
    .filter((o) => o.wallId === wall.id)
    .map((o) => {
      const clampedOffset = clampOpeningOffset(length, o.width, o.offsetAlongWall);
      const start = Math.max(0, clampedOffset - o.width * 0.5);
      const end = Math.min(length, clampedOffset + o.width * 0.5);
      const sill = Math.max(0, Math.min(wallH - 0.1, o.sillHeight));
      const head = Math.max(sill + 0.1, Math.min(wallH, sill + o.height));
      return { start, end, sill, head };
    })
    .filter((o) => o.end > o.start + 0.02)
    .sort((a, b) => a.start - b.start);

  if (relevant.length === 0) {
    return [{ startOffset: 0, endOffset: length, bottomY: 0, topY: wallH, kind: 'solid' }];
  }

  const pieces: WallSegmentPiece[] = [];
  let cursor = 0;

  for (const op of relevant) {
    if (op.start > cursor + 0.01) {
      pieces.push({
        startOffset: cursor,
        endOffset: op.start,
        bottomY: 0,
        topY: wallH,
        kind: 'solid',
      });
    }
    const pieceStart = Math.max(cursor, op.start);
    if (op.end > pieceStart + 0.01) {
      if (op.sill > 0.02) {
        pieces.push({
          startOffset: pieceStart,
          endOffset: op.end,
          bottomY: 0,
          topY: op.sill,
          kind: 'sill',
        });
      }
      if (op.head < wallH - 0.02) {
        pieces.push({
          startOffset: pieceStart,
          endOffset: op.end,
          bottomY: op.head,
          topY: wallH,
          kind: 'lintel',
        });
      }
      cursor = op.end;
    }
  }

  if (cursor < length - 0.01) {
    pieces.push({
      startOffset: cursor,
      endOffset: length,
      bottomY: 0,
      topY: wallH,
      kind: 'solid',
    });
  }

  return pieces;
}

export interface OpeningWorldSegment {
  center: Point2D;
  start: Point2D;
  end: Point2D;
  ux: number;
  uz: number;
  nx: number;
  nz: number;
  clampedOffset: number;
  wallLength: number;
}

/**
 * Resolves an opening's exact world-space jamb segment, center, wall tangent, and perpendicular normal.
 */
export function getOpeningWorldSegment(wall: Wall, op: Opening): OpeningWorldSegment | null {
  const len = wallLength(wall);
  if (len < 0.05) return null;
  const ux = (wall.end.x - wall.start.x) / len;
  const uz = (wall.end.z - wall.start.z) / len;
  const nx = -uz;
  const nz = ux;
  const half = Math.min(op.width * 0.5, Math.max(0.05, len * 0.5 - 0.05));
  const clampedOffset = Math.max(half + 0.05, Math.min(len - half - 0.05, op.offsetAlongWall));
  const cx = wall.start.x + ux * clampedOffset;
  const cz = wall.start.z + uz * clampedOffset;
  return {
    center: { x: cx, z: cz },
    start: { x: cx - ux * half, z: cz - uz * half },
    end: { x: cx + ux * half, z: cz + uz * half },
    ux,
    uz,
    nx,
    nz,
    clampedOffset,
    wallLength: len,
  };
}

/**
 * Computes the bounding clearance box around a doorway covering its width and walking/swing depth.
 */
export function getDoorClearanceRect(
  wall: Wall,
  op: Opening,
  swingDepth?: number,
): { minX: number; maxX: number; minZ: number; maxZ: number } | null {
  const seg = getOpeningWorldSegment(wall, op);
  if (!seg) return null;
  const depth =
    swingDepth ??
    (op.type === 'door' ? Math.max(0.85, Math.min(1.15, op.width * 0.95)) : op.type === 'sliding_door' ? 0.65 : 0.6);
  const sidePad = 0.08;
  const pts: Point2D[] = [];
  for (const s of [-sidePad, sidePad]) {
    const ax = seg.start.x + seg.ux * s;
    const az = seg.start.z + seg.uz * s;
    const bx = seg.end.x - seg.ux * s;
    const bz = seg.end.z - seg.uz * s;
    pts.push(
      { x: ax + seg.nx * depth, z: az + seg.nz * depth },
      { x: ax - seg.nx * depth, z: az - seg.nz * depth },
      { x: bx + seg.nx * depth, z: bz + seg.nz * depth },
      { x: bx - seg.nx * depth, z: bz - seg.nz * depth },
    );
  }
  return {
    minX: Math.min(...pts.map((p) => p.x)),
    maxX: Math.max(...pts.map((p) => p.x)),
    minZ: Math.min(...pts.map((p) => p.z)),
    maxZ: Math.max(...pts.map((p) => p.z)),
  };
}

/**
 * Resolves the unit normal pointing into a specific room (if provided) from an opening's wall segment.
 */
export function resolveOpeningInwardNormal(
  wall: Wall,
  op: Opening,
  room?: Room,
): { nx: number; nz: number } | null {
  const seg = getOpeningWorldSegment(wall, op);
  if (!seg) return null;
  if (room) {
    const probe = Math.max(0.22, wall.thickness + 0.1);
    const inPos = isPointInPolygon(
      { x: seg.center.x + seg.nx * probe, z: seg.center.z + seg.nz * probe },
      room.boundary,
    );
    const inNeg = isPointInPolygon(
      { x: seg.center.x - seg.nx * probe, z: seg.center.z - seg.nz * probe },
      room.boundary,
    );
    if (inPos && !inNeg) return { nx: seg.nx, nz: seg.nz };
    if (inNeg && !inPos) return { nx: -seg.nx, nz: -seg.nz };
  }
  return { nx: seg.nx, nz: seg.nz };
}

/**
 * Oriented conservative swing square (width × width) on the inward side of a hinged door.
 * Returns null for outward-swinging, sliding, archway, or window openings.
 */
export function getOrientedDoorSwingOBB(
  wall: Wall,
  op: Opening,
  room?: Room,
): OBB2D | null {
  if (op.type !== 'door') return null;
  if (
    op.direction === 'outward_left' ||
    op.direction === 'outward_right' ||
    op.direction === 'sliding' ||
    op.direction === 'fixed' ||
    op.direction === 'none'
  ) {
    return null;
  }
  const seg = getOpeningWorldSegment(wall, op);
  const norm = resolveOpeningInwardNormal(wall, op, room);
  if (!seg || !norm) return null;
  // Use slightly trimmed swing depth (0.85 * width, min 0.65m) when checking furniture conflicts
  // to stay realistic with Alteria's door clearance tolerance while preserving full swing arc.
  const swingDepth = Math.max(0.65, Math.min(1.15, op.width));
  return {
    center: {
      x: seg.center.x + norm.nx * (swingDepth * 0.5),
      z: seg.center.z + norm.nz * (swingDepth * 0.5),
    },
    width: op.width,
    depth: swingDepth,
    rotation: Math.atan2(seg.uz, seg.ux),
  };
}

/**
 * Oriented walking clearance strip immediately inside a doorway/archway/sliding door.
 */
export function getOrientedDoorwayStripOBB(
  wall: Wall,
  op: Opening,
  depth = 0.9,
  room?: Room,
): OBB2D | null {
  if (op.type !== 'door' && op.type !== 'sliding_door' && op.type !== 'archway' && op.type !== 'gate') {
    return null;
  }
  const seg = getOpeningWorldSegment(wall, op);
  const norm = resolveOpeningInwardNormal(wall, op, room);
  if (!seg || !norm) return null;
  return {
    center: {
      x: seg.center.x + norm.nx * (depth * 0.5),
      z: seg.center.z + norm.nz * (depth * 0.5),
    },
    width: op.width,
    depth,
    rotation: Math.atan2(seg.uz, seg.ux),
  };
}

/**
 * Returns a walkable anchor point inside the room just past an opening.
 */
export function getOpeningAccessPoint(
  wall: Wall,
  op: Opening,
  room: Room,
  inset = 0.45,
): Point2D | null {
  const seg = getOpeningWorldSegment(wall, op);
  const norm = resolveOpeningInwardNormal(wall, op, room);
  if (!seg || !norm) return null;
  return {
    x: seg.center.x + norm.nx * inset,
    z: seg.center.z + norm.nz * inset,
  };
}

/**
 * Computes a guaranteed-inside anchor point for any simple polygon (handles concave/L-shaped rooms).
 */
export function getPolygonInteriorPoint(polygon: Point2D[]): Point2D {
  const b = computeRoomBounds(polygon);
  const center = { x: b.centerX, z: b.centerZ };
  if (isPointInPolygon(center, polygon)) return center;
  // Grid sample inside bounds and pick interior point farthest from boundary edges
  let best = center;
  let bestDist = -1;
  const steps = 8;
  for (let ix = 1; ix < steps; ix++) {
    for (let iz = 1; iz < steps; iz++) {
      const pt = {
        x: b.minX + (ix / steps) * b.width,
        z: b.minZ + (iz / steps) * b.depth,
      };
      if (!isPointInPolygon(pt, polygon)) continue;
      let minEdge = Infinity;
      for (let i = 0; i < polygon.length; i++) {
        minEdge = Math.min(minEdge, pointToSegmentDistance(pt, polygon[i], polygon[(i + 1) % polygon.length]));
      }
      if (minEdge > bestDist) {
        bestDist = minEdge;
        best = pt;
      }
    }
  }
  return best;
}

export function recalculateBuildingFootprint(building: CanonicalBuilding): { width: number; depth: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (const floor of building.floors) {
    for (const wall of floor.walls) {
      minX = Math.min(minX, wall.start.x, wall.end.x);
      maxX = Math.max(maxX, wall.start.x, wall.end.x);
      minZ = Math.min(minZ, wall.start.z, wall.end.z);
      maxZ = Math.max(maxZ, wall.start.z, wall.end.z);
    }
    for (const room of floor.rooms) {
      for (const p of room.boundary) {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
      }
    }
  }

  if (!Number.isFinite(minX)) {
    return { width: building.footprint.width, depth: building.footprint.depth };
  }

  return {
    width: Math.max(1, Number((maxX - minX).toFixed(2))),
    depth: Math.max(1, Number((maxZ - minZ).toFixed(2))),
  };
}

export function recalculateFloorElevations(floors: Floor[]): Floor[] {
  const sorted = [...floors].sort((a, b) => a.level - b.level);
  let elevation = 0;
  return sorted.map((floor) => {
    const updated: Floor = {
      ...floor,
      elevation: Number(elevation.toFixed(3)),
    };
    elevation += floor.height + floor.slabThickness;
    return updated;
  });
}

/**
 * Scales the entire canonical architectural model uniformly in plan (X, Z) from
 * one user-confirmed real-world measurement, preserving wall thicknesses within
 * sensible architectural bounds and updating all derived areas and footprints.
 */
export function applyScaleCalibration(
  building: CanonicalBuilding,
  referenceCurrentMeters: number,
  referenceTargetMeters: number,
  referenceLabel: string,
): CanonicalBuilding {
  if (referenceCurrentMeters <= 0.01 || referenceTargetMeters <= 0.1) {
    return building;
  }
  const rawScale = referenceTargetMeters / referenceCurrentMeters;
  const scale = Math.max(0.25, Math.min(4.0, rawScale));

  const scalePt = (p: Point2D): Point2D => ({
    x: Number((p.x * scale).toFixed(3)),
    z: Number((p.z * scale).toFixed(3)),
  });

  const floors: Floor[] = building.floors.map((floor) => ({
    ...floor,
    rooms: floor.rooms.map((room) => {
      const boundary = room.boundary.map(scalePt);
      const b = computeRoomBounds(boundary);
      return {
        ...room,
        boundary,
        area: Number(computePolygonArea(boundary).toFixed(2)),
        dimensions: {
          width: Number(b.width.toFixed(2)),
          depth: Number(b.depth.toFixed(2)),
        },
        dimensionsEstimated: false,
        source: room.source === 'unknown' ? 'inferred' : room.source,
      };
    }),
    walls: floor.walls.map((wall) => ({
      ...wall,
      start: scalePt(wall.start),
      end: scalePt(wall.end),
      thickness: Number(
        Math.max(0.1, Math.min(0.45, wall.thickness * (0.5 + 0.5 * scale))).toFixed(3),
      ),
    })),
    openings: floor.openings.map((op) => {
      const isHingedDoor = op.type === 'door';
      const minW = isHingedDoor ? 0.75 : op.type === 'vent' ? 0.45 : 0.6;
      const maxW = isHingedDoor ? 1.35 : 4.5;
      return {
        ...op,
        offsetAlongWall: Number((op.offsetAlongWall * scale).toFixed(3)),
        width: Number(Math.max(minW, Math.min(maxW, op.width * scale)).toFixed(3)),
      };
    }),
    staircases: floor.staircases.map((st) => ({
      ...st,
      position: scalePt(st.position),
      width: Number((st.width * scale).toFixed(3)),
      length: Number((st.length * scale).toFixed(3)),
    })),
    columns: floor.columns.map((col) => ({
      ...col,
      position: scalePt(col.position),
    })),
    furniture: floor.furniture.map((f) => ({
      ...f,
      position: scalePt(f.position),
    })),
  }));

  const footprint = recalculateBuildingFootprint({ ...building, floors });

  return {
    ...building,
    floors,
    footprint,
    plotDimensions: {
      width: Number((footprint.width + 6.5).toFixed(2)),
      depth: Number((footprint.depth + 8.5).toFixed(2)),
    },
    calibration: {
      isCalibrated: true,
      referenceLabel,
      referenceLengthMeters: Number(referenceTargetMeters.toFixed(2)),
      lastCalibratedAt: new Date().toISOString(),
      warningMessage: `Calibrated using "${referenceLabel}" = ${referenceTargetMeters.toFixed(2)} m (scale ×${scale.toFixed(3)}).`,
    },
  };
}

export function formatLength(meters: number, units: 'metric' | 'imperial'): string {
  if (units === 'imperial') {
    const totalInches = meters * 39.3700787;
    const feet = Math.floor(totalInches / 12);
    const inches = Math.round(totalInches - feet * 12);
    return `${feet}'${inches}"`;
  }
  return `${meters.toFixed(2)} m`;
}

export function formatArea(sqm: number, units: 'metric' | 'imperial'): string {
  if (units === 'imperial') {
    return `${Math.round(sqm * 10.7639)} sq ft`;
  }
  return `${sqm.toFixed(1)} m²`;
}

export function computeTotalBuildingArea(building: CanonicalBuilding): number {
  let total = 0;
  for (const floor of building.floors) {
    for (const room of floor.rooms) {
      total += room.area > 0 ? room.area : computePolygonArea(room.boundary);
    }
  }
  return Number(total.toFixed(1));
}
