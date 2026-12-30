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

interface FloorClearanceCache {
  doorClearances: Rect2D[];
  windowClearances: Rect2D[];
  staircaseClearances: Rect2D[];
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
  },
): boolean {
  const def = findFurnitureAsset(assetId);
  if (!def) return false;
  const pad = options?.allowOverlap ? 0.02 : options?.pad ?? 0.05;
  const rect = makeRect(position, def.dimensions.width, def.dimensions.depth, rotation, pad);

  // Fast AABB reject first, then strict polygon containment (supports L-shaped/irregular rooms!)
  const margin = options?.allowOverlap ? 0.02 : 0.06;
  if (
    rect.minX < roomRect.minX + margin ||
    rect.maxX > roomRect.maxX - margin ||
    rect.minZ < roomRect.minZ + margin ||
    rect.maxZ > roomRect.maxZ - margin
  ) {
    return false;
  }

  const rawRect = makeRect(position, def.dimensions.width, def.dimensions.depth, rotation, 0);
  if (!isRectInsidePolygon(rawRect.minX, rawRect.maxX, rawRect.minZ, rawRect.maxZ, room.boundary, 0.03)) {
    return false;
  }
  const itemOBB: OBB2D = {
    center: position,
    width: def.dimensions.width,
    depth: def.dimensions.depth,
    rotation,
  };
  if (!options?.allowOverlap && !obbInsidePolygon(itemOBB, room.boundary, 0.02)) {
    return false;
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
    dimensions: { ...def.dimensions },
    primaryMaterialId: options?.primaryMaterialId ?? def.defaultMaterialId,
    accentColor: options?.accentColor ?? def.accentColor,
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
  const placed: FurnitureItem[] = [];
  const occupied: Rect2D[] = [];
  const safeCenter = getPolygonInteriorPoint(room.boundary);
  const cx = safeCenter.x;
  const cz = safeCenter.z;
  const w = bounds.width;
  const d = bounds.depth;

  switch (room.type) {
    case 'bedroom': {
      // Skip oversized beds in cramped rooms; prefer wall-anchored poses before any floating center fallback
      const bedAsset = w >= 3.6 && d >= 3.3 ? 'asset-bed-king' : 'asset-bed-queen';
      const wallBedCandidates = [
        { pos: { x: bounds.minX + Math.min(w * 0.48, 1.85), z: bounds.minZ + 1.18 }, rot: 0 },
        { pos: { x: bounds.maxX - Math.min(w * 0.48, 1.85), z: bounds.minZ + 1.18 }, rot: 0 },
        { pos: { x: bounds.maxX - 1.18, z: cz }, rot: -Math.PI / 2 },
        { pos: { x: bounds.minX + 1.18, z: cz }, rot: Math.PI / 2 },
        { pos: { x: bounds.maxX - 1.18, z: bounds.minZ + 1.2 }, rot: -Math.PI / 2 },
        { pos: { x: bounds.minX + 1.18, z: bounds.minZ + 1.2 }, rot: Math.PI / 2 },
        { pos: { x: cx, z: bounds.maxZ - 1.18 }, rot: Math.PI },
      ];
      const bedPlaced =
        tryPlaceAny(placed, occupied, roomRect, doorClearances, windowClearances, room, bedAsset, wallBedCandidates, {
          primaryMaterialId: accentMaterialId,
          pad: 0.1,
        }) ||
        tryPlaceAny(placed, occupied, roomRect, doorClearances, windowClearances, room, bedAsset, wallBedCandidates, {
          primaryMaterialId: accentMaterialId,
          pad: 0.06,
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
            [...wallBedCandidates, { pos: { x: cx, z: cz }, rot: 0 }],
            { primaryMaterialId: accentMaterialId, pad: 0.08 },
          )) ||
        tryPlaceAny(placed, occupied, roomRect, doorClearances, windowClearances, room, bedAsset, [{ pos: { x: cx, z: cz }, rot: 0 }], {
          primaryMaterialId: accentMaterialId,
          pad: 0.1,
        });

      if (bedPlaced) {
        const bedItem = placed[placed.length - 1];
        if (Math.abs(bedItem.rotation) < 0.2) {
          tryPlace(
            placed,
            occupied,
            roomRect,
            doorClearances,
            windowClearances,
            room,
            'asset-nightstand',
            { x: bedItem.position.x - bedItem.dimensions.width * 0.5 - 0.34, z: bedItem.position.z - 0.78 },
            0,
          );
          tryPlace(
            placed,
            occupied,
            roomRect,
            doorClearances,
            windowClearances,
            room,
            'asset-nightstand',
            { x: bedItem.position.x + bedItem.dimensions.width * 0.5 + 0.34, z: bedItem.position.z - 0.78 },
            0,
          );
        }
      }

      if (w >= 2.8 && d >= 2.8) {
        tryPlaceAny(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-wardrobe-sliding',
          [
            { pos: { x: bounds.maxX - 0.45, z: bounds.maxZ - 1.15 }, rot: Math.PI / 2 },
            { pos: { x: bounds.minX + 0.45, z: bounds.maxZ - 1.15 }, rot: Math.PI / 2 },
            { pos: { x: bounds.maxX - 0.45, z: bounds.minZ + 1.15 }, rot: Math.PI / 2 },
            { pos: { x: bounds.minX + 0.45, z: bounds.minZ + 1.15 }, rot: Math.PI / 2 },
            { pos: { x: cx, z: bounds.maxZ - 0.45 }, rot: Math.PI },
          ],
          { avoidWindows: true, pad: 0.15 },
        );
      }

      tryPlace(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-rug-large',
        { x: cx, z: cz + 0.2 },
        0,
        { allowOverlap: true },
      );

      if (w >= 3.4 && d >= 3.4) {
        tryPlaceAny(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-desk',
          [
            { pos: { x: bounds.minX + 0.85, z: bounds.maxZ - 0.55 }, rot: Math.PI },
            { pos: { x: bounds.maxX - 0.85, z: bounds.maxZ - 0.55 }, rot: Math.PI },
          ],
          { pad: 0.2 },
        );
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
      tryPlace(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-rug-large',
        { x: cx, z: cz },
        0,
        { allowOverlap: true },
      );
      const sofaAsset = w >= 4.2 && d >= 3.8 ? 'asset-sofa-lshape' : 'asset-sofa-3seat';
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        sofaAsset,
        [
          { pos: { x: cx, z: bounds.maxZ - 0.85 }, rot: Math.PI },
          { pos: { x: cx, z: bounds.minZ + 0.85 }, rot: 0 },
          { pos: { x: bounds.maxX - 0.85, z: cz }, rot: -Math.PI / 2 },
          { pos: { x: bounds.minX + 0.85, z: cz }, rot: Math.PI / 2 },
        ],
        { primaryMaterialId: accentMaterialId, pad: 0.15 },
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
          { pos: { x: cx, z: cz + 0.05 }, rot: 0 },
          { pos: { x: cx, z: cz - 0.3 }, rot: 0 },
          { pos: { x: cx + 0.4, z: cz }, rot: Math.PI / 2 },
        ],
        { pad: 0.25 },
      );
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-tv-unit',
        [
          { pos: { x: cx, z: bounds.minZ + 0.42 }, rot: 0 },
          { pos: { x: cx, z: bounds.maxZ - 0.42 }, rot: Math.PI },
          { pos: { x: bounds.minX + 0.42, z: cz }, rot: Math.PI / 2 },
          { pos: { x: bounds.maxX - 0.42, z: cz }, rot: -Math.PI / 2 },
        ],
        { avoidWindows: false, pad: 0.1 },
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
          { pos: { x: bounds.maxX - 0.45, z: bounds.maxZ - 0.45 }, rot: 0 },
          { pos: { x: bounds.minX + 0.45, z: bounds.maxZ - 0.45 }, rot: 0 },
        ],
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
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-kitchen-counter',
        [
          { pos: { x: cx, z: bounds.minZ + 0.46 }, rot: 0 },
          { pos: { x: cx, z: bounds.maxZ - 0.46 }, rot: Math.PI },
          { pos: { x: bounds.minX + 0.46, z: cz }, rot: Math.PI / 2 },
          { pos: { x: bounds.maxX - 0.46, z: cz }, rot: -Math.PI / 2 },
        ],
        { avoidWindows: false, pad: 0.08 },
      );
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-kitchen-stove',
        [
          { pos: { x: bounds.maxX - 0.46, z: bounds.minZ + 1.55 }, rot: -Math.PI / 2 },
          { pos: { x: bounds.minX + 0.46, z: bounds.minZ + 1.55 }, rot: Math.PI / 2 },
          { pos: { x: bounds.maxX - 0.46, z: cz }, rot: -Math.PI / 2 },
        ],
        { avoidWindows: false, pad: 0.08 },
      );
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-fridge',
        [
          { pos: { x: bounds.minX + 0.56, z: bounds.maxZ - 0.56 }, rot: Math.PI },
          { pos: { x: bounds.maxX - 0.56, z: bounds.maxZ - 0.56 }, rot: Math.PI },
          { pos: { x: bounds.minX + 0.56, z: bounds.minZ + 0.56 }, rot: 0 },
        ],
        { avoidWindows: true, pad: 0.08 },
      );
      break;
    }

    case 'bathroom':
    case 'toilet': {
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-toilet',
        [
          { pos: { x: bounds.minX + 0.42, z: bounds.minZ + 0.52 }, rot: 0 },
          { pos: { x: bounds.maxX - 0.42, z: bounds.minZ + 0.52 }, rot: 0 },
          { pos: { x: bounds.minX + 0.42, z: bounds.maxZ - 0.52 }, rot: Math.PI },
        ],
        { avoidWindows: false, pad: 0.06 },
      );
      tryPlaceAny(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-washbasin',
        [
          { pos: { x: bounds.maxX - 0.5, z: bounds.minZ + 0.42 }, rot: 0 },
          { pos: { x: bounds.minX + 0.5, z: bounds.minZ + 0.42 }, rot: 0 },
          { pos: { x: bounds.maxX - 0.5, z: bounds.maxZ - 0.42 }, rot: Math.PI },
        ],
        { avoidWindows: false, pad: 0.06 },
      );
      if (d >= 2.0 && w >= 1.55) {
        tryPlaceAny(
          placed,
          occupied,
          roomRect,
          doorClearances,
          windowClearances,
          room,
          'asset-shower',
          [
            { pos: { x: bounds.minX + 0.58, z: bounds.maxZ - 0.58 }, rot: 0 },
            { pos: { x: bounds.maxX - 0.58, z: bounds.maxZ - 0.58 }, rot: 0 },
          ],
          { avoidWindows: false, pad: 0.06 },
        );
      }
      break;
    }

    case 'balcony':
    case 'verandah': {
      // Keep narrow transit balconies connecting 2+ doors clear for unobstructed walking access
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
            { pos: { x: bounds.minX + 0.75, z: cz }, rot: 0 },
            { pos: { x: bounds.maxX - 0.75, z: cz }, rot: 0 },
          ],
        );
      }
      tryPlace(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-planter',
        { x: bounds.minX + 0.42, z: cz },
        0,
      );
      tryPlace(
        placed,
        occupied,
        roomRect,
        doorClearances,
        windowClearances,
        room,
        'asset-planter',
        { x: bounds.maxX - 0.42, z: cz },
        0,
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
          { pos: { x: bounds.maxX - 0.42, z: cz }, rot: 0 },
          { pos: { x: bounds.minX + 0.42, z: cz }, rot: 0 },
        ],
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
            { pos: { x: bounds.minX + 0.55, z: cz }, rot: Math.PI / 2 },
            { pos: { x: bounds.maxX - 0.55, z: cz }, rot: -Math.PI / 2 },
            { pos: { x: cx, z: bounds.minZ + 0.55 }, rot: 0 },
            { pos: { x: cx, z: bounds.maxZ - 0.55 }, rot: Math.PI },
          ],
          { pad: 0.12 },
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
              { pos: { x: bounds.maxX - 0.42, z: bounds.maxZ - 0.42 }, rot: 0 },
              { pos: { x: bounds.minX + 0.42, z: bounds.maxZ - 0.42 }, rot: 0 },
            ],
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
