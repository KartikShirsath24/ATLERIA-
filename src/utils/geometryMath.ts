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
export function computeWallSegments(wall: Wall, openings: Opening[]): WallSegmentPiece[] {
  const length = wallLength(wall);
  const wallH = wall.height;
  if (length <= 0.01) return [];

  const relevant = openings
    .filter((o) => o.wallId === wall.id)
    .map((o) => {
      const clampedOffset = Math.max(o.width * 0.5 + 0.05, Math.min(length - o.width * 0.5 - 0.05, o.offsetAlongWall));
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
      return {
        ...room,
        boundary,
        area: Number(computePolygonArea(boundary).toFixed(2)),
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
    openings: floor.openings.map((op) => ({
      ...op,
      offsetAlongWall: Number((op.offsetAlongWall * scale).toFixed(3)),
      width: Number(Math.max(0.5, Math.min(4.5, op.width * scale)).toFixed(3)),
    })),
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
