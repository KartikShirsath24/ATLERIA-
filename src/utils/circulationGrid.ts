import { Floor, FurnitureCategory, FurnitureItem, Opening, Point2D, Room } from '../types/architecture';
import {
  OBB2D,
  collinearOverlapLength,
  computeRoomBounds,
  distancePointToOBB,
  getOBBAABB,
  getOpeningAccessPoint,
  getOpeningWorldSegment,
  isPointInPolygon,
  pointInOBB,
} from './geometryMath';

// Chamfer weights for a 3x3 neighbourhood minimizing max error vs true Euclidean distance
const ORTH_WEIGHT = 0.9619;
const DIAG_WEIGHT = 1.3604;

// Architectural circulation constants (metres)
export const DEFAULT_GRID_RESOLUTION = 0.05; // 5 cm nominal cell size
export const MAX_GRID_CELLS = 16000;         // Keeps memory < 250 KB and runtime low on laptops
export const MAIN_PATH_WIDTH = 0.90;         // Comfortable primary corridor (m)
export const SECONDARY_PATH_WIDTH = 0.60;    // Minimum access to a single item (m)
export const BODY_WIDTH = 0.55;              // Minimum passable human squeeze (m)
export const REACH_DISTANCE = 0.45;          // Arm's-reach distance to count an item reachable (m)

const NON_BLOCKING_CATEGORIES = new Set<FurnitureCategory>([
  'rug',
  'curtains',
  'wall_art',
  'mirror',
]);

export interface CirculationGrid {
  resolution: number;
  originX: number;
  originZ: number;
  cols: number;
  rows: number;
  /** 1 = inside room polygon and unoccupied by solid furniture, 0 = blocked/outside */
  free: Uint8Array;
  /** Distance in metres to nearest blocked cell / room wall */
  distance: Float32Array;
}

export interface RoomCirculationOptions {
  mainPathWidth?: number;
  bodyWidth?: number;
  reachDistance?: number;
  resolution?: number;
  maxCells?: number;
}

export interface RoomCirculationReport {
  ok: boolean;
  resolution: number;
  gridCells: number;
  checkedOpeningIds: string[];
  unreachableOpeningIds: string[];
  disconnectedOpeningPairs: Array<[string, string]>;
  narrowestCorridorMeters: number | null;
  reachableFloorRatio: number;
  isolatedAreaSqm: number;
  unreachableItemIds: string[];
}

export function furnitureToOBB(item: FurnitureItem): OBB2D {
  return {
    center: item.position,
    width: item.dimensions.width,
    depth: item.dimensions.depth,
    rotation: item.rotation,
  };
}

export function isSolidFurniture(item: FurnitureItem): boolean {
  return !NON_BLOCKING_CATEGORIES.has(item.category);
}

/**
 * Finds all passage openings (door, sliding_door, archway, gate) attached to a room.
 */
export function getRoomPassageOpenings(room: Room, floor: Floor): Opening[] {
  const result: Opening[] = [];
  const seen = new Set<string>();

  for (const op of floor.openings) {
    if (
      op.type !== 'door' &&
      op.type !== 'sliding_door' &&
      op.type !== 'archway' &&
      op.type !== 'gate'
    ) {
      continue;
    }
    if (seen.has(op.id)) continue;

    const wall = floor.walls.find((w) => w.id === op.wallId);
    if (!wall) continue;
    const seg = getOpeningWorldSegment(wall, op);
    if (!seg) continue;

    // Verify spatially that THIS opening segment actually lies on room.boundary
    // (prevents multi-room exterior walls from leaking neighbor rooms' doors/sliders).
    const b = room.boundary;
    let touches = false;
    for (let i = 0; i < b.length; i++) {
      const a1 = b[i];
      const a2 = b[(i + 1) % b.length];
      if (collinearOverlapLength(seg.start, seg.end, a1, a2, 0.16) >= 0.25) {
        touches = true;
        break;
      }
    }
    if (touches) {
      seen.add(op.id);
      result.push(op);
    }
  }

  return result;
}

/**
 * Computes an adaptive grid resolution bounded by `maxCells` so very large halls
 * or multi-wing living areas stay fast and memory-safe on integrated-GPU laptops.
 */
export function computeAdaptiveResolution(
  width: number,
  depth: number,
  preferred = DEFAULT_GRID_RESOLUTION,
  maxCells = MAX_GRID_CELLS,
): number {
  const safeW = Math.max(0.2, width);
  const safeD = Math.max(0.2, depth);
  const estCells = (safeW / preferred) * (safeD / preferred);
  if (estCells <= maxCells) return preferred;
  const scaled = Math.sqrt((safeW * safeD) / maxCells);
  return Math.min(0.25, Math.max(preferred, Number(scaled.toFixed(3))));
}

/**
 * Rasterizes a room polygon and its solid furniture onto a bounded 2D grid,
 * then computes a two-pass chamfer distance-to-obstacle field (in metres).
 */
export function buildCirculationGrid(
  room: Room,
  items: FurnitureItem[],
  options?: { resolution?: number; maxCells?: number },
): CirculationGrid | null {
  if (room.boundary.length < 3) return null;
  const b = computeRoomBounds(room.boundary);
  if (b.width < 0.2 || b.depth < 0.2) return null;

  const resolution = computeAdaptiveResolution(
    b.width,
    b.depth,
    options?.resolution ?? DEFAULT_GRID_RESOLUTION,
    options?.maxCells ?? MAX_GRID_CELLS,
  );
  const cols = Math.max(2, Math.ceil(b.width / resolution));
  const rows = Math.max(2, Math.ceil(b.depth / resolution));
  const total = cols * rows;
  const free = new Uint8Array(total);
  const dist = new Float32Array(total);

  // Precompute oriented boxes & AABBs once to avoid per-cell trig
  const solids = items
    .filter((it) => it.roomId === room.id && isSolidFurniture(it) && it.category !== 'car')
    .map((it) => {
      const obb = furnitureToOBB(it);
      return { obb, aabb: getOBBAABB(obb) };
    });

  // 1. Populate free mask
  for (let r = 0; r < rows; r++) {
    const cz = b.minZ + (r + 0.5) * resolution;
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const cx = b.minX + (c + 0.5) * resolution;
      const pt: Point2D = { x: cx, z: cz };
      if (!isPointInPolygon(pt, room.boundary)) continue;

      let blocked = false;
      for (let i = 0; i < solids.length; i++) {
        const s = solids[i];
        if (cx < s.aabb.minX || cx > s.aabb.maxX || cz < s.aabb.minZ || cz > s.aabb.maxZ) {
          continue;
        }
        if (pointInOBB(pt, s.obb, 0)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        free[rowOff + c] = 1;
      }
    }
  }

  // 2. Initialize chamfer field (0 on blocked/outside, large sentinel inside)
  const INF = cols + rows + 10;
  for (let i = 0; i < total; i++) {
    dist[i] = free[i] ? INF : 0;
  }

  // Forward pass (top-left -> bottom-right)
  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const idx = rowOff + c;
      if (!free[idx]) continue;
      let best = dist[idx];
      // Out-of-bounds grid border represents the room's exterior/bounding wall (distance 0)
      if (r === 0 || c === 0) best = Math.min(best, ORTH_WEIGHT);
      if (r > 0) {
        const up = idx - cols;
        if (c > 0) best = Math.min(best, dist[up - 1] + DIAG_WEIGHT);
        best = Math.min(best, dist[up] + ORTH_WEIGHT);
        if (c < cols - 1) best = Math.min(best, dist[up + 1] + DIAG_WEIGHT);
      }
      if (c > 0) best = Math.min(best, dist[idx - 1] + ORTH_WEIGHT);
      dist[idx] = best;
    }
  }

  // Backward pass (bottom-right -> top-left)
  for (let r = rows - 1; r >= 0; r--) {
    const rowOff = r * cols;
    for (let c = cols - 1; c >= 0; c--) {
      const idx = rowOff + c;
      if (!free[idx]) continue;
      let best = dist[idx];
      if (r === rows - 1 || c === cols - 1) best = Math.min(best, ORTH_WEIGHT);
      if (r < rows - 1) {
        const dn = idx + cols;
        if (c > 0) best = Math.min(best, dist[dn - 1] + DIAG_WEIGHT);
        best = Math.min(best, dist[dn] + ORTH_WEIGHT);
        if (c < cols - 1) best = Math.min(best, dist[dn + 1] + DIAG_WEIGHT);
      }
      if (c < cols - 1) best = Math.min(best, dist[idx + 1] + ORTH_WEIGHT);
      dist[idx] = best;
    }
  }

  // Convert cells to metres and treat outer border cells as wall-adjacent (clamp 0.5*res floor)
  for (let i = 0; i < total; i++) {
    dist[i] = free[i] ? dist[i] * resolution : 0;
  }

  return {
    resolution,
    originX: b.minX,
    originZ: b.minZ,
    cols,
    rows,
    free,
    distance: dist,
  };
}

function buildWalkableMask(grid: CirculationGrid, minWidth: number): Uint8Array {
  const radius = minWidth * 0.5;
  const total = grid.cols * grid.rows;
  const mask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (grid.free[i] && grid.distance[i] >= radius) {
      mask[i] = 1;
    }
  }
  return mask;
}

function cellOf(grid: CirculationGrid, p: Point2D): [number, number] {
  const col = Math.max(0, Math.min(grid.cols - 1, Math.floor((p.x - grid.originX) / grid.resolution)));
  const row = Math.max(0, Math.min(grid.rows - 1, Math.floor((p.z - grid.originZ) / grid.resolution)));
  return [col, row];
}

function nearestWalkableCell(
  grid: CirculationGrid,
  mask: Uint8Array,
  p: Point2D,
  maxRadiusCells = 12,
): number {
  const [col, row] = cellOf(grid, p);
  const startIdx = row * grid.cols + col;
  if (mask[startIdx]) return startIdx;

  for (let rad = 1; rad <= maxRadiusCells; rad++) {
    for (let dr = -rad; dr <= rad; dr++) {
      const nr = row + dr;
      if (nr < 0 || nr >= grid.rows) continue;
      for (let dc = -rad; dc <= rad; dc++) {
        if (Math.max(Math.abs(dr), Math.abs(dc)) !== rad) continue;
        const nc = col + dc;
        if (nc < 0 || nc >= grid.cols) continue;
        const idx = nr * grid.cols + nc;
        if (mask[idx]) return idx;
      }
    }
  }
  return -1;
}

const NEIGHBORS_8: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

function floodFillInto(
  mask: Uint8Array,
  cols: number,
  rows: number,
  startIdx: number,
  labels: Int32Array,
  labelId: number,
): number {
  if (startIdx < 0 || !mask[startIdx] || labels[startIdx] === labelId) return 0;
  const queue = new Int32Array(cols * rows);
  let head = 0;
  let tail = 0;
  queue[tail++] = startIdx;
  labels[startIdx] = labelId;
  let count = 1;

  while (head < tail) {
    const idx = queue[head++];
    const r = Math.floor(idx / cols);
    const c = idx - r * cols;
    for (let k = 0; k < 8; k++) {
      const nc = c + NEIGHBORS_8[k][0];
      const nr = r + NEIGHBORS_8[k][1];
      if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
      const nIdx = nr * cols + nc;
      if (mask[nIdx] && labels[nIdx] !== labelId) {
        labels[nIdx] = labelId;
        queue[tail++] = nIdx;
        count++;
      }
    }
  }
  return count;
}

/**
 * Deterministic single-room walking-path, corridor-width, floor-isolation,
 * and item-reachability analysis (adapted cleanly to Alteria's metre X/Z model).
 */
export function analyzeRoomCirculation(
  room: Room,
  floor: Floor,
  items: FurnitureItem[],
  options?: RoomCirculationOptions,
): RoomCirculationReport {
  const mainPathWidth = options?.mainPathWidth ?? MAIN_PATH_WIDTH;
  const bodyWidth = options?.bodyWidth ?? BODY_WIDTH;
  const reachDistance = options?.reachDistance ?? REACH_DISTANCE;

  const openings = getRoomPassageOpenings(room, floor);
  if (openings.length === 0) {
    return {
      ok: true,
      resolution: options?.resolution ?? DEFAULT_GRID_RESOLUTION,
      gridCells: 0,
      checkedOpeningIds: [],
      unreachableOpeningIds: [],
      disconnectedOpeningPairs: [],
      narrowestCorridorMeters: null,
      reachableFloorRatio: 1,
      isolatedAreaSqm: 0,
      unreachableItemIds: [],
    };
  }

  const grid = buildCirculationGrid(room, items, {
    resolution: options?.resolution,
    maxCells: options?.maxCells,
  });
  if (!grid) {
    return {
      ok: true,
      resolution: options?.resolution ?? DEFAULT_GRID_RESOLUTION,
      gridCells: 0,
      checkedOpeningIds: openings.map((o) => o.id),
      unreachableOpeningIds: [],
      disconnectedOpeningPairs: [],
      narrowestCorridorMeters: null,
      reachableFloorRatio: 1,
      isolatedAreaSqm: 0,
      unreachableItemIds: [],
    };
  }

  const total = grid.cols * grid.rows;
  const comfortMask = buildWalkableMask(grid, mainPathWidth);
  const comfortLabels = new Int32Array(total);
  const maxSnapCells = Math.max(8, Math.ceil(0.65 / grid.resolution));

  // Map each opening to its nearest comfortable-corridor walkable anchor cell
  const anchorComp = new Map<string, number>();
  const unreachableOpeningIds: string[] = [];
  let nextComp = 1;
  let largestCompId = 0;
  let largestCompSize = 0;

  const anchorInset = Math.max(0.4, mainPathWidth * 0.5);
  for (const op of openings) {
    const wall = floor.walls.find((w) => w.id === op.wallId);
    if (!wall) continue;
    const anchor = getOpeningAccessPoint(wall, op, room, anchorInset);
    if (!anchor) continue;
    const cellIdx = nearestWalkableCell(grid, comfortMask, anchor, maxSnapCells);
    if (cellIdx < 0) {
      unreachableOpeningIds.push(op.id);
      continue;
    }
    if (comfortLabels[cellIdx] === 0) {
      const size = floodFillInto(comfortMask, grid.cols, grid.rows, cellIdx, comfortLabels, nextComp);
      if (size > largestCompSize) {
        largestCompSize = size;
        largestCompId = nextComp;
      }
      nextComp++;
    }
    anchorComp.set(op.id, comfortLabels[cellIdx]);
  }

  const disconnectedOpeningPairs: Array<[string, string]> = [];
  const anchoredIds = Array.from(anchorComp.keys());
  for (let i = 0; i < anchoredIds.length; i++) {
    for (let j = i + 1; j < anchoredIds.length; j++) {
      if (anchorComp.get(anchoredIds[i]) !== anchorComp.get(anchoredIds[j])) {
        disconnectedOpeningPairs.push([anchoredIds[i], anchoredIds[j]]);
      }
    }
  }

  // Narrowest squeeze along the primary comfort region (in metres)
  let narrowestCorridorMeters: number | null = null;
  if (largestCompId > 0) {
    let minDist = Infinity;
    for (let i = 0; i < total; i++) {
      if (comfortLabels[i] === largestCompId && grid.distance[i] < minDist) {
        minDist = grid.distance[i];
      }
    }
    if (Number.isFinite(minDist)) {
      narrowestCorridorMeters = Number((minDist * 2).toFixed(2));
    }
  }

  // Body-width (0.55 m) isolation check: "can a person physically get there at all?"
  const bodyMask = buildWalkableMask(grid, bodyWidth);
  const bodyReached = new Int32Array(total);
  let bodyReachedCount = 0;
  for (const op of openings) {
    const wall = floor.walls.find((w) => w.id === op.wallId);
    if (!wall) continue;
    const anchor = getOpeningAccessPoint(wall, op, room, 0.4);
    if (!anchor) continue;
    const cellIdx = nearestWalkableCell(grid, bodyMask, anchor, maxSnapCells);
    if (cellIdx >= 0 && bodyReached[cellIdx] !== 1) {
      bodyReachedCount += floodFillInto(bodyMask, grid.cols, grid.rows, cellIdx, bodyReached, 1);
    }
  }

  let freeCount = 0;
  for (let i = 0; i < total; i++) {
    if (grid.free[i]) freeCount++;
  }
  const reachableFloorRatio = freeCount > 0 ? bodyReachedCount / freeCount : 1;

  // Largest isolated walkable patch not reachable from any door at body width
  const patchLabels = new Int32Array(total);
  for (let i = 0; i < total; i++) {
    if (bodyReached[i] === 1) patchLabels[i] = 1;
  }
  let biggestIsolatedCells = 0;
  let patchId = 2;
  for (let i = 0; i < total; i++) {
    if (bodyMask[i] && patchLabels[i] === 0) {
      const size = floodFillInto(bodyMask, grid.cols, grid.rows, i, patchLabels, patchId++);
      if (size > biggestIsolatedCells) biggestIsolatedCells = size;
    }
  }
  const isolatedAreaSqm = Number(
    (biggestIsolatedCells * grid.resolution * grid.resolution).toFixed(2),
  );

  // Item reachability: can a person stand within arm's reach (0.45 m) of each solid item?
  const unreachableItemIds: string[] = [];
  const roomSolids = items.filter(
    (it) => it.roomId === room.id && isSolidFurniture(it) && it.category !== 'car',
  );
  if (bodyReachedCount > 0) {
    const pad = reachDistance + grid.resolution;
    for (const item of roomSolids) {
      const obb = furnitureToOBB(item);
      const aabb = getOBBAABB(obb);
      const c0 = Math.max(0, Math.floor((aabb.minX - pad - grid.originX) / grid.resolution));
      const c1 = Math.min(grid.cols - 1, Math.floor((aabb.maxX + pad - grid.originX) / grid.resolution));
      const r0 = Math.max(0, Math.floor((aabb.minZ - pad - grid.originZ) / grid.resolution));
      const r1 = Math.min(grid.rows - 1, Math.floor((aabb.maxZ + pad - grid.originZ) / grid.resolution));
      let found = false;
      for (let r = r0; r <= r1 && !found; r++) {
        const cz = grid.originZ + (r + 0.5) * grid.resolution;
        const rowOff = r * grid.cols;
        for (let c = c0; c <= c1; c++) {
          if (bodyReached[rowOff + c] !== 1) continue;
          const cx = grid.originX + (c + 0.5) * grid.resolution;
          if (distancePointToOBB({ x: cx, z: cz }, obb) <= reachDistance) {
            found = true;
            break;
          }
        }
      }
      if (!found) {
        unreachableItemIds.push(item.id);
      }
    }
  } else if (roomSolids.length > 0 && openings.length > 0) {
    for (const item of roomSolids) {
      unreachableItemIds.push(item.id);
    }
  }

  return {
    ok: unreachableOpeningIds.length === 0 && disconnectedOpeningPairs.length === 0,
    resolution: grid.resolution,
    gridCells: total,
    checkedOpeningIds: openings.map((o) => o.id),
    unreachableOpeningIds,
    disconnectedOpeningPairs,
    narrowestCorridorMeters,
    reachableFloorRatio: Number(reachableFloorRatio.toFixed(3)),
    isolatedAreaSqm,
    unreachableItemIds,
  };
}
