import {
  ArchitecturalValidationReport,
  CanonicalBuilding,
  Floor,
  FurnitureItem,
  Point2D,
  Room,
  ValidationCategory,
  ValidationIssue,
  Wall,
} from '../types/architecture';
import {
  BODY_WIDTH,
  MAIN_PATH_WIDTH,
  SECONDARY_PATH_WIDTH,
  analyzeRoomCirculation,
  furnitureToOBB,
  isSolidFurniture,
} from './circulationGrid';
import {
  classifyWallOverlap,
  collinearOverlapLength,
  computePolygonArea,
  computeRoomBounds,
  computeRoomInteriorOverlapArea,
  distance2D,
  getOpeningWorldSegment,
  getOrientedDoorSwingOBB,
  getOrientedDoorwayStripOBB,
  isPointInPolygon,
  obbGapDistance,
  obbInsidePolygon,
  obbIntersectionArea,
  obbOverlapSAT,
  pointToSegmentDistance,
  segmentsProperlyIntersect,
  wallLength,
} from './geometryMath';

function isOpeningOnExteriorPerimeter(wall: Wall, op: { offsetAlongWall: number; width: number }, floor: Floor): boolean {
  const seg = getOpeningWorldSegment(wall, {
    id: 'tmp',
    floorId: floor.id,
    wallId: wall.id,
    type: 'door',
    offsetAlongWall: op.offsetAlongWall,
    width: op.width,
    height: 2.1,
    sillHeight: 0,
    direction: 'inward_right',
    confidence: 1,
    source: 'confirmed',
  });
  if (!seg) return wall.isExternal;
  const probeDist = Math.max(0.28, wall.thickness + 0.14);
  const sideA = { x: seg.center.x + seg.nx * probeDist, z: seg.center.z + seg.nz * probeDist };
  const sideB = { x: seg.center.x - seg.nx * probeDist, z: seg.center.z - seg.nz * probeDist };
  const inA = floor.rooms.some((r) => isPointInPolygon(sideA, r.boundary));
  const inB = floor.rooms.some((r) => isPointInPolygon(sideB, r.boundary));
  // Exterior perimeter means exactly one side is inside a room polygon
  if (inA && inB) return false;
  if (!inA && !inB) return wall.isExternal;
  return true;
}

const PAIRED_FURNITURE_CATEGORIES = new Set([
  'coffee_table|sofa',
  'nightstand|bed',
  'floor_lamp|nightstand',
  'floor_lamp|study_desk',
  'study_desk|armchair',
  'study_desk|dining_chair',
  'coffee_table|armchair',
  'kitchen_counter|stove',
  'kitchen_counter|sink_unit',
  'kitchen_counter|refrigerator',
  'refrigerator|stove',
  'dining_table|dining_chair',
  'dining_table|armchair',
]);

function areFurniturePaired(aCat: string, bCat: string): boolean {
  return (
    PAIRED_FURNITURE_CATEGORIES.has(`${aCat}|${bCat}`) ||
    PAIRED_FURNITURE_CATEGORIES.has(`${bCat}|${aCat}`)
  );
}

const COMPACT_SERVICE_ROOMS = new Set<Room['type']>([
  'bathroom',
  'toilet',
  'kitchen',
  'utility',
  'balcony',
  'verandah',
  'parking',
  'staircase',
]);

function maxWallRoomOverlap(wall: Wall, room: Room, tol = 0.14): number {
  const b = room.boundary;
  if (b.length < 3) return 0;
  let best = 0;
  for (let i = 0; i < b.length; i++) {
    const e1 = b[i];
    const e2 = b[(i + 1) % b.length];
    const overlap = collinearOverlapLength(wall.start, wall.end, e1, e2, tol);
    if (overlap > best) best = overlap;
  }
  return best;
}

function findSharedWallsForRoom(
  room: Room,
  floor: Floor,
  preferredTargetIds?: Set<string>,
): Array<{ wall: Wall; length: number; neighbor: Room; hasOpening: boolean; openingSource?: Floor['openings'][number]['source'] }> {
  const results: Array<{
    wall: Wall;
    length: number;
    neighbor: Room;
    hasOpening: boolean;
    openingSource?: Floor['openings'][number]['source'];
    midpointConnectsPair: boolean;
    exactFitRatio: number;
    sharedOverlap: number;
  }> = [];
  for (const wall of floor.walls) {
    const overlapRoom = maxWallRoomOverlap(wall, room);
    if (overlapRoom < 0.25) continue;
    const len = wallLength(wall);
    if (len < 0.72) continue;
    const dx = wall.end.x - wall.start.x;
    const dz = wall.end.z - wall.start.z;
    const nx = -dz / len;
    const nz = dx / len;
    const mid: Point2D = {
      x: (wall.start.x + wall.end.x) * 0.5,
      z: (wall.start.z + wall.end.z) * 0.5,
    };
    const sideA: Point2D = { x: mid.x + nx * 0.22, z: mid.z + nz * 0.22 };
    const sideB: Point2D = { x: mid.x - nx * 0.22, z: mid.z - nz * 0.22 };
    for (const other of floor.rooms) {
      if (other.id === room.id) continue;
      const overlapOther = maxWallRoomOverlap(wall, other);
      if (overlapOther < 0.25) continue;
      const sharedOverlap = Math.min(overlapRoom, overlapOther);
      const exactFitRatio = len > 0 ? sharedOverlap / len : 0;
      const midpointConnectsPair =
        (isPointInPolygon(sideA, room.boundary) && isPointInPolygon(sideB, other.boundary)) ||
        (isPointInPolygon(sideB, room.boundary) && isPointInPolygon(sideA, other.boundary));
      const existingOp = floor.openings.find(
        (o) =>
          o.wallId === wall.id &&
          (o.type === 'door' || o.type === 'sliding_door' || o.type === 'archway' || o.type === 'gate'),
      );
      results.push({
        wall,
        length: Number(len.toFixed(2)),
        neighbor: other,
        hasOpening: Boolean(existingOp),
        openingSource: existingOp?.source,
        midpointConnectsPair,
        exactFitRatio,
        sharedOverlap,
      });
    }
  }
  return results.sort((a, b) => {
    const aPref = preferredTargetIds?.has(a.neighbor.id) ? 1 : 0;
    const bPref = preferredTargetIds?.has(b.neighbor.id) ? 1 : 0;
    if (aPref !== bPref) return bPref - aPref;
    if (a.midpointConnectsPair !== b.midpointConnectsPair) {
      return a.midpointConnectsPair ? -1 : 1;
    }
    if (Math.abs(a.exactFitRatio - b.exactFitRatio) > 0.05) {
      return b.exactFitRatio - a.exactFitRatio;
    }
    return b.sharedOverlap - a.sharedOverlap;
  });
}

function wallTouchesRoomBoundary(wall: Wall, room: Room, tol = 0.14): boolean {
  return maxWallRoomOverlap(wall, room, tol) >= 0.25;
}

export type SharedBoundaryKind = 'solid_wall' | 'door_passage' | 'archway_passage' | 'open_boundary';

export interface SharedRoomBoundary {
  roomAId: string;
  roomBId: string;
  kind: SharedBoundaryKind;
  sharedLengthMeters: number;
  openGapMeters: number;
  wallIds: string[];
  openingIds: string[];
}

const PASSAGE_TYPES = new Set(['door', 'sliding_door', 'archway', 'gate']);

function computeOpenEdgeGap(
  roomA: Room,
  roomB: Room,
  walls: Wall[],
  edgeTol = 0.12,
  minSharedLen = 0.75,
): { sharedLength: number; maxGap: number } {
  let bestShared = 0;
  let bestGap = 0;
  for (let i = 0; i < roomA.boundary.length; i++) {
    const a1 = roomA.boundary[i];
    const a2 = roomA.boundary[(i + 1) % roomA.boundary.length];
    const dx = a2.x - a1.x;
    const dz = a2.z - a1.z;
    const edgeLen = Math.hypot(dx, dz);
    if (edgeLen < minSharedLen) continue;
    const ux = dx / edgeLen;
    const uz = dz / edgeLen;

    for (let j = 0; j < roomB.boundary.length; j++) {
      const b1 = roomB.boundary[j];
      const b2 = roomB.boundary[(j + 1) % roomB.boundary.length];
      const overlap = collinearOverlapLength(a1, a2, b1, b2, edgeTol);
      if (overlap < minSharedLen) continue;

      const tb1 = (b1.x - a1.x) * ux + (b1.z - a1.z) * uz;
      const tb2 = (b2.x - a1.x) * ux + (b2.z - a1.z) * uz;
      const sh0 = Math.max(0, Math.min(tb1, tb2));
      const sh1 = Math.min(edgeLen, Math.max(tb1, tb2));
      const span = sh1 - sh0;
      if (span < minSharedLen) continue;

      const covered: Array<[number, number]> = [];
      for (const w of walls) {
        const wdx = w.end.x - w.start.x;
        const wdz = w.end.z - w.start.z;
        const wLen = Math.hypot(wdx, wdz);
        if (wLen < 0.05) continue;
        const dot = Math.abs((wdx / wLen) * ux + (wdz / wLen) * uz);
        if (dot < 0.96) continue;
        const perp = Math.abs((w.start.x - a1.x) * -uz + (w.start.z - a1.z) * ux);
        if (perp > 0.14) continue;
        const tw1 = (w.start.x - a1.x) * ux + (w.start.z - a1.z) * uz;
        const tw2 = (w.end.x - a1.x) * ux + (w.end.z - a1.z) * uz;
        const c0 = Math.max(sh0, Math.min(tw1, tw2));
        const c1 = Math.min(sh1, Math.max(tw1, tw2));
        if (c1 > c0 + 0.01) covered.push([c0, c1]);
      }

      covered.sort((p, q) => p[0] - q[0]);
      let cursor = sh0;
      let maxGap = 0;
      for (const [c0, c1] of covered) {
        if (c0 - cursor > maxGap) maxGap = c0 - cursor;
        if (c1 > cursor) cursor = c1;
      }
      if (sh1 - cursor > maxGap) maxGap = sh1 - cursor;

      if (span > bestShared) bestShared = span;
      if (maxGap > bestGap) bestGap = maxGap;
    }
  }
  return { sharedLength: Number(bestShared.toFixed(3)), maxGap: Number(bestGap.toFixed(3)) };
}

/**
 * Classifies shared boundaries between rooms on a floor without inventing openings or
 * modifying geometry. Distinguishes solid walls, door passages, archway passages, and
 * open-plan boundaries (gap >= 0.75 m without a blocking wall).
 */
export function classifySharedRoomBoundaries(floor: Floor): SharedRoomBoundary[] {
  const results: SharedRoomBoundary[] = [];
  const wallById = new Map(floor.walls.map((w) => [w.id, w]));

  for (let i = 0; i < floor.rooms.length; i++) {
    for (let j = i + 1; j < floor.rooms.length; j++) {
      const rA = floor.rooms[i];
      const rB = floor.rooms[j];
      const sharedWalls = floor.walls.filter(
        (w) => wallTouchesRoomBoundary(w, rA) && wallTouchesRoomBoundary(w, rB),
      );
      const sharedWallIds = sharedWalls.map((w) => w.id);
      const sharedOpenings = floor.openings.filter((op) => {
        if (!PASSAGE_TYPES.has(op.type)) return false;
        if (sharedWallIds.includes(op.wallId)) return true;
        if (op.connectsRooms?.includes(rA.id) && op.connectsRooms?.includes(rB.id)) return true;
        return false;
      });

      const edgeInfo = computeOpenEdgeGap(rA, rB, floor.walls);
      const sharedWallLen = sharedWalls.reduce((sum, w) => sum + wallLength(w), 0);
      const sharedLengthMeters = Number(Math.max(edgeInfo.sharedLength, sharedWallLen).toFixed(3));
      if (sharedLengthMeters < 0.25 && sharedOpenings.length === 0) continue;

      let kind: SharedBoundaryKind = 'solid_wall';
      if (sharedOpenings.some((o) => o.type === 'archway')) {
        kind = 'archway_passage';
      } else if (sharedOpenings.length > 0) {
        kind = 'door_passage';
      } else if (edgeInfo.maxGap >= 0.75) {
        kind = 'open_boundary';
      } else if (sharedWalls.length === 0) {
        continue;
      }

      // Ensure wallIds stays unique and reflects valid walls on the floor
      const uniqueWallIds = Array.from(
        new Set([
          ...sharedWallIds,
          ...sharedOpenings.map((o) => o.wallId).filter((wid) => wallById.has(wid)),
        ]),
      );
      results.push({
        roomAId: rA.id,
        roomBId: rB.id,
        kind,
        sharedLengthMeters,
        openGapMeters: edgeInfo.maxGap,
        wallIds: uniqueWallIds,
        openingIds: sharedOpenings.map((o) => o.id),
      });
    }
  }
  return results;
}

/**
 * Deterministically enriches rooms with bounding dimensions, linked wall IDs,
 * opening IDs, connected room adjacency, and cross-floor staircase core links.
 */
export function enrichBuildingRelationships(building: CanonicalBuilding): CanonicalBuilding {
  const floors: Floor[] = building.floors.map((floor) => {
    const wallOpeningsMap = new Map<string, string[]>();
    for (const op of floor.openings) {
      const list = wallOpeningsMap.get(op.wallId) ?? [];
      list.push(op.id);
      wallOpeningsMap.set(op.wallId, list);
    }

    const updatedWalls = floor.walls.map((w) => ({
      ...w,
      openingIds: wallOpeningsMap.get(w.id) ?? [],
    }));

    const updatedRooms = floor.rooms.map((room) => {
      const bounds = computeRoomBounds(room.boundary);
      const area = Number(computePolygonArea(room.boundary).toFixed(2));
      const matchedWalls: string[] = [];
      const matchedOpenings = new Set<string>();

      for (const wall of updatedWalls) {
        if (wallTouchesRoomBoundary(wall, room)) {
          matchedWalls.push(wall.id);
          for (const opId of wall.openingIds) {
            matchedOpenings.add(opId);
          }
        }
      }

      return {
        ...room,
        area: area > 0 ? area : room.area,
        dimensions: {
          width: Number(bounds.width.toFixed(2)),
          depth: Number(bounds.depth.toFixed(2)),
        },
        wallIds: matchedWalls,
        openingIds: Array.from(matchedOpenings),
      };
    });

    // Reuse classifySharedRoomBoundaries() so door_passage, archway_passage, and open_boundary
    // drive room connectivity without duplicating shared-wall/gap logic or inventing doors.
    const sharedBoundaries = classifySharedRoomBoundaries({
      ...floor,
      rooms: updatedRooms,
      walls: updatedWalls,
    });
    const connectedMap = new Map<string, Set<string>>();
    for (const room of updatedRooms) {
      connectedMap.set(room.id, new Set<string>());
    }
    for (const boundary of sharedBoundaries) {
      if (boundary.kind === 'solid_wall') continue;
      connectedMap.get(boundary.roomAId)?.add(boundary.roomBId);
      connectedMap.get(boundary.roomBId)?.add(boundary.roomAId);
    }

    // Also honor explicit connectsRooms declared on any passage opening
    const roomIdSet = new Set(updatedRooms.map((r) => r.id));
    for (const op of floor.openings) {
      if (!PASSAGE_TYPES.has(op.type) || !op.connectsRooms) continue;
      const validTargets = op.connectsRooms.filter((targetId) => targetId !== 'exterior' && roomIdSet.has(targetId));
      for (const sourceId of validTargets) {
        for (const targetId of validTargets) {
          if (sourceId !== targetId) {
            connectedMap.get(sourceId)?.add(targetId);
          }
        }
      }
    }

    const roomsWithConnections = updatedRooms.map((room) => ({
      ...room,
      connectedRooms: Array.from(connectedMap.get(room.id) ?? []),
    }));

    return {
      ...floor,
      rooms: roomsWithConnections,
      walls: updatedWalls,
    };
  });

  // Link aligned staircase cores between consecutive floors
  const sortedByLevel = [...floors].sort((a, b) => a.level - b.level);
  for (let i = 0; i < sortedByLevel.length - 1; i++) {
    const lower = sortedByLevel[i];
    const upper = sortedByLevel[i + 1];
    for (const ls of lower.staircases) {
      const match = upper.staircases.find(
        (us) => distance2D(ls.position, us.position) <= 1.5,
      );
      if (match) {
        ls.alignedStairId = match.id;
        ls.targetFloorId = upper.id;
        match.alignedStairId = ls.id;
      }
    }
  }

  return {
    ...building,
    floors,
  };
}

function getFurnitureFootprintBox(item: FurnitureItem): { minX: number; maxX: number; minZ: number; maxZ: number } {
  const cos = Math.abs(Math.cos(item.rotation));
  const sin = Math.abs(Math.sin(item.rotation));
  const effW = item.dimensions.width * cos + item.dimensions.depth * sin;
  const effD = item.dimensions.width * sin + item.dimensions.depth * cos;
  return {
    minX: item.position.x - effW * 0.5,
    maxX: item.position.x + effW * 0.5,
    minZ: item.position.z - effD * 0.5,
    maxZ: item.position.z + effD * 0.5,
  };
}

function boxesOverlapArea(
  a: { minX: number; maxX: number; minZ: number; maxZ: number },
  b: { minX: number; maxX: number; minZ: number; maxZ: number },
): number {
  const ox = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX));
  const oz = Math.max(0, Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ));
  return ox * oz;
}

function floorFootprintBounds(floor: Floor): { minX: number; maxX: number; minZ: number; maxZ: number } | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const r of floor.rooms) {
    if (r.type === 'balcony' || r.type === 'utility' || r.type === 'verandah') continue;
    for (const p of r.boundary) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minZ = Math.min(minZ, p.z);
      maxZ = Math.max(maxZ, p.z);
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, maxX, minZ, maxZ };
}

/**
 * Runs deterministic architectural QA across all 10 validation categories without silently hiding defects.
 */
export function validateArchitecture(building: CanonicalBuilding): ArchitecturalValidationReport {
  const issues: ValidationIssue[] = [];
  let seq = 0;
  const push = (
    severity: ValidationIssue['severity'],
    category: ValidationCategory,
    message: string,
    suggestion: string,
    extra?: Partial<Omit<ValidationIssue, 'id' | 'severity' | 'category' | 'message' | 'suggestion'>>,
  ) => {
    issues.push({
      id: `val-${++seq}`,
      severity,
      category,
      message,
      suggestion,
      ...extra,
    });
  };

  const enriched = enrichBuildingRelationships(building);
  const sortedFloors = [...enriched.floors].sort((a, b) => a.level - b.level);
  const entranceOpeningIds: string[] = [];
  const reviewDoorIds: string[] = [];
  const entranceSeedRoomIds = new Set<string>();

  for (const floor of sortedFloors) {
    // 1. Wall connectivity validation (check endpoints against other walls or columns)
    for (const wall of floor.walls) {
      const len = wallLength(wall);
      if (len < 0.08) {
        push(
          'warning',
          'connectivity',
          `${floor.name}: Wall ${wall.id} is unusually short (${len.toFixed(2)} m).`,
          'Merge or remove micro-segments created during plan tracing.',
          {
            floorId: floor.id,
            entityId: wall.id,
            entityIds: [wall.id],
            entityLabel: wall.id,
            code: 'MICRO_WALL',
            measurements: { wallLengthMeters: Number(len.toFixed(3)) },
          },
        );
        continue;
      }

      const endpoints: Array<{ pt: Point2D; label: string }> = [
        { pt: wall.start, label: 'start' },
        { pt: wall.end, label: 'end' },
      ];
      for (const ep of endpoints) {
        const connectedToWall = floor.walls.some(
          (other) => other.id !== wall.id && pointToSegmentDistance(ep.pt, other.start, other.end) <= 0.14,
        );
        const connectedToCol = floor.columns.some((c) => distance2D(ep.pt, c.position) <= 0.25);
        if (!connectedToWall && !connectedToCol) {
          // Short intentional partition stubs near staircases/openings are warnings, not hard errors
          push(
            'warning',
            'connectivity',
            `${floor.name}: Wall ${wall.id} ${ep.label} (${ep.pt.x.toFixed(2)}, ${ep.pt.z.toFixed(2)}) is unconnected.`,
            'Verify whether this represents an intentional open doorway pier or needs snapping to an adjacent wall.',
            {
              floorId: floor.id,
              entityId: wall.id,
              entityIds: [wall.id],
              entityLabel: wall.id,
              code: 'UNCONNECTED_WALL',
              measurements: { x: Number(ep.pt.x.toFixed(3)), z: Number(ep.pt.z.toFixed(3)) },
            },
          );
        }
      }
    }

    // 2. Duplicate wall detection (exact duplicates vs partial collinear overlaps) & 3. Wall intersection detection
    for (let i = 0; i < floor.walls.length; i++) {
      for (let j = i + 1; j < floor.walls.length; j++) {
        const a = floor.walls[i];
        const b = floor.walls[j];
        const ov = classifyWallOverlap(a.start, a.end, b.start, b.end, 0.09, 0.09, 0.35);
        if (ov.kind === 'exact_duplicate') {
          push(
            'error',
            'duplicate_wall',
            `${floor.name}: Walls ${a.id} and ${b.id} are exact duplicates (overlap ${ov.overlapLength.toFixed(2)} m, endpoint delta ${ov.maxEndpointDelta.toFixed(2)} m).`,
            'Remove the duplicate wall segment so wall thickness and openings do not double-stack.',
            {
              floorId: floor.id,
              entityId: a.id,
              entityIds: [a.id, b.id],
              entityLabel: `${a.id} / ${b.id}`,
              code: 'EXACT_DUPLICATE_WALL',
              measurements: {
                overlapMeters: Number(ov.overlapLength.toFixed(3)),
                maxEndpointDeltaMeters: Number(ov.maxEndpointDelta.toFixed(3)),
              },
            },
          );
        } else if (ov.kind === 'partial_collinear') {
          push(
            'error',
            'duplicate_wall',
            `${floor.name}: Walls ${a.id} and ${b.id} overlap collinearly by ${ov.overlapLength.toFixed(2)} m.`,
            'Merge or delete the redundant wall segment so wall thickness and openings do not double-stack.',
            {
              floorId: floor.id,
              entityId: a.id,
              entityIds: [a.id, b.id],
              entityLabel: `${a.id} / ${b.id}`,
              code: 'COLLINEAR_WALL_OVERLAP',
              measurements: {
                overlapMeters: Number(ov.overlapLength.toFixed(3)),
                maxEndpointDeltaMeters: Number(ov.maxEndpointDelta.toFixed(3)),
              },
            },
          );
        } else if (segmentsProperlyIntersect(a.start, a.end, b.start, b.end, 0.05)) {
          push(
            'warning',
            'intersection',
            `${floor.name}: Walls ${a.id} and ${b.id} cross through each other.`,
            'Split intersecting walls at their junction point to ensure clean corner topology and accurate room bounds.',
            {
              floorId: floor.id,
              entityId: a.id,
              entityIds: [a.id, b.id],
              entityLabel: `${a.id} × ${b.id}`,
              code: 'WALL_INTERSECTION',
            },
          );
        }
      }
    }

    // 4. Room boundary validation, realistic dimensions check, & overlap detection
    for (const room of floor.rooms) {
      const area = computePolygonArea(room.boundary);
      const rb = computeRoomBounds(room.boundary);
      const minSpan = Math.min(rb.width, rb.depth);
      if (room.boundary.length < 3 || area < 0.25) {
        push(
          'error',
          'room_boundary',
          `${floor.name}: Room "${room.name}" has an invalid or degenerate polygon (${area.toFixed(2)} m²).`,
          'Redefine at least 3 distinct perimeter vertices forming a closed area.',
          {
            floorId: floor.id,
            entityId: room.id,
            entityIds: [room.id],
            roomId: room.id,
            entityLabel: room.name,
            code: 'INVALID_ROOM_POLYGON',
            measurements: { areaSqm: Number(area.toFixed(3)), vertexCount: room.boundary.length },
          },
        );
      } else {
        const isEst = room.dimensionsEstimated ?? !building.calibration.isCalibrated;
        const estSuffix = isEst ? ' [estimated]' : '';
        const dimMeasurements = {
          widthMeters: Number(rb.width.toFixed(2)),
          depthMeters: Number(rb.depth.toFixed(2)),
          areaSqm: Number(area.toFixed(2)),
          minSpanMeters: Number(minSpan.toFixed(2)),
        };
        // Realistic minimum dimension checks per room type
        if (room.type === 'bedroom' && (minSpan < 2.1 || area < 6.5)) {
          push(
            minSpan < 1.8 || area < 5.0 ? 'error' : 'warning',
            'dimensions',
            `${floor.name}: Bedroom "${room.name}" appears cramped (${rb.width.toFixed(2)}×${rb.depth.toFixed(2)} m, ${area.toFixed(1)} m²)${estSuffix}.`,
            'Check floor plan proportions or calibrate scale so bedrooms remain usable (typically ≥ 2.4 m wide).',
            { floorId: floor.id, entityId: room.id, entityIds: [room.id], roomId: room.id, entityLabel: room.name, dimensionsEstimated: isEst, code: 'ROOM_TOO_SMALL', measurements: dimMeasurements },
          );
        } else if ((room.type === 'living' || room.type === 'living_dining') && minSpan < 2.4) {
          push(
            minSpan < 2.0 ? 'error' : 'warning',
            'dimensions',
            `${floor.name}: Living space "${room.name}" is unusually narrow (${rb.width.toFixed(2)}×${rb.depth.toFixed(2)} m)${estSuffix}.`,
            'Verify drawing aspect ratio and calibrate scale using a known wall dimension.',
            { floorId: floor.id, entityId: room.id, entityIds: [room.id], roomId: room.id, entityLabel: room.name, dimensionsEstimated: isEst, code: 'ROOM_TOO_SMALL', measurements: dimMeasurements },
          );
        } else if (room.type === 'kitchen' && minSpan < 1.4) {
          push(
            minSpan < 1.1 ? 'error' : 'warning',
            'dimensions',
            `${floor.name}: Kitchen "${room.name}" is too narrow (${rb.width.toFixed(2)}×${rb.depth.toFixed(2)} m)${estSuffix}.`,
            'Ensure clear aisle space in front of kitchen counters (≥ 1.5 m recommended).',
            { floorId: floor.id, entityId: room.id, entityIds: [room.id], roomId: room.id, entityLabel: room.name, dimensionsEstimated: isEst, code: 'ROOM_TOO_SMALL', measurements: dimMeasurements },
          );
        } else if ((room.type === 'bathroom' || room.type === 'toilet') && minSpan < 1.0) {
          push(
            minSpan < 0.85 ? 'error' : 'warning',
            'dimensions',
            `${floor.name}: Bathroom "${room.name}" is too narrow (${rb.width.toFixed(2)}×${rb.depth.toFixed(2)} m)${estSuffix}.`,
            'Confirm actual bathroom width from the drawing or calibrate scale.',
            { floorId: floor.id, entityId: room.id, entityIds: [room.id], roomId: room.id, entityLabel: room.name, dimensionsEstimated: isEst, code: 'ROOM_TOO_SMALL', measurements: dimMeasurements },
          );
        } else if (room.type === 'corridor' && minSpan < 0.8) {
          push(
            'warning',
            'dimensions',
            `${floor.name}: Corridor "${room.name}" is narrower than 0.80 m (${minSpan.toFixed(2)} m)${estSuffix}.`,
            'Widen passage or check wall spacing for comfortable walking clearance.',
            { floorId: floor.id, entityId: room.id, entityIds: [room.id], roomId: room.id, entityLabel: room.name, dimensionsEstimated: isEst, code: 'ROOM_TOO_SMALL', measurements: dimMeasurements },
          );
        }
      }
      if (room.type === 'unclassified') {
        push(
          'info',
          'room_boundary',
          `${floor.name}: "${room.name}" is unclassified and needs manual room verification.`,
          'Open the room editor in AI Architect to assign its actual room type from the drawing.',
          { floorId: floor.id, entityId: room.id, entityIds: [room.id], roomId: room.id, entityLabel: room.name, code: 'UNCLASSIFIED_ROOM' },
        );
      }
    }

    for (let i = 0; i < floor.rooms.length; i++) {
      for (let j = i + 1; j < floor.rooms.length; j++) {
        const rA = floor.rooms[i];
        const rB = floor.rooms[j];
        const ov = computeRoomInteriorOverlapArea(rA.boundary, rB.boundary, 0.05, 0.25);
        if (ov.isMeaningful) {
          push(
            'error',
            'room_boundary',
            `${floor.name}: Rooms "${rA.name}" and "${rB.name}" overlap by ${ov.areaSqm.toFixed(2)} m².`,
            'Trim the overlapping room polygon vertices so spaces share walls without overlapping slabs.',
            {
              floorId: floor.id,
              entityId: rA.id,
              entityIds: [rA.id, rB.id],
              roomId: rA.id,
              neighborRoomId: rB.id,
              neighborRoomName: rB.name,
              entityLabel: `${rA.name} / ${rB.name}`,
              code: 'ROOM_OVERLAP',
              measurements: {
                overlapAreaSqm: ov.areaSqm,
                maxEncroachmentMeters: ov.maxDepthMeters,
              },
            },
          );
        }
      }
    }

    // 5. Door-to-wall alignment & 6. Window-to-wall alignment
    const opsByWall = new Map<string, typeof floor.openings>();
    for (const op of floor.openings) {
      const wall = floor.walls.find((w) => w.id === op.wallId);
      const isWindow = op.type === 'window' || op.type === 'vent';
      const category: ValidationCategory = isWindow ? 'window_alignment' : 'door_alignment';
      if (!wall) {
        push(
          'error',
          category,
          `${floor.name}: Opening "${op.label ?? op.id}" references missing wall "${op.wallId}".`,
          'Re-attach this opening to an existing host wall on the same floor.',
          {
            floorId: floor.id,
            entityId: op.id,
            entityIds: [op.id, op.wallId],
            entityLabel: op.label ?? op.id,
            code: 'OPENING_MISSING_WALL',
          },
        );
        continue;
      }
      const list = opsByWall.get(wall.id) ?? [];
      list.push(op);
      opsByWall.set(wall.id, list);

      const len = wallLength(wall);
      if (op.offsetAlongWall - op.width * 0.5 < -0.02 || op.offsetAlongWall + op.width * 0.5 > len + 0.02) {
        push(
          'error',
          category,
          `${floor.name}: "${op.label ?? op.id}" extends beyond host wall ${wall.id} (${len.toFixed(2)} m).`,
          'Adjust opening offset or reduce width so jambs sit inside the host wall length.',
          {
            floorId: floor.id,
            entityId: op.id,
            entityIds: [op.id, wall.id],
            entityLabel: op.label ?? op.id,
            code: 'OPENING_OUT_OF_BOUNDS',
            measurements: {
              openingWidthMeters: op.width,
              offsetAlongWallMeters: op.offsetAlongWall,
              wallLengthMeters: Number(len.toFixed(3)),
            },
          },
        );
      }
      if (op.sillHeight + op.height > wall.height + 0.02) {
        push(
          'error',
          category,
          `${floor.name}: "${op.label ?? op.id}" head height (${(op.sillHeight + op.height).toFixed(2)} m) exceeds wall height (${wall.height.toFixed(2)} m).`,
          'Reduce opening height/sill height or increase floor ceiling height.',
          {
            floorId: floor.id,
            entityId: op.id,
            entityIds: [op.id, wall.id],
            entityLabel: op.label ?? op.id,
            code: 'OPENING_HEAD_HEIGHT_EXCEEDED',
            measurements: {
              headHeightMeters: Number((op.sillHeight + op.height).toFixed(3)),
              wallHeightMeters: wall.height,
            },
          },
        );
      }

      const isPassage = op.type === 'door' || op.type === 'sliding_door' || op.type === 'archway' || op.type === 'gate';
      if (isPassage) {
        // Track entrances strictly on genuine exterior-perimeter ground-floor walls
        // (ignores interior partitions wrongly marked isExternal in legacy/overlapping walls).
        if (
          floor.level === sortedFloors[0].level &&
          (op.isEntrance === true || isOpeningOnExteriorPerimeter(wall, op, floor))
        ) {
          entranceOpeningIds.push(op.id);
          for (const r of floor.rooms) {
            if (r.openingIds?.includes(op.id) || op.connectsRooms?.includes(r.id)) {
              entranceSeedRoomIds.add(r.id);
            }
          }
        }
        // Flag uncertain doors for review with explicit source provenance
        if (op.reviewRequired || op.source === 'unknown' || op.confidence < 0.6) {
          reviewDoorIds.push(op.id);
          push(
            'warning',
            'door_alignment',
            `${floor.name}: Door "${op.label ?? op.id}" (${op.source}) needs manual review (${Math.round(op.confidence * 100)}% confidence).`,
            op.reviewReason ?? 'Confirm this door location, width, and swing direction against the uploaded drawing.',
            {
              floorId: floor.id,
              entityId: op.id,
              entityIds: [op.id, wall.id],
              entityLabel: op.label ?? op.id,
              openingSource: op.source,
              code: 'DOOR_REVIEW_REQUIRED',
              measurements: { confidence: Number(op.confidence.toFixed(3)) },
            },
          );
        }
        // Verify NO other wall runs through or collinearly seals this door opening
        const seg = getOpeningWorldSegment(wall, op);
        if (seg) {
          for (const otherWall of floor.walls) {
            if (otherWall.id === wall.id) continue;
            const crossesOpening = segmentsProperlyIntersect(seg.start, seg.end, otherWall.start, otherWall.end, 0.03);
            const sealedLen = collinearOverlapLength(seg.start, seg.end, otherWall.start, otherWall.end, 0.1);
            const sealedCollinear = sealedLen >= 0.25;
            if (crossesOpening || sealedCollinear) {
              push(
                'error',
                'door_alignment',
                `${floor.name}: Wall ${otherWall.id} overlaps and blocks door "${op.label ?? op.id}".`,
                'Remove or split the blocking wall segment so the doorway cutout stays open.',
                {
                  floorId: floor.id,
                  entityId: op.id,
                  entityIds: [op.id, otherWall.id, wall.id],
                  entityLabel: op.label ?? op.id,
                  code: 'DOOR_BLOCKED_BY_WALL',
                  measurements: {
                    collinearOverlapMeters: Number(sealedLen.toFixed(3)),
                    crossesOpening: crossesOpening ? 1 : 0,
                  },
                },
              );
            }
          }
        }
      }
    }

    // Check overlapping openings hosted on the same wall
    opsByWall.forEach((list, wallId) => {
      const sorted = [...list].sort((a, b) => a.offsetAlongWall - b.offsetAlongWall);
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1];
        const curr = sorted[i];
        const prevEnd = prev.offsetAlongWall + prev.width * 0.5;
        const currStart = curr.offsetAlongWall - curr.width * 0.5;
        if (currStart < prevEnd - 0.02) {
          const category: ValidationCategory =
            curr.type === 'window' || curr.type === 'vent' ? 'window_alignment' : 'door_alignment';
          push(
            'error',
            category,
            `${floor.name}: Openings "${prev.label ?? prev.id}" and "${curr.label ?? curr.id}" overlap on wall ${wallId}.`,
            'Slide one opening along the wall to leave at least 0.10 m pier clearance.',
            {
              floorId: floor.id,
              entityId: curr.id,
              entityIds: [prev.id, curr.id, wallId],
              entityLabel: curr.label ?? curr.id,
              code: 'OVERLAPPING_OPENINGS',
              measurements: { overlapMeters: Number((prevEnd - currStart).toFixed(3)) },
            },
          );
        }
      }
    });

    // 9. Structural column validation
    for (const col of floor.columns) {
      if (col.height < floor.height - 0.1 || col.width <= 0.08 || col.depth <= 0.08) {
        push(
          'warning',
          'structural',
          `${floor.name}: Column ${col.id} dimensions appear undersized (${col.width.toFixed(2)}×${col.depth.toFixed(2)}×${col.height.toFixed(2)} m).`,
          'Confirm structural column size and match floor clear height.',
          {
            floorId: floor.id,
            entityId: col.id,
            entityIds: [col.id],
            entityLabel: col.id,
            code: 'COLUMN_UNDERSIZED',
            measurements: {
              widthMeters: col.width,
              depthMeters: col.depth,
              heightMeters: col.height,
              floorHeightMeters: floor.height,
            },
          },
        );
      }
    }

    // 10. Furniture SAT-OBB collision, exact polygon containment, floating, doorway swing/strip & circulation validation
    const solidFurniture = floor.furniture.filter(
      (it) => it.category !== 'rug' && it.category !== 'curtains',
    );
    const roomCoverageArea = new Map<string, number>();
    for (const item of floor.furniture) {
      const room = floor.rooms.find((r) => r.id === item.roomId);
      if (!room) {
        push(
          'error',
          'furniture',
          `${floor.name}: "${item.name}" references missing room "${item.roomId}".`,
          'Assign this asset to a valid room or remove it.',
          { floorId: floor.id, entityId: item.id, entityLabel: item.name, code: 'OUT_OF_BOUNDS' },
        );
        continue;
      }
      if ((item.elevationOffset ?? 0) < -0.02 || (item.elevationOffset ?? 0) > 1.8) {
        push(
          'warning',
          'furniture',
          `${floor.name}: "${item.name}" has unusual vertical offset (${(item.elevationOffset ?? 0).toFixed(2)} m).`,
          'Reset elevation offset to 0.00 m so floor-standing assets rest flush on the slab.',
          { floorId: floor.id, entityId: item.id, entityLabel: item.name },
        );
      }
      const obb = furnitureToOBB(item);
      if (!isPointInPolygon(item.position, room.boundary)) {
        push(
          'error',
          'furniture',
          `${floor.name}: "${item.name}" sits outside room "${room.name}" polygon.`,
          'Move this item inside the room boundary or run Layout Repair.',
          { floorId: floor.id, entityId: item.id, roomId: room.id, entityLabel: item.name, code: 'OUT_OF_BOUNDS' },
        );
      } else if (
        isSolidFurniture(item) &&
        !obbInsidePolygon(obb, room.boundary, 0.04)
      ) {
        push(
          'warning',
          'furniture',
          `${floor.name}: "${item.name}" footprint extends past the wall edge of "${room.name}".`,
          'Nudge the item away from the corner or pick a more compact asset.',
          { floorId: floor.id, entityId: item.id, roomId: room.id, entityLabel: item.name, code: 'OUT_OF_BOUNDS' },
        );
      }

      if (isSolidFurniture(item) && item.category !== 'car') {
        const prev = roomCoverageArea.get(room.id) ?? 0;
        roomCoverageArea.set(room.id, prev + item.dimensions.width * item.dimensions.depth);
      }
    }

    // Check furniture blocking oriented inward door swing & doorway walking strips
    for (const op of floor.openings) {
      if (op.type !== 'door' && op.type !== 'sliding_door' && op.type !== 'archway' && op.type !== 'gate') continue;
      const wall = floor.walls.find((w) => w.id === op.wallId);
      if (!wall) continue;
      const adjacentRooms = floor.rooms.filter(
        (r) => r.openingIds?.includes(op.id) || op.connectsRooms?.includes(r.id),
      );
      const primaryRoom = adjacentRooms[0];
      const swingOBB = getOrientedDoorSwingOBB(wall, op, primaryRoom);
      const stripOBB = getOrientedDoorwayStripOBB(wall, op, op.type === 'door' ? 0.65 : 0.52, primaryRoom);
      const oppStripOBB =
        adjacentRooms.length >= 2
          ? getOrientedDoorwayStripOBB(wall, op, op.type === 'door' ? 0.65 : 0.52, adjacentRooms[1])
          : null;

      for (const item of solidFurniture) {
        if (item.category === 'car') continue;
        const itemOBB = furnitureToOBB(item);
        const swingArea = swingOBB && obbOverlapSAT(itemOBB, swingOBB, 0.01).overlapping
          ? obbIntersectionArea(itemOBB, swingOBB)
          : 0;
        const stripArea = stripOBB && obbOverlapSAT(itemOBB, stripOBB, 0.01).overlapping
          ? obbIntersectionArea(itemOBB, stripOBB)
          : 0;
        const oppArea = oppStripOBB && obbOverlapSAT(itemOBB, oppStripOBB, 0.01).overlapping
          ? obbIntersectionArea(itemOBB, oppStripOBB)
          : 0;
        const bestArea = Math.max(swingArea, stripArea, oppArea);
        if (bestArea >= 0.09) {
          const isSwing = swingArea >= stripArea && swingArea >= oppArea && swingArea >= 0.09;
          push(
            'error',
            'circulation',
            `${floor.name}: "${item.name}" blocks door "${op.label ?? op.id}" (${op.source}) ${isSwing ? 'swing' : 'clearance'} (~${bestArea.toFixed(2)} m²).`,
            'Reposition or remove the blocking furniture to restore clear door swing and walking access.',
            {
              floorId: floor.id,
              entityId: item.id,
              roomId: item.roomId,
              entityLabel: item.name,
              openingSource: op.source,
              code: isSwing ? 'DOOR_SWING_BLOCKED' : 'DOORWAY_BLOCKED',
            },
          );
        }
      }
    }

    // Check pairwise SAT OBB collisions & tight walking gaps inside each room
    for (let i = 0; i < solidFurniture.length; i++) {
      for (let j = i + 1; j < solidFurniture.length; j++) {
        const a = solidFurniture[i];
        const b = solidFurniture[j];
        if (a.roomId !== b.roomId) continue;
        const obbA = furnitureToOBB(a);
        const obbB = furnitureToOBB(b);
        const sat = obbOverlapSAT(obbA, obbB, 0.01);
        const area = sat.overlapping ? obbIntersectionArea(obbA, obbB) : 0;
        if (area >= 0.08) {
          push(
            'error',
            'furniture',
            `${floor.name}: Furniture collision between "${a.name}" and "${b.name}" (~${area.toFixed(2)} m² overlap).`,
            'Reposition one of the items in 3D Studio or run Layout Repair for this room.',
            { floorId: floor.id, entityId: a.id, roomId: a.roomId, entityLabel: `${a.name} / ${b.name}`, code: 'ITEM_OVERLAP' },
          );
        } else if (
          !areFurniturePaired(a.category, b.category) &&
          a.category !== 'planter' &&
          b.category !== 'planter' &&
          a.category !== 'floor_lamp' &&
          b.category !== 'floor_lamp'
        ) {
          const gap = obbGapDistance(obbA, obbB);
          // Warn only on tight pinch points between major items (ignore touching against same wall if < 0.08m side-by-side)
          if (gap > 0.08 && gap < 0.35) {
            push(
              'warning',
              'circulation',
              `${floor.name}: Tight walking gap (${gap.toFixed(2)} m) between "${a.name}" and "${b.name}".`,
              'Leave at least 0.55–0.75 m aisle clearance so occupants can walk comfortably.',
              { floorId: floor.id, entityId: a.id, roomId: a.roomId, entityLabel: `${a.name} / ${b.name}`, code: 'NARROW_CORRIDOR' },
            );
          }
        }
      }
    }

    // 10b. Bounded chamfer circulation grid: through-routes, isolated floor, narrow corridors, item reachability, overcrowding
    for (const room of floor.rooms) {
      if (room.type === 'parking') continue;
      const roomItems = floor.furniture.filter((it) => it.roomId === room.id);
      const roomArea = computePolygonArea(room.boundary);
      const covered = roomCoverageArea.get(room.id) ?? 0;
      if (roomArea >= 4.0 && covered / roomArea > 0.60) {
        push(
          'warning',
          'circulation',
          `${floor.name}: Room "${room.name}" is overcrowded (${Math.round((covered / roomArea) * 100)}% floor coverage).`,
          'Remove or downsize furniture to keep coverage under 60% for comfortable circulation.',
          { floorId: floor.id, entityId: room.id, roomId: room.id, entityLabel: room.name, code: 'OVERCROWDED' },
        );
      }

      if (roomItems.length === 0) continue;
      const isCompact = COMPACT_SERVICE_ROOMS.has(room.type);
      const comfortPath = isCompact ? SECONDARY_PATH_WIDTH : MAIN_PATH_WIDTH;
      const circ = analyzeRoomCirculation(room, floor, roomItems, {
        mainPathWidth: comfortPath,
        bodyWidth: BODY_WIDTH,
      });

      if (circ.isolatedAreaSqm > 1.0 && circ.checkedOpeningIds.length > 0) {
        push(
          'error',
          'circulation',
          `${floor.name}: "${room.name}" has ${circ.isolatedAreaSqm.toFixed(1)} m² of floor area cut off from doorways (below ${BODY_WIDTH.toFixed(2)} m walking width).`,
          'Rearrange or compact blocking furniture to restore a continuous walking path.',
          { floorId: floor.id, entityId: room.id, roomId: room.id, entityLabel: room.name, code: 'CIRCULATION_BLOCKED' },
        );
      }

      if (circ.disconnectedOpeningPairs.length > 0) {
        // Check whether disconnected at body width (critical error) vs. only comfort width (warning)
        const bodyCirc = analyzeRoomCirculation(room, floor, roomItems, {
          mainPathWidth: BODY_WIDTH,
          bodyWidth: BODY_WIDTH,
        });
        const hardBlocked = bodyCirc.disconnectedOpeningPairs.length > 0;
        const [opA, opB] = (hardBlocked ? bodyCirc : circ).disconnectedOpeningPairs[0];
        push(
          hardBlocked ? 'error' : 'warning',
          'circulation',
          `${floor.name}: Walkable route between openings "${opA}" and "${opB}" inside "${room.name}" is ${hardBlocked ? 'blocked' : `narrower than ${comfortPath.toFixed(2)} m`}.`,
          `Keep a clear ${comfortPath.toFixed(2)} m corridor connecting the doorways of "${room.name}".`,
          {
            floorId: floor.id,
            entityId: room.id,
            roomId: room.id,
            entityLabel: room.name,
            code: hardBlocked ? 'PATH_BLOCKED_THROUGH_ROOM' : 'NARROW_CORRIDOR',
          },
        );
      } else if (
        circ.narrowestCorridorMeters !== null &&
        circ.narrowestCorridorMeters < comfortPath - 0.02
      ) {
        push(
          'warning',
          'circulation',
          `${floor.name}: Narrowest walking passage inside "${room.name}" is ${circ.narrowestCorridorMeters.toFixed(2)} m (target ≥ ${comfortPath.toFixed(2)} m).`,
          'Shift furniture closer to walls to widen the primary circulation path.',
          { floorId: floor.id, entityId: room.id, roomId: room.id, entityLabel: room.name, code: 'NARROW_CORRIDOR' },
        );
      }

      if (circ.unreachableItemIds.length > 0 && !isCompact) {
        const names = circ.unreachableItemIds
          .map((id) => roomItems.find((it) => it.id === id)?.name ?? id)
          .slice(0, 3)
          .join(', ');
        push(
          'warning',
          'circulation',
          `${floor.name}: ${circ.unreachableItemIds.length} item(s) in "${room.name}" cannot be reached within arm's length (${names}).`,
          'Open a ≥ 0.55 m access gap so occupants can walk up to each item.',
          { floorId: floor.id, entityId: circ.unreachableItemIds[0], roomId: room.id, entityLabel: room.name, code: 'ITEM_UNREACHABLE' },
        );
      }
    }
  }

  // 7. Staircase alignment between consecutive floors
  for (let i = 0; i < sortedFloors.length - 1; i++) {
    const lower = sortedFloors[i];
    const upper = sortedFloors[i + 1];
    if (lower.staircases.length === 0 && upper.staircases.length === 0) continue;
    if (lower.staircases.length === 0 || upper.staircases.length === 0) {
      push(
        'warning',
        'staircase_alignment',
        `Staircase core present on only one level between ${lower.name} and ${upper.name}.`,
        'Add or link a matching vertical stairwell opening on the adjacent floor.',
        {
          floorId: upper.id,
          entityIds: [lower.id, upper.id],
          code: 'STAIRCASE_MISSING_PAIRED_LEVEL',
        },
      );
      continue;
    }
    for (const ls of lower.staircases) {
      const closest = upper.staircases.reduce((best, curr) =>
        distance2D(ls.position, curr.position) < distance2D(ls.position, best.position) ? curr : best,
      );
      const delta = distance2D(ls.position, closest.position);
      const sizeDelta = Math.max(Math.abs(ls.width - closest.width), Math.abs(ls.length - closest.length));
      if (delta > 0.25) {
        push(
          'error',
          'staircase_alignment',
          `Staircase core misaligned by ${delta.toFixed(2)} m between ${lower.name} and ${upper.name}.`,
          'Align the X/Z anchor coordinates of both staircase cores so the stairwell rises cleanly.',
          {
            floorId: upper.id,
            entityId: closest.id,
            entityIds: [ls.id, closest.id],
            entityLabel: closest.id,
            code: 'STAIRCASE_MISALIGNED',
            measurements: { offsetMeters: Number(delta.toFixed(3)) },
          },
        );
      } else if (sizeDelta > 0.25) {
        push(
          'warning',
          'staircase_alignment',
          `Staircase footprint differs by ${sizeDelta.toFixed(2)} m between ${lower.name} and ${upper.name}.`,
          'Match width and length across floors to maintain uniform stairwell headroom.',
          {
            floorId: upper.id,
            entityId: closest.id,
            entityIds: [ls.id, closest.id],
            entityLabel: closest.id,
            code: 'STAIRCASE_SIZE_MISMATCH',
            measurements: { sizeDeltaMeters: Number(sizeDelta.toFixed(3)) },
          },
        );
      }
    }
  }

  // 8. Floor footprint consistency AND X/Z alignment across levels
  for (let i = 0; i < sortedFloors.length - 1; i++) {
    const fA = floorFootprintBounds(sortedFloors[i]);
    const fB = floorFootprintBounds(sortedFloors[i + 1]);
    if (!fA || !fB) continue;
    const widthDiff = Math.abs((fB.maxX - fB.minX) - (fA.maxX - fA.minX));
    const depthDiff = Math.abs((fB.maxZ - fB.minZ) - (fA.maxZ - fA.minZ));
    const shiftX = Math.max(Math.abs(fB.minX - fA.minX), Math.abs(fB.maxX - fA.maxX));
    const shiftZ = Math.max(Math.abs(fB.minZ - fA.minZ), Math.abs(fB.maxZ - fA.maxZ));
    const edgeShift = Math.max(shiftX, shiftZ);
    const footprintMeasurements = {
      widthDiffMeters: Number(widthDiff.toFixed(3)),
      depthDiffMeters: Number(depthDiff.toFixed(3)),
      shiftXMeters: Number(shiftX.toFixed(3)),
      shiftZMeters: Number(shiftZ.toFixed(3)),
      edgeShiftMeters: Number(edgeShift.toFixed(3)),
    };
    if (shiftX > 1.5 || shiftZ > 1.5 || widthDiff > 1.2 || depthDiff > 1.2) {
      push(
        shiftX > 2.5 || shiftZ > 2.5 ? 'error' : 'warning',
        'footprint',
        `${sortedFloors[i + 1].name} footprint is misaligned with ${sortedFloors[i].name} (ΔW ${widthDiff.toFixed(2)} m, ΔD ${depthDiff.toFixed(2)} m, edge shift ${edgeShift.toFixed(2)} m).`,
        'Align upper-floor exterior walls to the Ground Floor footprint unless intentional cantilevers exist.',
        {
          floorId: sortedFloors[i + 1].id,
          entityIds: [sortedFloors[i].id, sortedFloors[i + 1].id],
          code: 'FLOOR_MISALIGNMENT',
          measurements: footprintMeasurements,
        },
      );
    } else if (widthDiff > 0.25 || depthDiff > 0.25) {
      push(
        'info',
        'footprint',
        `${sortedFloors[i + 1].name} projects slightly beyond ${sortedFloors[i].name} (ΔW ${widthDiff.toFixed(2)} m, ΔD ${depthDiff.toFixed(2)} m).`,
        'Acceptable for architectural overhangs above verandahs or porticos; verify against structural beams.',
        {
          floorId: sortedFloors[i + 1].id,
          entityIds: [sortedFloors[i].id, sortedFloors[i + 1].id],
          code: 'FLOOR_PROJECTION',
          measurements: footprintMeasurements,
        },
      );
    }
  }

  // Flag unusually elongated single-floor or overall building footprints (non-mutating diagnostic)
  for (const floor of sortedFloors) {
    const fb = floorFootprintBounds(floor);
    if (!fb) continue;
    const fw = fb.maxX - fb.minX;
    const fd = fb.maxZ - fb.minZ;
    const minDim = Math.min(fw, fd);
    const maxDim = Math.max(fw, fd);
    if (minDim > 0.5 && maxDim / minDim > 2.6) {
      const ratio = maxDim / minDim;
      push(
        'warning',
        'footprint',
        `${floor.name} footprint is unusually elongated (${fw.toFixed(2)} m × ${fd.toFixed(2)} m, ratio ${ratio.toFixed(2)}:1).`,
        'Verify that extracted rooms match the source floor plan aspect ratio before calibrating or rebuilding.',
        {
          floorId: floor.id,
          entityIds: [floor.id],
          code: 'FOOTPRINT_ASPECT_RATIO',
          measurements: {
            widthMeters: Number(fw.toFixed(2)),
            depthMeters: Number(fd.toFixed(2)),
            aspectRatio: Number(ratio.toFixed(2)),
          },
        },
      );
    }
  }

  // 11. External entrance check & full-building BFS room reachability
  const allRooms = sortedFloors.flatMap((f) => f.rooms);
  const allRoomIds = new Set(allRooms.map((r) => r.id));
  const reachable = new Set<string>();
  const adjacency = new Map<string, Set<string>>();

  for (const r of allRooms) {
    adjacency.set(r.id, new Set(r.connectedRooms.filter((cid) => allRoomIds.has(cid))));
  }
  // Connect staircase rooms across consecutive floors when aligned
  for (let i = 0; i < sortedFloors.length - 1; i++) {
    const lower = sortedFloors[i];
    const upper = sortedFloors[i + 1];
    for (const ls of lower.staircases) {
      const match = upper.staircases.find((us) => distance2D(ls.position, us.position) <= 1.5);
      if (!match) continue;
      const lowerStairRooms = lower.rooms.filter(
        (r) => r.type === 'staircase' || isPointInPolygon({ x: ls.position.x + ls.width * 0.5, z: ls.position.z + ls.length * 0.5 }, r.boundary),
      );
      const upperStairRooms = upper.rooms.filter(
        (r) => r.type === 'staircase' || isPointInPolygon({ x: match.position.x + match.width * 0.5, z: match.position.z + match.length * 0.5 }, r.boundary),
      );
      for (const lr of lowerStairRooms) {
        for (const ur of upperStairRooms) {
          adjacency.get(lr.id)?.add(ur.id);
          adjacency.get(ur.id)?.add(lr.id);
        }
      }
    }
  }

  if (sortedFloors.length > 0 && sortedFloors[0].rooms.length > 0) {
    if (entranceOpeningIds.length === 0) {
      push(
        'error',
        'connectivity',
        `${sortedFloors[0].name}: Missing external entrance door.`,
        'Add or mark at least one external entrance door in AI Architect before building the 3D house.',
        {
          floorId: sortedFloors[0].id,
          entityIds: [sortedFloors[0].id],
          code: 'MISSING_ENTRANCE',
        },
      );
    }

    const queue: string[] = Array.from(entranceSeedRoomIds);
    for (const sid of queue) reachable.add(sid);
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const next of adjacency.get(curr) ?? []) {
        if (!reachable.has(next)) {
          reachable.add(next);
          queue.push(next);
        }
      }
    }

    // Also treat open-air parking/verandah rooms on ground floor as externally approachable
    for (const r of sortedFloors[0].rooms) {
      if (r.type === 'parking' || r.type === 'verandah') {
        reachable.add(r.id);
      }
    }
  }

  const unreachableRoomIds: string[] = [];
  if (entranceOpeningIds.length > 0) {
    for (const floor of sortedFloors) {
      for (const r of floor.rooms) {
        if (reachable.has(r.id)) continue;
        unreachableRoomIds.push(r.id);
        const isEnclosedHabitable = r.type !== 'balcony' && r.type !== 'utility';
        const shared = findSharedWallsForRoom(r, floor, reachable);
        const best = shared[0];
        const extraMsg = best
          ? ` Shared wall ${best.wall.id} (${best.length.toFixed(2)} m) with "${best.neighbor.name}" has ${best.hasOpening ? `an unlinked ${best.openingSource ?? 'existing'} opening` : 'no door opening'}.`
          : '';
        const suggestion = best
          ? `Add or confirm a door opening on wall ${best.wall.id} between "${r.name}" and "${best.neighbor.name}" (${best.length.toFixed(2)} m shared wall).`
          : 'Add an internal door connecting this space to an adjacent hallway or living area.';
        push(
          isEnclosedHabitable ? 'error' : 'warning',
          'connectivity',
          `${floor.name}: Room "${r.name}" is unreachable — no walkable door path from the main entrance.${extraMsg}`,
          suggestion,
          {
            floorId: floor.id,
            entityId: r.id,
            entityIds: best ? [r.id, best.neighbor.id, best.wall.id] : [r.id],
            roomId: r.id,
            entityLabel: r.name,
            suggestedWallId: best?.wall.id,
            suggestedWallLength: best?.length,
            neighborRoomId: best?.neighbor.id,
            neighborRoomName: best?.neighbor.name,
            openingSource: best?.openingSource,
            code: 'ROOM_UNREACHABLE',
            ...(best ? { measurements: { sharedWallLengthMeters: best.length } } : {}),
          },
        );
      }
    }
  } else {
    for (const floor of sortedFloors) {
      if (floor.rooms.length < 2) continue;
      for (const r of floor.rooms) {
        if (r.type === 'parking' || r.type === 'verandah') continue;
        if ((adjacency.get(r.id)?.size ?? 0) === 0) {
          unreachableRoomIds.push(r.id);
          const shared = findSharedWallsForRoom(r, floor);
          const best = shared[0];
          const extraMsg = best
            ? ` Shared wall ${best.wall.id} (${best.length.toFixed(2)} m) with "${best.neighbor.name}" has no usable door.`
            : '';
          push(
            r.type !== 'balcony' && r.type !== 'utility' ? 'error' : 'warning',
            'connectivity',
            `${floor.name}: Room "${r.name}" is unreachable and disconnected (0 doors).${extraMsg}`,
            best
              ? `Add a door opening on wall ${best.wall.id} connecting "${r.name}" and "${best.neighbor.name}".`
              : 'Add an internal door connecting this room to an adjacent space.',
            {
              floorId: floor.id,
              entityId: r.id,
              entityIds: best ? [r.id, best.neighbor.id, best.wall.id] : [r.id],
              roomId: r.id,
              entityLabel: r.name,
              suggestedWallId: best?.wall.id,
              suggestedWallLength: best?.length,
              neighborRoomId: best?.neighbor.id,
              neighborRoomName: best?.neighbor.name,
              code: 'ROOM_UNREACHABLE',
              ...(best ? { measurements: { sharedWallLengthMeters: best.length } } : {}),
            },
          );
        }
      }
    }
  }

  // 11b. Entrance-independent connected-component detection
  // Identifies disconnected multi-room islands even when no entrance door is flagged,
  // while excluding legitimate externally approachable spaces (parking, verandah).
  const isExemptIsolatedType = (type: string): boolean => type === 'parking' || type === 'verandah';
  const eligibleRooms = allRooms.filter((r) => !isExemptIsolatedType(r.type));
  if (eligibleRooms.length >= 2) {
    const eligibleIds = new Set(eligibleRooms.map((r) => r.id));
    const roomById = new Map(allRooms.map((r) => [r.id, r]));
    const visitedComp = new Set<string>();
    const components: string[][] = [];
    for (const r of eligibleRooms) {
      if (visitedComp.has(r.id)) continue;
      const comp: string[] = [];
      const q: string[] = [r.id];
      visitedComp.add(r.id);
      while (q.length > 0) {
        const cur = q.shift()!;
        comp.push(cur);
        for (const nxt of adjacency.get(cur) ?? []) {
          if (eligibleIds.has(nxt) && !visitedComp.has(nxt)) {
            visitedComp.add(nxt);
            q.push(nxt);
          }
        }
      }
      components.push(comp);
    }

    if (components.length > 1) {
      // Pick the primary component: prefer one containing an entrance seed, else largest component.
      let primaryIdx = 0;
      if (entranceSeedRoomIds.size > 0) {
        const entIdx = components.findIndex((c) => c.some((id) => entranceSeedRoomIds.has(id)));
        if (entIdx >= 0) primaryIdx = entIdx;
      } else {
        for (let i = 1; i < components.length; i++) {
          if (components[i].length > components[primaryIdx].length) primaryIdx = i;
        }
      }
      const primaryComp = components[primaryIdx];
      const primaryFirst = roomById.get(primaryComp[0]);
      const primaryFloorName = sortedFloors.find((f) => f.id === primaryFirst?.floorId)?.name ?? 'Floor';

      for (let i = 0; i < components.length; i++) {
        if (i === primaryIdx) continue;
        const comp = components[i];
        // When an entrance exists, single-room unreachable items are already reported via ROOM_UNREACHABLE.
        // Emit DISCONNECTED_ROOM_COMPONENT for multi-room islands unconditionally, and for any non-primary
        // component when no entrance is designated (skipping lone rooms already flagged by the 0-door check).
        if (comp.length < 2) continue;
        const compRooms = comp.map((id) => roomById.get(id)!).filter(Boolean);
        const firstRoom = compRooms[0];
        const compFloorName = sortedFloors.find((f) => f.id === firstRoom.floorId)?.name ?? primaryFloorName;
        const compNames = compRooms.map((rm) => rm.name).join(', ');
        for (const id of comp) {
          if (!unreachableRoomIds.includes(id)) unreachableRoomIds.push(id);
        }
        push(
          compRooms.some((rm) => rm.type !== 'balcony' && rm.type !== 'utility') ? 'error' : 'warning',
          'connectivity',
          `${compFloorName}: Disconnected room group (${comp.length} rooms: ${compNames}) has no door, archway, or open-boundary connection to the primary layout (${primaryComp.length} rooms).`,
          'Add or confirm a door, archway, or open passage linking this room group to the rest of the building.',
          {
            floorId: firstRoom.floorId,
            entityId: firstRoom.id,
            entityIds: comp,
            roomId: firstRoom.id,
            entityLabel: compNames,
            code: 'DISCONNECTED_ROOM_COMPONENT',
            measurements: {
              componentSize: comp.length,
              componentCount: components.length,
              primaryComponentSize: primaryComp.length,
            },
          },
        );
      }
    }
  }

  const estimatedRoomIds = allRooms
    .filter((r) => r.dimensionsEstimated ?? !building.calibration.isCalibrated)
    .map((r) => r.id);

  if (!building.calibration.isCalibrated) {
    push(
      'info',
      'footprint',
      `Scale calibration not yet confirmed — ${estimatedRoomIds.length}/${allRooms.length} room dimension(s) are proportional estimates (${building.footprint.width.toFixed(2)} m × ${building.footprint.depth.toFixed(2)} m).`,
      'Enter one known real-world measurement (room span or overall building width/depth) in AI Architect Scale Calibration.',
      {
        dimensionsEstimated: true,
        code: 'SCALE_UNCALIBRATED',
        measurements: {
          estimatedRooms: estimatedRoomIds.length,
          totalRooms: allRooms.length,
          footprintWidthMeters: building.footprint.width,
          footprintDepthMeters: building.footprint.depth,
        },
      },
    );
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const infoCount = issues.filter((i) => i.severity === 'info').length;

  return {
    timestamp: new Date().toISOString(),
    issues,
    errorCount,
    warningCount,
    infoCount,
    isValid: errorCount === 0,
    connectivity: {
      entranceOpeningIds,
      reachableRoomIds: Array.from(reachable),
      unreachableRoomIds,
      reviewDoorIds,
      estimatedRoomIds,
    },
  };
}
