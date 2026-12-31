import { findFurnitureAsset } from '../data/furnitureCatalog';
import { Floor, FurnitureItem, Point2D, Room } from '../types/architecture';
import {
  BODY_WIDTH,
  MAIN_PATH_WIDTH,
  analyzeRoomCirculation,
  furnitureToOBB,
  getRoomPassageOpenings,
  isSolidFurniture,
} from './circulationGrid';
import {
  OBB2D,
  computeRoomBounds,
  getDoorClearanceRect,
  getOrientedDoorSwingOBB,
  getOrientedDoorwayStripOBB,
  getPolygonInteriorPoint,
  isPointInPolygon,
  isRectInsidePolygon,
  obbInsidePolygon,
  obbOverlapSAT,
  wallAngle,
  wallLength,
} from './geometryMath';

interface Rect2D {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function makeRect(center: Point2D, w: number, d: number, rotRad: number, pad = 0.06): Rect2D {
  const cos = Math.abs(Math.cos(rotRad));
  const sin = Math.abs(Math.sin(rotRad));
  const effW = w * cos + d * sin;
  const effD = w * sin + d * cos;
  return {
    minX: center.x - effW * 0.5 - pad,
    maxX: center.x + effW * 0.5 + pad,
    minZ: center.z - effD * 0.5 - pad,
    maxZ: center.z + effD * 0.5 + pad,
  };
}

function rectsOverlap(a: Rect2D, b: Rect2D): boolean {
  return a.minX < b.maxX && a.maxX > b.minX && a.minZ < b.maxZ && a.maxZ > b.minZ;
}

/**
 * Builds conservative door-swing and walking-entry clearance boxes from the real wall opening geometry.
 */
function buildDoorClearances(floor: Floor): Rect2D[] {
  const clearances: Rect2D[] = [];
  for (const op of floor.openings) {
    if (op.type !== 'door' && op.type !== 'sliding_door' && op.type !== 'archway' && op.type !== 'gate') {
      continue;
    }
    const wall = floor.walls.find((w) => w.id === op.wallId);
    if (!wall) continue;
    const rect = getDoorClearanceRect(wall, op);
    if (rect) clearances.push(rect);
  }
  return clearances;
}

/**
 * Builds slim clearance zones in front of windows so tall furniture (wardrobes, fridges, TV units)
 * does not block natural daylight or window operation.
 */
function buildWindowClearances(floor: Floor): Rect2D[] {
  const clearances: Rect2D[] = [];
  for (const op of floor.openings) {
    if (op.type !== 'window') continue;
    const wall = floor.walls.find((w) => w.id === op.wallId);
    if (!wall) continue;
    const rect = getDoorClearanceRect(wall, op, 0.35);
    if (rect) clearances.push(rect);
  }
  return clearances;
}

/**
 * Builds conservative clearance zones around staircase footprints (including landing buffer)
 * so auto-furnishing never blocks vertical circulation cores.
 */
function buildStaircaseClearances(floor: Floor, pad = 0.35): Rect2D[] {
  const clearances: Rect2D[] = [];
  for (const st of floor.staircases) {
    const rot = st.rotation || 0;
    const cos = Math.cos(rot);
    const sin = Math.sin(rot);
    const corners = [
      { lx: 0, lz: 0 },
      { lx: st.width, lz: 0 },
      { lx: st.width, lz: st.length },
      { lx: 0, lz: st.length },
    ].map((c) => ({
      x: st.position.x + c.lx * cos + c.lz * sin,
      z: st.position.z - c.lx * sin + c.lz * cos,
    }));
    clearances.push({
      minX: Math.min(...corners.map((c) => c.x)) - pad,
      maxX: Math.max(...corners.map((c) => c.x)) + pad,
      minZ: Math.min(...corners.map((c) => c.z)) - pad,
      maxZ: Math.max(...corners.map((c) => c.z)) + pad,
    });
  }
  return clearances;
}

export interface RoomWallInsets {
  north: number;
  south: number;
  east: number;
  west: number;
}

/**
 * Default crisp clearance reveal (in meters) between furniture and interior wall plaster faces.
 */
export const PLASTER_CLEARANCE_GAP = 0.015;

/**
 * Builds physical OBB footprints for every wall on a floor using actual wall thickness
 * plus `plasterGap` on both faces so furniture never penetrates interior or exterior plaster.
 */
export function buildWallSlabOBBs(floor: Floor, plasterGap = PLASTER_CLEARANCE_GAP): OBB2D[] {
  const obbs: OBB2D[] = [];
  for (const w of floor.walls) {
    const len = wallLength(w);
    if (len < 0.05) continue;
    const thick = Math.max(0.08, w.thickness || (w.isExternal ? 0.22 : 0.12));
    obbs.push({
      center: { x: (w.start.x + w.end.x) * 0.5, z: (w.start.z + w.end.z) * 0.5 },
      width: len,
      depth: thick + plasterGap * 2,
      rotation: wallAngle(w),
    });
  }
  return obbs;
}

/**
 * Computes the inward plaster-face inset (half wall thickness + plasterGap) along each axis-aligned
 * side of a room from real floor walls. Open edges without a wall use a compact 0.03 m margin
 * so usable floor area is never unnecessarily shrunk.
 */
export function computeRoomWallInsets(
  room: Room,
  floor: Floor,
  plasterGap = PLASTER_CLEARANCE_GAP,
): RoomWallInsets {
  const b = computeRoomBounds(room.boundary);
  const openFallback = 0.03;
  let north = 0;
  let south = 0;
  let west = 0;
  let east = 0;
  const tol = 0.18;

  for (const w of floor.walls) {
    const dx = w.end.x - w.start.x;
    const dz = w.end.z - w.start.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.2) continue;
    const halfT = Math.max(0.04, (w.thickness || (w.isExternal ? 0.22 : 0.12)) * 0.5);
    const inset = halfT + plasterGap;
    const minWX = Math.min(w.start.x, w.end.x);
    const maxWX = Math.max(w.start.x, w.end.x);
    const minWZ = Math.min(w.start.z, w.end.z);
    const maxWZ = Math.max(w.start.z, w.end.z);
    const midX = (w.start.x + w.end.x) * 0.5;
    const midZ = (w.start.z + w.end.z) * 0.5;

    if (Math.abs(dz) <= 0.15) {
      const ovX = Math.min(maxWX, b.maxX) - Math.max(minWX, b.minX);
      if (ovX > 0.2) {
        if (Math.abs(midZ - b.minZ) <= tol) north = Math.max(north, inset);
        if (Math.abs(midZ - b.maxZ) <= tol) south = Math.max(south, inset);
      }
    } else if (Math.abs(dx) <= 0.15) {
      const ovZ = Math.min(maxWZ, b.maxZ) - Math.max(minWZ, b.minZ);
      if (ovZ > 0.2) {
        if (Math.abs(midX - b.minX) <= tol) west = Math.max(west, inset);
        if (Math.abs(midX - b.maxX) <= tol) east = Math.max(east, inset);
      }
    }
  }

  return {
    north: north || openFallback,
    south: south || openFallback,
    east: east || openFallback,
    west: west || openFallback,
  };
}

function counterBackOverlapsFloorWindow(
  pos: Point2D,
  width: number,
  depth: number,
  rot: number,
  floor: Floor,
): boolean {
  const backX = pos.x - Math.sin(rot) * (depth * 0.5);
  const backZ = pos.z - Math.cos(rot) * (depth * 0.5);
  const cDirX = Math.cos(rot);
  const cDirZ = -Math.sin(rot);
  const cHalf = width * 0.5;

  for (const op of floor.openings) {
    if (op.type !== 'window') continue;
    const wall = floor.walls.find((w) => w.id === op.wallId);
    if (!wall) continue;
    const wx = wall.end.x - wall.start.x;
    const wz = wall.end.z - wall.start.z;
    const wLen = Math.hypot(wx, wz);
    if (wLen < 1e-4) continue;
    const wDirX = wx / wLen;
    const wDirZ = wz / wLen;
    if (Math.abs(cDirX * wDirX + cDirZ * wDirZ) < 0.85) continue;
    const relX = backX - wall.start.x;
    const relZ = backZ - wall.start.z;
    const perp = Math.abs(relX * -wDirZ + relZ * wDirX);
    if (perp > Math.max(0.32, wall.thickness * 0.5 + 0.24)) continue;
    const tCenter = relX * wDirX + relZ * wDirZ;
    const wMin = op.offsetAlongWall - op.width * 0.5;
    const wMax = op.offsetAlongWall + op.width * 0.5;
    if (Math.min(tCenter + cHalf, wMax) - Math.max(tCenter - cHalf, wMin) > 0.08) {
      return true;
    }
  }
  return false;
}

interface FloorClearanceCache {
  doorClearances: Rect2D[];
  windowClearances: Rect2D[];
  staircaseClearances: Rect2D[];
  wallOBBs: OBB2D[];
}

function tryPlace(
  placed: FurnitureItem[],
  occupied: Rect2D[],
  roomRect: Rect2D,
  doorClearances: Rect2D[],
  windowClearances: Rect2D[],
  room: Room,
  assetId: string,
  position: Point2D,
  rotation: number,
  options?: {
    allowOverlap?: boolean;
    primaryMaterialId?: string;
    accentColor?: string;
    ignoreDoorClearance?: boolean;
    avoidWindows?: boolean;
    pad?: number;
    wallOBBs?: OBB2D[];
    hideOverheadCabinets?: boolean;
    overrideDimensions?: Partial<FurnitureItem['dimensions']>;
  },
): boolean {
  const def = findFurnitureAsset(assetId);
  if (!def) return false;
  const dims = options?.overrideDimensions
    ? { ...def.dimensions, ...options.overrideDimensions }
    : def.dimensions;
  const pad = options?.allowOverlap ? 0.02 : options?.pad ?? 0.05;
  const rect = makeRect(position, dims.width, dims.depth, rotation, pad);

  // Check wall clearance against the REAL unpadded footprint (rawRect),
  // reserving `pad` strictly for furniture-to-furniture spacing (`occupied`).
  const rawRect = makeRect(position, dims.width, dims.depth, rotation, 0);
  const wallMargin = options?.allowOverlap ? 0.02 : 0.03;
  if (
    rawRect.minX < roomRect.minX + wallMargin ||
    rawRect.maxX > roomRect.maxX - wallMargin ||
    rawRect.minZ < roomRect.minZ + wallMargin ||
    rawRect.maxZ > roomRect.maxZ - wallMargin
  ) {
    return false;
  }

  if (!isRectInsidePolygon(rawRect.minX, rawRect.maxX, rawRect.minZ, rawRect.maxZ, room.boundary, 0.02)) {
    return false;
  }
  // Negate rotation to convert Three.js Y-up angle to geometryMath 2D CW OBB angle
  const itemOBB: OBB2D = {
    center: position,
    width: dims.width,
    depth: dims.depth,
    rotation: -rotation,
  };
  if (!options?.allowOverlap && !obbInsidePolygon(itemOBB, room.boundary, 0.02)) {
    return false;
  }

  // Exact interior plaster-face clearance against actual exterior & interior wall thicknesses
  if (!options?.allowOverlap && options?.wallOBBs && options.wallOBBs.length > 0) {
    for (const wObb of options.wallOBBs) {
      if (obbOverlapSAT(itemOBB, wObb, 0.002).overlapping) {
        return false;
      }
    }
  }

  if (!options?.allowOverlap) {
    for (const occ of occupied) {
      if (rectsOverlap(rect, occ)) return false;
    }
  }

  if (!options?.ignoreDoorClearance && !options?.allowOverlap) {
    for (const clr of doorClearances) {
      if (rectsOverlap(rawRect, clr)) return false;
    }
  }

  const isTall = options?.avoidWindows ?? def.dimensions.height >= 1.35;
  if (isTall && !options?.allowOverlap) {
    for (const wclr of windowClearances) {
      if (rectsOverlap(rawRect, wclr)) return false;
    }
  }

  const item: FurnitureItem = {
    id: `furn-${room.id}-${assetId}-${placed.length}`,
    assetId: def.assetId,
    name: def.name,
    category: def.category,
    roomId: room.id,
    floorId: room.floorId,
    position: {
      x: Number(position.x.toFixed(3)),
      z: Number(position.z.toFixed(3)),
    },
    rotation: Number(rotation.toFixed(4)),
    dimensions: { ...dims },
    primaryMaterialId: options?.primaryMaterialId ?? def.defaultMaterialId,
    accentColor: options?.accentColor ?? def.accentColor,
    ...(options?.hideOverheadCabinets ? { hideOverheadCabinets: true } : {}),
    source: 'inferred',
  };

  placed.push(item);
  if (!options?.allowOverlap) {
    occupied.push(rawRect);
  }
  return true;
}

function tryPlaceAny(
  placed: FurnitureItem[],
  occupied: Rect2D[],
  roomRect: Rect2D,
  doorClearances: Rect2D[],
  windowClearances: Rect2D[],
  room: Room,
  assetId: string,
  candidates: Array<{ pos: Point2D; rot: number }>,
  options?: Parameters<typeof tryPlace>[9],
): boolean {
  for (const c of candidates) {
    if (
      tryPlace(placed, occupied, roomRect, doorClearances, windowClearances, room, assetId, c.pos, c.rot, options)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Generates deterministic wall-anchored poses facing inward across all 4 walls of a room
 * (center first, then symmetric offsets along each wall) so fixtures avoid windows and door swings.
 */
function generateWallAnchorCandidates(
  bounds: ReturnType<typeof computeRoomBounds>,
  itemDepth: number,
  wallGap = 0.08,
  wallOrder: Array<'north' | 'south' | 'east' | 'west'> = ['west', 'east', 'south', 'north'],
  wallInsets?: RoomWallInsets,
): Array<{ pos: Point2D; rot: number }> {
  const halfD = itemDepth * 0.5;
  const insetN = halfD + (wallInsets ? wallInsets.north : wallGap);
  const insetS = halfD + (wallInsets ? wallInsets.south : wallGap);
  const insetE = halfD + (wallInsets ? wallInsets.east : wallGap);
  const insetW = halfD + (wallInsets ? wallInsets.west : wallGap);
  const cx = (bounds.minX + bounds.maxX) * 0.5;
  const cz = (bounds.minZ + bounds.maxZ) * 0.5;
  const xOffsets = [0, -0.12, 0.12, -0.22, 0.22, -0.30, 0.30, -0.36, 0.36].map((f) => bounds.width * f);
  const zOffsets = [0, -0.12, 0.12, -0.22, 0.22, -0.30, 0.30, -0.36, 0.36].map((f) => bounds.depth * f);

  const out: Array<{ pos: Point2D; rot: number }> = [];
  for (const side of wallOrder) {
    if (side === 'north') {
      for (const ox of xOffsets) out.push({ pos: { x: cx + ox, z: bounds.minZ + insetN }, rot: 0 });
    } else if (side === 'south') {
      for (const ox of xOffsets) out.push({ pos: { x: cx + ox, z: bounds.maxZ - insetS }, rot: Math.PI });
    } else if (side === 'east') {
      for (const oz of zOffsets) out.push({ pos: { x: bounds.maxX - insetE, z: cz + oz }, rot: -Math.PI / 2 });
    } else {
      for (const oz of zOffsets) out.push({ pos: { x: bounds.minX + insetW, z: cz + oz }, rot: Math.PI / 2 });
    }
  }
  return out;
}

/**
 * Generates deterministic corner + mid-wall poses for compact bathroom fixtures (WC, vanity, shower).
 */
function generateCornerCandidates(
  bounds: ReturnType<typeof computeRoomBounds>,
  itemW: number,
  itemD: number,
  wallGap = 0.06,
  wallInsets?: RoomWallInsets,
): Array<{ pos: Point2D; rot: number }> {
  const gN = wallInsets ? wallInsets.north : wallGap;
  const gS = wallInsets ? wallInsets.south : wallGap;
  const gE = wallInsets ? wallInsets.east : wallGap;
  const gW = wallInsets ? wallInsets.west : wallGap;
  const cx = (bounds.minX + bounds.maxX) * 0.5;
  const cz = (bounds.minZ + bounds.maxZ) * 0.5;
  return [
    { pos: { x: bounds.minX + itemW * 0.5 + gW, z: bounds.minZ + itemD * 0.5 + gN }, rot: 0 },
    { pos: { x: bounds.maxX - itemW * 0.5 - gE, z: bounds.minZ + itemD * 0.5 + gN }, rot: 0 },
    { pos: { x: bounds.maxX - itemW * 0.5 - gE, z: bounds.maxZ - itemD * 0.5 - gS }, rot: Math.PI },
    { pos: { x: bounds.minX + itemW * 0.5 + gW, z: bounds.maxZ - itemD * 0.5 - gS }, rot: Math.PI },
    { pos: { x: bounds.maxX - itemD * 0.5 - gE, z: bounds.minZ + itemW * 0.5 + gN }, rot: -Math.PI / 2 },
    { pos: { x: bounds.minX + itemD * 0.5 + gW, z: bounds.maxZ - itemW * 0.5 - gS }, rot: Math.PI / 2 },
    { pos: { x: bounds.maxX - itemD * 0.5 - gE, z: bounds.maxZ - itemW * 0.5 - gS }, rot: -Math.PI / 2 },
    { pos: { x: bounds.minX + itemD * 0.5 + gW, z: bounds.minZ + itemW * 0.5 + gN }, rot: Math.PI / 2 },
    { pos: { x: bounds.maxX - itemD * 0.5 - gE, z: cz }, rot: -Math.PI / 2 },
    { pos: { x: bounds.minX + itemD * 0.5 + gW, z: cz }, rot: Math.PI / 2 },
    { pos: { x: cx, z: bounds.maxZ - itemD * 0.5 - gS }, rot: Math.PI },
    { pos: { x: cx, z: bounds.minZ + itemD * 0.5 + gN }, rot: 0 },
  ];
}

/**
 * Room-aware automatic interior furnishing engine.
 * Respects room dimensions, door clearances, furniture AABB collisions, and walking paths.
 */
export function autoFurnishRoom(
  room: Room,
  floor: Floor,
  accentMaterialId?: string,
  precomputed?: FloorClearanceCache,
): FurnitureItem[] {
  const bounds = computeRoomBounds(room.boundary);
  const roomRect: Rect2D = {
    minX: bounds.minX,
    maxX: bounds.maxX,
    minZ: bounds.minZ,
    maxZ: bounds.maxZ,
  };
  const staircaseClearances = precomputed ? precomputed.staircaseClearances : buildStaircaseClearances(floor);
  const doorClearances = precomputed
    ? [...precomputed.doorClearances, ...staircaseClearances]
    : [...buildDoorClearances(floor), ...staircaseClearances];
  const windowClearances = precomputed ? precomputed.windowClearances : buildWindowClearances(floor);
  const wallOBBs = precomputed ? precomputed.wallOBBs : buildWallSlabOBBs(floor);
  const wallInsets = computeRoomWallInsets(room, floor);
  const placed: FurnitureItem[] = [];
  const occupied: Rect2D[] = [];
  const safeCenter = getPolygonInteriorPoint(room.boundary);
  const cx = safeCenter.x;
  const cz = safeCenter.z;
  const w = bounds.width;
  const d = bounds.depth;

  switch (room.type) {
    case 'bedroom': {
      // Prefer solid window-free walls first so bed headboards never cover windows.
      const bedAsset = w >= 3.6 && d >= 3.3 ? 'asset-bed-king' : 'asset-bed-queen';
      const bedDef = findFurnitureAsset(bedAsset)!;
      const hd = bedDef.dimensions.depth * 0.5;
      const wallBedCandidates = [
        { pos: { x: bounds.minX + Math.min(w * 0.48, 1.85), z: bounds.minZ + hd + wallInsets.north }, rot: 0 },
        { pos: { x: bounds.maxX - Math.min(w * 0.48, 1.85), z: bounds.minZ + hd + wallInsets.north }, rot: 0 },
        { pos: { x: cx, z: bounds.maxZ - hd - wallInsets.south }, rot: Math.PI },
        { pos: { x: bounds.maxX - Math.min(w * 0.48, 1.85), z: bounds.maxZ - hd - wallInsets.south }, rot: Math.PI },
        { pos: { x: bounds.minX + Math.min(w * 0.48, 1.85), z: bounds.maxZ - hd - wallInsets.south }, rot: Math.PI },
        { pos: { x: bounds.maxX - hd - wallInsets.east, z: cz }, rot: -Math.PI / 2 },
        { pos: { x: bounds.minX + hd + wallInsets.west, z: cz }, rot: Math.PI / 2 },
        { pos: { x: bounds.maxX - hd - wallInsets.east, z: bounds.minZ + Math.min(d * 0.42, 1.55) }, rot: -Math.PI / 2 },
        { pos: { x: bounds.minX + hd + wallInsets.west, z: bounds.minZ + Math.min(d * 0.42, 1.55) }, rot: Math.PI / 2 },
        { pos: { x: bounds.maxX - hd - wallInsets.east, z: bounds.maxZ - Math.min(d * 0.42, 1.55) }, rot: -Math.PI / 2 },
        { pos: { x: bounds.minX + hd + wallInsets.west, z: bounds.maxZ - Math.min(d * 0.42, 1.55) }, rot: Math.PI / 2 },
      ];
      // Strict pass 1: avoid windows completely
      const bedPlaced =
        tryPlaceAny(placed, occupied, roomRect, doorClearances, windowClearances, room, bedAsset, wallBedCandidates, {
          primaryMaterialId: accentMaterialId,
          avoidWindows: true,
          pad: 0.08,
          wallOBBs,
        }) ||
        (bedAsset !== 'asset-bed-queen' &&
          tryPlaceAny(
            placed,
            occupied,
            roomRect,
            doorClearances,
            windowClearances,
            room,
            'asset-bed-queen',
            wallBedCandidates,
            { primaryMaterialId: accentMaterialId, avoidWindows: true, pad: 0.08, wallOBBs },
          )) ||
        // Fallback pass 2: allow under-window headboard only if zero window-free wall fits the bed
        tryPlaceAny(placed, occupied, roomRect, doorClearances, windowClearances, room, bedAsset, wallBedCandidates, {
          primaryMaterialId: accentMaterialId,
          avoidWindows: false,
          pad: 0.08,
          wallOBBs,
        }) ||
        tryPlaceAny(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-bed-queen',
          [...wallBedCandidates, { pos: { x: cx, z: cz }, rot: 0 }],
          { primaryMaterialId: accentMaterialId, avoidWindows: false, pad: 0.08, wallOBBs },
        );

      const bedItem = bedPlaced ? placed[placed.length - 1] : null;
      if (bedItem) {
        // Place nightstands flanking headboard for ALL 4 rotations
        const rot = bedItem.rotation;
        const sideX = Math.cos(rot);
        const sideZ = -Math.sin(rot);
        const backX = -Math.sin(rot);
        const backZ = -Math.cos(rot);
        const lateral = bedItem.dimensions.width * 0.5 + 0.32;
        const headShift = bedItem.dimensions.depth * 0.5 - 0.25;
        for (const s of [-1, 1]) {
          tryPlace(
            placed,
            occupied,
            roomRect,
            doorClearances,
            windowClearances,
            room,
            'asset-nightstand',
            {
              x: bedItem.position.x + sideX * s * lateral + backX * headShift,
              z: bedItem.position.z + sideZ * s * lateral + backZ * headShift,
            },
            rot,
            { avoidWindows: false, pad: 0.04, wallOBBs },
          );
        }
      }

      if (w >= 2.8 && d >= 2.8) {
        const wardrobeCandidates = generateWallAnchorCandidates(bounds, 0.6, 0.08, ['south', 'east', 'west', 'north'], wallInsets);
        for (const wc of wardrobeCandidates) {
          const trialPlaced = [...placed];
          const trialOccupied = [...occupied];
          if (
            !tryPlace(
              trialPlaced,
              trialOccupied,
              roomRect,
              doorClearances,
              windowClearances,
              room,
              'asset-wardrobe-sliding',
              wc.pos,
              wc.rot,
              { avoidWindows: true, pad: 0.12, wallOBBs },
            )
          ) {
            continue;
          }
          const circ = analyzeRoomCirculation(room, floor, trialPlaced, {
            mainPathWidth: BODY_WIDTH,
            bodyWidth: BODY_WIDTH,
          });
          const narrow = circ.narrowestCorridorMeters;
          if (
            circ.disconnectedOpeningPairs.length === 0 &&
            circ.isolatedAreaSqm <= 0.5 &&
            circ.unreachableItemIds.length === 0 &&
            (narrow === null || narrow >= BODY_WIDTH)
          ) {
            placed.push(trialPlaced[trialPlaced.length - 1]);
            occupied.push(trialOccupied[trialOccupied.length - 1]);
            break;
          }
        }
      }

      // Anchor bedroom rug directly underneath the actual placed bed (never detached at room centroid)
      if (bedItem) {
        const fwdX = Math.sin(bedItem.rotation);
        const fwdZ = Math.cos(bedItem.rotation);
        const rugPos = {
          x: bedItem.position.x + fwdX * 0.32,
          z: bedItem.position.z + fwdZ * 0.32,
        };
        tryPlace(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-rug-large',
          rugPos,
          bedItem.rotation,
          { allowOverlap: true },
        );
      } else {
        tryPlace(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-rug-large',
          { x: cx, z: cz + 0.1 },
          0,
          { allowOverlap: true },
        );
      }

      if (w >= 3.4 && d >= 3.4) {
        const deskInsetS = 0.29 + wallInsets.south;
        const deskCandidates = [
          { pos: { x: bounds.minX + 0.6 + wallInsets.west + 0.12, z: bounds.maxZ - deskInsetS }, rot: Math.PI },
          { pos: { x: bounds.maxX - 0.6 - wallInsets.east - 0.12, z: bounds.maxZ - deskInsetS }, rot: Math.PI },
        ];
        for (const dc of deskCandidates) {
          const trialPlaced = [...placed];
          const trialOccupied = [...occupied];
          if (
            !tryPlace(
              trialPlaced,
              trialOccupied,
              roomRect,
              doorClearances,
              windowClearances,
              room,
              'asset-desk',
              dc.pos,
              dc.rot,
              { pad: 0.56, wallOBBs },
            )
          ) {
            continue;
          }
          const circ = analyzeRoomCirculation(room, floor, trialPlaced, {
            mainPathWidth: BODY_WIDTH,
            bodyWidth: BODY_WIDTH,
          });
          const narrow = circ.narrowestCorridorMeters;
          if (
            circ.disconnectedOpeningPairs.length === 0 &&
            circ.isolatedAreaSqm <= 0.5 &&
            circ.unreachableItemIds.length === 0 &&
            (narrow === null || narrow >= BODY_WIDTH)
          ) {
            placed.push(trialPlaced[trialPlaced.length - 1]);
            occupied.push(trialOccupied[trialOccupied.length - 1]);
            break;
          }
        }
      }
      break;
    }

    case 'living_dining': {
      // Determine available X bounds in the lower (living) half for L-shaped rooms notched by parking/toilets
      const midZ = bounds.minZ + d * 0.5;
      const lowerVertices = room.boundary.filter((p) => p.z >= midZ);
      const liveMinX = lowerVertices.length >= 2 ? Math.min(...lowerVertices.map((p) => p.x)) : bounds.minX;
      const liveMaxX = lowerVertices.length >= 2 ? Math.max(...lowerVertices.map((p) => p.x)) : bounds.maxX;
      const liveW = liveMaxX - liveMinX;
      const liveCenterZ = Math.min(bounds.maxZ - 1.55, midZ + (bounds.maxZ - midZ) * 0.48);
      const liveRect: Rect2D = {
        minX: liveMinX,
        maxX: liveMaxX,
        minZ: midZ,
        maxZ: bounds.maxZ,
      };
      const diningZ = bounds.minZ + Math.min(1.3, d * 0.24);
      const diningX = bounds.minX + Math.min(w * 0.53, w - 1.4);

      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-dining-6',
        [
          { pos: { x: diningX, z: diningZ }, rot: 0 },
          { pos: { x: cx, z: diningZ + 0.3 }, rot: 0 },
          { pos: { x: bounds.maxX - 1.45, z: bounds.minZ + 1.45 }, rot: 0 },
        ],
        { pad: 0.2 },
      );

      const rugCenterX = (liveMinX + liveMaxX) * 0.5 + 0.1;
      tryPlace(
        placed,
        occupied,
        liveRect,
        doorClearances,
        windowClearances,
        room,
        'asset-rug-large',
        { x: rugCenterX, z: liveCenterZ },
        Math.PI / 2,
        { allowOverlap: true },
      );
      if (liveW >= 3.3) {
        tryPlaceAny(
          placed,
          occupied,
          liveRect,
          doorClearances,
          windowClearances,
          room,
          'asset-tv-unit',
          [
            { pos: { x: liveMinX + 0.42, z: liveCenterZ }, rot: Math.PI / 2 },
            { pos: { x: liveMinX + 0.42, z: liveCenterZ + 0.6 }, rot: Math.PI / 2 },
          ],
          { avoidWindows: false, pad: 0.08 },
        );
        tryPlaceAny(
          placed,
          occupied,
          { ...liveRect, minZ: Math.min(liveRect.minZ, bounds.minZ + 2.5) },
          doorClearances,
          windowClearances,
          room,
          'asset-sofa-3seat',
          [
            { pos: { x: liveMaxX - 0.72, z: liveCenterZ }, rot: -Math.PI / 2 },
            { pos: { x: liveMaxX - 0.72, z: liveCenterZ - 0.35 }, rot: -Math.PI / 2 },
            { pos: { x: liveMaxX - 0.72, z: liveCenterZ - 0.42 }, rot: -Math.PI / 2 },
            { pos: { x: liveMaxX - 0.62, z: liveCenterZ - 0.42 }, rot: -Math.PI / 2 },
          ],
          { primaryMaterialId: accentMaterialId, pad: 0.1 },
        );
        tryPlaceAny(
          placed,
          occupied,
          liveRect,
          doorClearances,
          windowClearances,
          room,
          'asset-coffee-table',
          [
            { pos: { x: rugCenterX - 0.35, z: liveCenterZ - 0.2 }, rot: Math.PI / 2 },
            { pos: { x: rugCenterX - 0.15, z: liveCenterZ }, rot: Math.PI / 2 },
            { pos: { x: rugCenterX - 0.3, z: liveCenterZ - 0.3 }, rot: Math.PI / 2 },
            { pos: { x: rugCenterX, z: liveCenterZ }, rot: 0 },
          ],
          { pad: 0.12 },
        );
        tryPlaceAny(
          placed,
          occupied,
          liveRect,
          doorClearances,
          windowClearances,
          room,
          'asset-floor-lamp',
          [
            { pos: { x: liveMaxX - 0.42, z: bounds.maxZ - 0.44 }, rot: 0 },
            { pos: { x: liveMaxX - 0.42, z: liveCenterZ + 1.3 }, rot: 0 },
          ],
        );
      } else {
        tryPlaceAny(
          placed,
          occupied,
          liveRect,
          doorClearances,
          windowClearances,
          room,
          'asset-sofa-3seat',
          [
            { pos: { x: (liveMinX + liveMaxX) * 0.5, z: bounds.maxZ - 0.72 }, rot: Math.PI },
            { pos: { x: (liveMinX + liveMaxX) * 0.5, z: liveCenterZ + 0.5 }, rot: Math.PI },
          ],
          { primaryMaterialId: accentMaterialId, pad: 0.12 },
        );
        tryPlace(
          placed,
          occupied,
          liveRect,
          doorClearances,
          windowClearances,
          room,
          'asset-coffee-table',
          { x: (liveMinX + liveMaxX) * 0.5, z: bounds.maxZ - 1.85 },
          0,
          { pad: 0.15 },
        );
      }
      tryPlaceAny(
        placed,
        occupied,
        liveRect,
        doorClearances,
        windowClearances,
        room,
        'asset-planter',
        [
          { pos: { x: liveMinX + 0.42, z: bounds.maxZ - 0.42 }, rot: 0 },
          { pos: { x: liveMaxX - 0.42, z: midZ + 0.42 }, rot: 0 },
        ],
      );
      break;
    }

    case 'living':
    case 'lounge': {
      // 1. Place TV console + opposing sofa as a coherent paired seating zone,
      //    strictly preferring a window-free wall for the TV console first.
      const tvCandidates = generateWallAnchorCandidates(bounds, 0.42, 0.08, ['north', 'west', 'east', 'south'], wallInsets);
      let tvItem: FurnitureItem | null = null;
      let sofaItem: FurnitureItem | null = null;

      // Pass 1: find a window-free TV anchor that ALSO permits an opposing sofa without blocking doors.
      for (const tvCand of tvCandidates) {
        const trialPlaced: FurnitureItem[] = [];
        const trialOccupied: Rect2D[] = [];
        if (
          !tryPlace(trialPlaced, trialOccupied, roomRect, doorClearances, windowClearances, room, 'asset-tv-unit', tvCand.pos, tvCand.rot, {
            avoidWindows: true,
            pad: 0.06,
            wallOBBs,
          })
        ) {
          continue;
        }
        const fwdX = Math.sin(tvCand.rot);
        const fwdZ = Math.cos(tvCand.rot);
        const oppCandidates: Array<{ pos: Point2D; rot: number }> = [2.35, 2.75, 1.95, 3.15].map((dist) => ({
          pos: { x: tvCand.pos.x + fwdX * dist, z: tvCand.pos.z + fwdZ * dist },
          rot: tvCand.rot + Math.PI,
        }));
        const pairedSofa = tryPlaceAny(
          trialPlaced,
          trialOccupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-sofa-3seat',
          oppCandidates,
          { primaryMaterialId: accentMaterialId, avoidWindows: false, pad: 0.08, wallOBBs },
        );
        if (pairedSofa) {
          placed.push(...trialPlaced);
          occupied.push(...trialOccupied);
          tvItem = trialPlaced[0];
          sofaItem = trialPlaced[1];
          break;
        }
      }

      // Pass 2: place TV independently (window-free preferred), then best available sofa.
      if (!tvItem) {
        const tvPlaced =
          tryPlaceAny(placed, occupied, roomRect, doorClearances, windowClearances, room, 'asset-tv-unit', tvCandidates, {
            avoidWindows: true,
            pad: 0.06,
            wallOBBs,
          }) ||
          tryPlaceAny(placed, occupied, roomRect, doorClearances, windowClearances, room, 'asset-tv-unit', tvCandidates, {
            avoidWindows: false,
            pad: 0.06,
            wallOBBs,
          });
        tvItem = tvPlaced ? placed[placed.length - 1] : null;
      }

      if (!sofaItem) {
        const sofaCandidates: Array<{ pos: Point2D; rot: number }> = [];
        if (tvItem) {
          const fwdX = Math.sin(tvItem.rotation);
          const fwdZ = Math.cos(tvItem.rotation);
          for (const dist of [2.35, 2.75, 1.95, 3.15]) {
            sofaCandidates.push({
              pos: { x: tvItem.position.x + fwdX * dist, z: tvItem.position.z + fwdZ * dist },
              rot: tvItem.rotation + Math.PI,
            });
          }
        }
        sofaCandidates.push(
          ...generateWallAnchorCandidates(bounds, 0.92, 0.1, ['south', 'east', 'west', 'north'], wallInsets),
        );
        const lShapeCandidates = generateWallAnchorCandidates(bounds, 1.55, 0.12, ['south', 'east', 'west', 'north'], wallInsets);
        const sofaPlaced =
          tryPlaceAny(placed, occupied, roomRect, doorClearances, windowClearances, room, 'asset-sofa-3seat', sofaCandidates, {
            primaryMaterialId: accentMaterialId,
            avoidWindows: false,
            pad: 0.08,
            wallOBBs,
          }) ||
          (w >= 4.8 && d >= 4.2 &&
            tryPlaceAny(placed, occupied, roomRect, doorClearances, windowClearances, room, 'asset-sofa-lshape', lShapeCandidates, {
              primaryMaterialId: accentMaterialId,
              avoidWindows: false,
              pad: 0.08,
              wallOBBs,
            }));
        sofaItem = sofaPlaced ? placed[placed.length - 1] : null;
      }

      // 3. Center rug & coffee table between sofa and TV (or inside safe living centroid).
      let zoneX = cx;
      let zoneZ = cz;
      let zoneRot = 0;
      if (sofaItem && tvItem) {
        zoneX = (sofaItem.position.x + tvItem.position.x) * 0.5;
        zoneZ = (sofaItem.position.z + tvItem.position.z) * 0.5;
        zoneRot = tvItem.rotation;
      } else if (sofaItem) {
        const fwdX = Math.sin(sofaItem.rotation);
        const fwdZ = Math.cos(sofaItem.rotation);
        zoneX = sofaItem.position.x + fwdX * 1.15;
        zoneZ = sofaItem.position.z + fwdZ * 1.15;
        zoneRot = sofaItem.rotation;
      } else if (tvItem) {
        const fwdX = Math.sin(tvItem.rotation);
        const fwdZ = Math.cos(tvItem.rotation);
        zoneX = tvItem.position.x + fwdX * 1.35;
        zoneZ = tvItem.position.z + fwdZ * 1.35;
        zoneRot = tvItem.rotation;
      }

      tryPlace(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-rug-large',
        { x: zoneX, z: zoneZ },
        zoneRot,
        { allowOverlap: true },
      );
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-coffee-table',
        [
          { pos: { x: zoneX, z: zoneZ }, rot: zoneRot },
          { pos: { x: zoneX, z: zoneZ }, rot: zoneRot + Math.PI / 2 },
          { pos: { x: cx, z: cz }, rot: 0 },
        ],
        { pad: 0.14 },
      );
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-floor-lamp',
        [
          { pos: { x: bounds.maxX - 0.5, z: bounds.maxZ - 0.5 }, rot: 0 },
          { pos: { x: bounds.minX + 0.5, z: bounds.maxZ - 0.5 }, rot: 0 },
          { pos: { x: bounds.maxX - 0.5, z: bounds.minZ + 0.5 }, rot: 0 },
          { pos: { x: bounds.minX + 0.5, z: bounds.minZ + 0.5 }, rot: 0 },
        ],
        { avoidWindows: true, pad: 0.1 },
      );
      break;
    }

    case 'dining': {
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-dining-6',
        [
          { pos: { x: cx, z: cz }, rot: 0 },
          { pos: { x: cx, z: cz }, rot: Math.PI / 2 },
        ],
        { pad: 0.25 },
      );
      break;
    }

    case 'kitchen': {
      // Scan all 4 walls deterministically for counter, hob/oven, and refrigerator.
      // Counters prefer solid window-free walls first so overhead cabinets can stay;
      // if placed beneath a window, mark hideOverheadCabinets so glazing stays clear.
      // For compact kitchens where 2.80 m misses doorway/plaster clearances, step down deterministically.
      const counterDef = findFurnitureAsset('asset-kitchen-counter')!;
      const cHalfD = counterDef.dimensions.depth * 0.5;
      const counterWidths = [counterDef.dimensions.width, 2.2, 1.8];
      let counterPlaced = false;
      for (const cw of counterWidths) {
        const cHalfW = cw * 0.5;
        const overrideDimensions = cw === counterDef.dimensions.width ? undefined : { width: cw };
        const counterCandidates = [
          ...generateWallAnchorCandidates(bounds, counterDef.dimensions.depth, 0.06, ['south', 'west', 'east', 'north'], wallInsets),
          { pos: { x: bounds.minX + cHalfD + wallInsets.west, z: bounds.maxZ - cHalfW - wallInsets.south }, rot: Math.PI / 2 },
          { pos: { x: bounds.maxX - cHalfD - wallInsets.east, z: bounds.maxZ - cHalfW - wallInsets.south }, rot: -Math.PI / 2 },
          { pos: { x: bounds.minX + cHalfD + wallInsets.west, z: bounds.minZ + cHalfW + wallInsets.north }, rot: Math.PI / 2 },
          { pos: { x: bounds.maxX - cHalfD - wallInsets.east, z: bounds.minZ + cHalfW + wallInsets.north }, rot: -Math.PI / 2 },
          { pos: { x: bounds.minX + cHalfW + wallInsets.west, z: bounds.maxZ - cHalfD - wallInsets.south }, rot: Math.PI },
          { pos: { x: bounds.maxX - cHalfW - wallInsets.east, z: bounds.maxZ - cHalfD - wallInsets.south }, rot: Math.PI },
        ];
        counterPlaced = tryPlaceAny(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-kitchen-counter',
          counterCandidates,
          { avoidWindows: true, pad: 0.04, wallOBBs, overrideDimensions },
        );
        if (counterPlaced) break;
        for (const cc of counterCandidates) {
          const overlapsWin = counterBackOverlapsFloorWindow(
            cc.pos,
            cw,
            counterDef.dimensions.depth,
            cc.rot,
            floor,
          );
          if (
            tryPlace(
              placed,
              occupied,
              roomRect,
              doorClearances,
              windowClearances,
              room,
              'asset-kitchen-counter',
              cc.pos,
              cc.rot,
              { avoidWindows: false, pad: 0.04, wallOBBs, hideOverheadCabinets: overlapsWin, overrideDimensions },
            )
          ) {
            counterPlaced = true;
            break;
          }
        }
        if (counterPlaced) break;
      }
      void counterPlaced;

      const fridgeCandidates = generateCornerCandidates(bounds, 0.85, 0.72, 0.06, wallInsets);
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-fridge',
        fridgeCandidates,
        { avoidWindows: true, pad: 0.04, wallOBBs },
      ) ||
        tryPlaceAny(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-fridge',
          fridgeCandidates,
          { avoidWindows: false, pad: 0.04, wallOBBs },
        );
      const stoveCandidates = generateWallAnchorCandidates(bounds, 0.65, 0.06, ['east', 'south', 'west', 'north'], wallInsets);
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-kitchen-stove',
        stoveCandidates,
        { avoidWindows: true, pad: 0.04, wallOBBs },
      ) ||
        tryPlaceAny(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-kitchen-stove',
          stoveCandidates,
          { avoidWindows: false, pad: 0.04, wallOBBs },
        );
      break;
    }

    case 'bathroom':
    case 'toilet': {
      const wcCandidates = generateCornerCandidates(bounds, 0.44, 0.66, 0.06, wallInsets);
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-toilet',
        wcCandidates,
        { avoidWindows: false, pad: 0.04, wallOBBs },
      );
      if (Math.min(w, d) >= 1.6 && Math.max(w, d) >= 1.75) {
        const showerCandidates = generateCornerCandidates(bounds, 0.95, 0.95, 0.06, wallInsets);
        for (const sc of showerCandidates) {
          const trialPlaced = [...placed];
          const trialOccupied = [...occupied];
          if (
            !tryPlace(
              trialPlaced,
              trialOccupied,
              roomRect,
              doorClearances,
              windowClearances,
              room,
              'asset-shower',
              sc.pos,
              sc.rot,
              { avoidWindows: false, pad: 0.56, wallOBBs },
            )
          ) {
            continue;
          }
          const circ = analyzeRoomCirculation(room, floor, trialPlaced, {
            mainPathWidth: BODY_WIDTH,
            bodyWidth: BODY_WIDTH,
          });
          const narrow = circ.narrowestCorridorMeters;
          if (
            circ.disconnectedOpeningPairs.length === 0 &&
            circ.isolatedAreaSqm <= 0.5 &&
            circ.unreachableItemIds.length === 0 &&
            (narrow === null || narrow >= BODY_WIDTH)
          ) {
            placed.push(trialPlaced[trialPlaced.length - 1]);
            occupied.push(trialOccupied[trialOccupied.length - 1]);
            break;
          }
        }
      }
      const vanityCandidates = [
        ...generateCornerCandidates(bounds, 0.82, 0.48, 0.06, wallInsets),
        ...generateWallAnchorCandidates(bounds, 0.48, 0.06, ['east', 'west', 'south', 'north'], wallInsets),
      ];
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-washbasin',
        vanityCandidates,
        { avoidWindows: true, pad: 0.04, wallOBBs },
      ) ||
        tryPlaceAny(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-washbasin',
          vanityCandidates,
          { avoidWindows: false, pad: 0.04, wallOBBs },
        );
      break;
    }

    case 'balcony':
    case 'verandah': {
      // Keep narrow transit balconies/porches connecting 2+ doors clear of seating
      const passageCount = getRoomPassageOpenings(room, floor).length;
      const isNarrowTransitBalcony = Math.min(w, d) < 1.85 && passageCount >= 2;
      if (!isNarrowTransitBalcony) {
        tryPlaceAny(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-outdoor-chair',
          [
            { pos: { x: cx, z: cz }, rot: 0 },
            { pos: { x: bounds.minX + 0.85, z: cz }, rot: 0 },
            { pos: { x: bounds.maxX - 0.85, z: cz }, rot: 0 },
          ],
        );
      }
      // Check planters only against actual swinging doors (not wide open porch archways)
      // so flanking porch corners can receive planters without blocking entry circulation.
      const solidDoorOnly = floor.openings
        .filter((op) => op.type === 'door' || op.type === 'sliding_door' || op.type === 'gate')
        .map((op) => {
          const wall = floor.walls.find((ww) => ww.id === op.wallId);
          return wall ? getDoorClearanceRect(wall, op) : null;
        })
        .filter((r): r is Rect2D => Boolean(r));
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        solidDoorOnly,
        windowClearances,
        room,
        'asset-planter',
        [
          { pos: { x: bounds.minX + 0.24 + wallInsets.west, z: cz }, rot: 0 },
          { pos: { x: bounds.minX + 0.24 + wallInsets.west, z: bounds.maxZ - 0.24 - wallInsets.south }, rot: 0 },
        ],
        { avoidWindows: false, pad: 0.04, wallOBBs },
      );
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        solidDoorOnly,
        windowClearances,
        room,
        'asset-planter',
        [
          { pos: { x: bounds.maxX - 0.24 - wallInsets.east, z: cz }, rot: 0 },
          { pos: { x: bounds.maxX - 0.24 - wallInsets.east, z: bounds.maxZ - 0.24 - wallInsets.south }, rot: 0 },
        ],
        { avoidWindows: false, pad: 0.04, wallOBBs },
      );
      break;
    }

    case 'parking': {
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-car-suv',
        [
          { pos: { x: cx, z: cz + 0.25 }, rot: 0 },
          { pos: { x: cx, z: cz }, rot: 0 },
        ],
        { ignoreDoorClearance: true },
      );
      break;
    }

    case 'utility': {
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-planter',
        [
          { pos: { x: bounds.maxX - 0.24 - wallInsets.east, z: cz }, rot: 0 },
          { pos: { x: bounds.minX + 0.24 + wallInsets.west, z: cz }, rot: 0 },
        ],
        { wallOBBs },
      );
      break;
    }

    default: {
      // Context-aware furnishing for study / office / library rooms classified as 'other'
      if (room.type === 'other' && /\b(study|office|work ?room|library|den)\b/i.test(room.name)) {
        tryPlaceAny(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-desk',
          [
            { pos: { x: bounds.minX + 0.29 + wallInsets.west, z: cz }, rot: Math.PI / 2 },
            { pos: { x: bounds.maxX - 0.29 - wallInsets.east, z: cz }, rot: -Math.PI / 2 },
            { pos: { x: cx, z: bounds.minZ + 0.29 + wallInsets.north }, rot: 0 },
            { pos: { x: cx, z: bounds.maxZ - 0.29 - wallInsets.south }, rot: Math.PI },
          ],
          { pad: 0.12, wallOBBs },
        );
        if (w >= 2.2 && d >= 2.2) {
          tryPlaceAny(
            placed,
            occupied,
            roomRect,
            doorClearances,
            windowClearances,
            room,
            'asset-floor-lamp',
            [
              { pos: { x: bounds.maxX - 0.22 - wallInsets.east - 0.08, z: bounds.maxZ - 0.22 - wallInsets.south - 0.08 }, rot: 0 },
              { pos: { x: bounds.minX + 0.22 + wallInsets.west + 0.08, z: bounds.maxZ - 0.22 - wallInsets.south - 0.08 }, rot: 0 },
            ],
            { wallOBBs },
          );
        }
      }
      break;
    }
  }

  if (staircaseClearances.length === 0) return placed;
  return placed.filter((item) => {
    const r = makeRect(item.position, item.dimensions.width, item.dimensions.depth, item.rotation, 0);
    return !staircaseClearances.some((sc) => rectsOverlap(r, sc));
  });
}

export function autoFurnishFloor(floor: Floor): FurnitureItem[] {
  const precomputed: FloorClearanceCache = {
    doorClearances: buildDoorClearances(floor),
    windowClearances: buildWindowClearances(floor),
    staircaseClearances: buildStaircaseClearances(floor),
    wallOBBs: buildWallSlabOBBs(floor),
  };
  const result: FurnitureItem[] = [];
  for (const room of floor.rooms) {
    result.push(...autoFurnishRoom(room, floor, undefined, precomputed));
  }
  return result;
}

export interface LayoutRepairOptions {
  maxPasses?: number;
  lockedItemIds?: string[];
  mainPathWidth?: number;
}

export interface LayoutRepairResult {
  items: FurnitureItem[];
  movedIds: string[];
  unrepairedIds: string[];
  passesUsed: number;
  remainingConflictIds: string[];
}

export function getRoomDoorClearanceOBBs(room: Room, floor: Floor): OBB2D[] {
  const zones: OBB2D[] = [];
  const openings = getRoomPassageOpenings(room, floor);
  for (const op of openings) {
    const wall = floor.walls.find((w) => w.id === op.wallId);
    if (!wall) continue;
    const swing = getOrientedDoorSwingOBB(wall, op, room);
    if (swing) zones.push(swing);
    const strip = getOrientedDoorwayStripOBB(wall, op, op.type === 'door' ? 0.65 : 0.52, room);
    if (strip) zones.push(strip);
  }
  return zones;
}

function findConflictingFurnitureIds(
  room: Room,
  roomItems: FurnitureItem[],
  doorZones: OBB2D[],
): Set<string> {
  const bad = new Set<string>();
  const solids = roomItems.filter((it) => isSolidFurniture(it) && it.category !== 'car');

  for (const item of solids) {
    const obb = furnitureToOBB(item);
    if (!isPointInPolygon(item.position, room.boundary) || !obbInsidePolygon(obb, room.boundary, 0.02)) {
      bad.add(item.id);
    }
    for (const dz of doorZones) {
      if (obbOverlapSAT(obb, dz, 0.02).overlapping) {
        bad.add(item.id);
        break;
      }
    }
  }

  for (let i = 0; i < solids.length; i++) {
    for (let j = i + 1; j < solids.length; j++) {
      const a = solids[i];
      const b = solids[j];
      if (obbOverlapSAT(furnitureToOBB(a), furnitureToOBB(b), 0.015).overlapping) {
        // Keep the larger anchor piece if possible; flag the smaller one first
        const areaA = a.dimensions.width * a.dimensions.depth;
        const areaB = b.dimensions.width * b.dimensions.depth;
        bad.add(areaA <= areaB ? a.id : b.id);
      }
    }
  }

  return bad;
}

function generateRepairCandidates(room: Room, item: FurnitureItem): Array<{ pos: Point2D; rot: number }> {
  const b = computeRoomBounds(room.boundary);
  const candidates: Array<{ pos: Point2D; rot: number }> = [];
  const step = Math.max(0.35, Math.min(0.65, Math.max(b.width, b.depth) / 10));
  const rotations = [item.rotation, 0, Math.PI / 2, Math.PI, -Math.PI / 2];
  const uniqueRots = Array.from(new Set(rotations.map((r) => Number(r.toFixed(3)))));

  // Sample interior grid favoring wall-hugging spots first (leaves center corridor open)
  const pts: Array<{ pos: Point2D; wallDist: number }> = [];
  for (let x = b.minX + 0.3; x <= b.maxX - 0.3 + 1e-4; x += step) {
    for (let z = b.minZ + 0.3; z <= b.maxZ - 0.3 + 1e-4; z += step) {
      const pos = { x: Number(x.toFixed(3)), z: Number(z.toFixed(3)) };
      if (!isPointInPolygon(pos, room.boundary)) continue;
      const wallDist = Math.min(x - b.minX, b.maxX - x, z - b.minZ, b.maxZ - z);
      pts.push({ pos, wallDist });
    }
  }
  pts.sort((a, bPt) => a.wallDist - bPt.wallDist);

  // Keep candidate search bounded for snappy performance on laptops
  const limitedPts = pts.slice(0, 64);
  for (const p of limitedPts) {
    for (const rot of uniqueRots) {
      candidates.push({ pos: p.pos, rot });
    }
  }
  return candidates;
}

function findLegalReplacement(
  room: Room,
  floor: Floor,
  item: FurnitureItem,
  otherItems: FurnitureItem[],
  doorZones: OBB2D[],
  mainPathWidth: number,
  checkCirculation: boolean,
): FurnitureItem | null {
  const solids = otherItems.filter((it) => isSolidFurniture(it) && it.category !== 'car');
  const candidates = generateRepairCandidates(room, item);

  let bestLegal: FurnitureItem | null = null;
  let bestScore = Infinity;

  for (const cand of candidates) {
    const obb: OBB2D = {
      center: cand.pos,
      width: item.dimensions.width,
      depth: item.dimensions.depth,
      rotation: cand.rot,
    };
    if (!obbInsidePolygon(obb, room.boundary, 0.03)) continue;

    let blocked = false;
    for (const dz of doorZones) {
      if (obbOverlapSAT(obb, dz, 0.02).overlapping) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;

    for (const other of solids) {
      if (obbOverlapSAT(obb, furnitureToOBB(other), -0.02).overlapping) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;

    const trialItem: FurnitureItem = {
      ...item,
      position: cand.pos,
      rotation: cand.rot,
    };

    if (checkCirculation) {
      const circ = analyzeRoomCirculation(room, floor, [...otherItems, trialItem], {
        mainPathWidth: BODY_WIDTH,
        bodyWidth: BODY_WIDTH,
      });
      if (circ.disconnectedOpeningPairs.length > 0 || circ.isolatedAreaSqm > 1.0) {
        continue;
      }
      // Prefer candidates closest to original position while keeping main path open
      const moveDist = Math.hypot(cand.pos.x - item.position.x, cand.pos.z - item.position.z);
      const comfortPenalty =
        circ.narrowestCorridorMeters !== null && circ.narrowestCorridorMeters < mainPathWidth ? 1.5 : 0;
      const score = moveDist + comfortPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestLegal = trialItem;
        if (score < 0.8) break; // Early exit on a clean minimal nudge
      }
    } else {
      const moveDist = Math.hypot(cand.pos.x - item.position.x, cand.pos.z - item.position.z);
      if (moveDist < bestScore) {
        bestScore = moveDist;
        bestLegal = trialItem;
      }
    }
  }

  return bestLegal;
}

/**
 * Conservative automatic layout repair for a single room.
 * - Moves ONLY furniture causing OBB collisions, boundary leaks, door blockage, or broken walking routes.
 * - Never invents doors, modifies walls/rooms, or deletes valid items (keeps unfixable items and reports them).
 */
export function repairRoomLayout(
  room: Room,
  floor: Floor,
  items: FurnitureItem[],
  options?: LayoutRepairOptions,
): LayoutRepairResult {
  const maxPasses = Math.max(1, Math.min(5, options?.maxPasses ?? 3));
  const locked = new Set(options?.lockedItemIds ?? []);
  const mainPathWidth = options?.mainPathWidth ?? MAIN_PATH_WIDTH;
  const doorZones = getRoomDoorClearanceOBBs(room, floor);

  let work = items.map((it) => ({ ...it, position: { ...it.position } }));
  const movedSet = new Set<string>();
  const unrepairedSet = new Set<string>();
  let passesUsed = 0;

  for (let pass = 0; pass < maxPasses; pass++) {
    passesUsed++;
    const conflicts = findConflictingFurnitureIds(room, work, doorZones);

    // Also include circulation relief if body-width walking paths are broken
    const circBefore = analyzeRoomCirculation(room, floor, work, {
      mainPathWidth: BODY_WIDTH,
      bodyWidth: BODY_WIDTH,
    });
    const circulationBroken =
      circBefore.disconnectedOpeningPairs.length > 0 || circBefore.isolatedAreaSqm > 1.0;

    if (conflicts.size === 0 && !circulationBroken) break;

    let progress = false;

    // 1. First repair hard OBB / boundary / door-zone conflicts
    if (conflicts.size > 0) {
      const toFix = work
        .filter((it) => conflicts.has(it.id) && !locked.has(it.id))
        .sort((a, b) => a.dimensions.width * a.dimensions.depth - b.dimensions.width * b.dimensions.depth);

      for (const target of toFix) {
        const others = work.filter((it) => it.id !== target.id);
        const replacement = findLegalReplacement(room, floor, target, others, doorZones, mainPathWidth, true)
          ?? findLegalReplacement(room, floor, target, others, doorZones, mainPathWidth, false);
        if (replacement) {
          work = [...others, replacement];
          movedSet.add(target.id);
          unrepairedSet.delete(target.id);
          progress = true;
        } else {
          // Never delete valid user assets; keep original and report honestly
          unrepairedSet.add(target.id);
        }
      }
    }

    // 2. Relieve broken circulation by lifting one movable item at a time (smallest first)
    if (circulationBroken) {
      const movables = work
        .filter((it) => isSolidFurniture(it) && it.category !== 'car' && !locked.has(it.id))
        .sort((a, b) => a.dimensions.width * a.dimensions.depth - b.dimensions.width * b.dimensions.depth);

      for (const target of movables) {
        const others = work.filter((it) => it.id !== target.id);
        const without = analyzeRoomCirculation(room, floor, others, {
          mainPathWidth: BODY_WIDTH,
          bodyWidth: BODY_WIDTH,
        });
        const helped =
          without.disconnectedOpeningPairs.length < circBefore.disconnectedOpeningPairs.length ||
          without.isolatedAreaSqm + 0.25 < circBefore.isolatedAreaSqm;
        if (!helped) continue;

        const replacement = findLegalReplacement(room, floor, target, others, doorZones, mainPathWidth, true);
        if (replacement) {
          work = [...others, replacement];
          movedSet.add(target.id);
          unrepairedSet.delete(target.id);
          progress = true;
          break;
        }
      }
    }

    if (!progress) break;
  }

  const remaining = findConflictingFurnitureIds(room, work, doorZones);
  return {
    items: work,
    movedIds: Array.from(movedSet),
    unrepairedIds: Array.from(unrepairedSet),
    passesUsed,
    remainingConflictIds: Array.from(remaining),
  };
}

/**
 * Applies conservative furniture layout repair across every room on a floor
 * without changing architectural geometry, doors, or walls.
 */
export function repairFloorFurniture(
  floor: Floor,
  options?: LayoutRepairOptions,
): {
  floor: Floor;
  movedIds: string[];
  unrepairedIds: string[];
  remainingConflictIds: string[];
} {
  const nextFurniture: FurnitureItem[] = [];
  const movedIds: string[] = [];
  const unrepairedIds: string[] = [];
  const remainingConflictIds: string[] = [];

  for (const room of floor.rooms) {
    const roomItems = floor.furniture.filter((it) => it.roomId === room.id);
    if (roomItems.length === 0 || room.type === 'parking') {
      nextFurniture.push(...roomItems);
      continue;
    }
    const res = repairRoomLayout(room, floor, roomItems, options);
    nextFurniture.push(...res.items);
    movedIds.push(...res.movedIds);
    unrepairedIds.push(...res.unrepairedIds);
    remainingConflictIds.push(...res.remainingConflictIds);
  }

  // Preserve any orphaned furniture items untouched for validator reporting
  const validRoomIds = new Set(floor.rooms.map((r) => r.id));
  for (const it of floor.furniture) {
    if (!validRoomIds.has(it.roomId)) {
      nextFurniture.push(it);
    }
  }

  return {
    floor: {
      ...floor,
      furniture: nextFurniture,
    },
    movedIds,
    unrepairedIds,
    remainingConflictIds,
  };
}
