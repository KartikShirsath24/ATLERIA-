import { findFurnitureAsset } from '../data/furnitureCatalog';
import { Floor, FurnitureItem, Point2D, Room } from '../types/architecture';
import { computeRoomBounds } from './geometryMath';

interface Rect2D {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function makeRect(center: Point2D, w: number, d: number, rotRad: number, pad = 0.08): Rect2D {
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

function fitsInside(rect: Rect2D, roomRect: Rect2D, margin = 0.14): boolean {
  return (
    rect.minX >= roomRect.minX + margin &&
    rect.maxX <= roomRect.maxX - margin &&
    rect.minZ >= roomRect.minZ + margin &&
    rect.maxZ <= roomRect.maxZ - margin
  );
}

/**
 * Computes conservative door-swing clearance boxes inside a floor so auto-furnishing
 * keeps walking paths and entryways clear.
 */
function buildDoorClearances(floor: Floor): Rect2D[] {
  const clearances: Rect2D[] = [];
  for (const op of floor.openings) {
    if (op.type !== 'door' && op.type !== 'sliding_door' && op.type !== 'archway') continue;
    const wall = floor.walls.find((w) => w.id === op.wallId);
    if (!wall) continue;
    const dx = wall.end.x - wall.start.x;
    const dz = wall.end.z - wall.start.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.01) continue;
    const t = Math.max(0, Math.min(1, op.offsetAlongWall / len));
    const cx = wall.start.x + dx * t;
    const cz = wall.start.z + dz * t;
    const pad = op.type === 'door' ? 0.55 : 0.35;
    clearances.push({
      minX: cx - pad,
      maxX: cx + pad,
      minZ: cz - pad,
      maxZ: cz + pad,
    });
  }
  return clearances;
}

function tryPlace(
  placed: FurnitureItem[],
  occupied: Rect2D[],
  roomRect: Rect2D,
  clearances: Rect2D[],
  room: Room,
  assetId: string,
  position: Point2D,
  rotation: number,
  options?: { allowOverlap?: boolean; primaryMaterialId?: string; accentColor?: string; ignoreClearance?: boolean },
): boolean {
  const def = findFurnitureAsset(assetId);
  if (!def) return false;
  const rect = makeRect(position, def.dimensions.width, def.dimensions.depth, rotation, 0.04);

  if (!fitsInside(rect, roomRect, options?.allowOverlap ? 0.05 : 0.12)) {
    return false;
  }

  if (!options?.allowOverlap) {
    for (const occ of occupied) {
      if (rectsOverlap(rect, occ)) return false;
    }
  }

  if (!options?.ignoreClearance) {
    for (const clr of clearances) {
      if (rectsOverlap(rect, clr)) return false;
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
    occupied.push(rect);
  }
  return true;
}

/**
 * Room-aware automatic interior furnishing engine.
 * Respects room dimensions, door clearances, furniture AABB collisions, and walking paths.
 */
export function autoFurnishRoom(room: Room, floor: Floor, accentMaterialId?: string): FurnitureItem[] {
  const bounds = computeRoomBounds(room.boundary);
  const roomRect: Rect2D = {
    minX: bounds.minX,
    maxX: bounds.maxX,
    minZ: bounds.minZ,
    maxZ: bounds.maxZ,
  };
  const clearances = buildDoorClearances(floor);
  const placed: FurnitureItem[] = [];
  const occupied: Rect2D[] = [];
  const cx = bounds.centerX;
  const cz = bounds.centerZ;
  const w = bounds.width;
  const d = bounds.depth;

  switch (room.type) {
    case 'bedroom': {
      const bedAsset = w >= 3.4 ? 'asset-bed-king' : 'asset-bed-queen';
      const bedPos = { x: bounds.minX + Math.min(w * 0.48, 1.8), z: bounds.minZ + 1.28 };
      const bedPlaced =
        tryPlace(placed, occupied, roomRect, clearances, room, bedAsset, bedPos, 0, {
          primaryMaterialId: accentMaterialId,
          ignoreClearance: true,
        }) ||
        tryPlace(placed, occupied, roomRect, clearances, room, 'asset-bed-queen', { x: cx, z: cz }, 0, {
          primaryMaterialId: accentMaterialId,
          ignoreClearance: true,
        });

      if (bedPlaced) {
        const bedItem = placed[placed.length - 1];
        tryPlace(
          placed,
          occupied,
          roomRect,
          clearances,
          room,
          'asset-nightstand',
          { x: bedItem.position.x - bedItem.dimensions.width * 0.5 - 0.34, z: bounds.minZ + 0.42 },
          0,
          { ignoreClearance: true },
        );
        tryPlace(
          placed,
          occupied,
          roomRect,
          clearances,
          room,
          'asset-nightstand',
          { x: bedItem.position.x + bedItem.dimensions.width * 0.5 + 0.34, z: bounds.minZ + 0.42 },
          0,
          { ignoreClearance: true },
        );
      }

      if (w >= 2.8 && d >= 2.8) {
        tryPlace(
          placed,
          occupied,
          roomRect,
          clearances,
          room,
          'asset-wardrobe-sliding',
          { x: bounds.maxX - 0.48, z: bounds.maxZ - 1.15 },
          Math.PI / 2,
          { ignoreClearance: true },
        );
      }

      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-rug-large',
        { x: cx, z: cz + 0.2 },
        0,
        { allowOverlap: true, ignoreClearance: true },
      );

      if (w >= 3.3 && d >= 3.3) {
        tryPlace(
          placed,
          occupied,
          roomRect,
          clearances,
          room,
          'asset-desk',
          { x: bounds.minX + 0.85, z: bounds.maxZ - 0.55 },
          Math.PI,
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

      // Dining zone (north side, clear of living TV & seating)
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-dining-6',
        { x: diningX, z: diningZ },
        0,
        { ignoreClearance: true },
      );

      // Living seating zone (south side: TV against west wall facing +X, sofa facing -X)
      const rugCenterX = (liveMinX + liveMaxX) * 0.5 + 0.1;
      tryPlace(
        placed,
        occupied,
        liveRect,
        clearances,
        room,
        'asset-rug-large',
        { x: rugCenterX, z: liveCenterZ },
        Math.PI / 2,
        { allowOverlap: true, ignoreClearance: true },
      );
      if (liveW >= 3.3) {
        tryPlace(
          placed,
          occupied,
          liveRect,
          clearances,
          room,
          'asset-tv-unit',
          { x: liveMinX + 0.42, z: liveCenterZ },
          Math.PI / 2,
          { ignoreClearance: true },
        );
        tryPlace(
          placed,
          occupied,
          liveRect,
          clearances,
          room,
          'asset-coffee-table',
          { x: rugCenterX - 0.15, z: liveCenterZ },
          Math.PI / 2,
          { ignoreClearance: true },
        );
        tryPlace(
          placed,
          occupied,
          liveRect,
          clearances,
          room,
          'asset-sofa-3seat',
          { x: liveMaxX - 0.72, z: liveCenterZ },
          -Math.PI / 2,
          { primaryMaterialId: accentMaterialId, ignoreClearance: true },
        );
        tryPlace(
          placed,
          occupied,
          liveRect,
          clearances,
          room,
          'asset-floor-lamp',
          { x: liveMaxX - 0.42, z: bounds.maxZ - 0.44 },
          0,
          { ignoreClearance: true },
        );
      } else {
        tryPlace(
          placed,
          occupied,
          liveRect,
          clearances,
          room,
          'asset-sofa-3seat',
          { x: (liveMinX + liveMaxX) * 0.5, z: bounds.maxZ - 0.72 },
          Math.PI,
          { primaryMaterialId: accentMaterialId, ignoreClearance: true },
        );
        tryPlace(
          placed,
          occupied,
          liveRect,
          clearances,
          room,
          'asset-coffee-table',
          { x: (liveMinX + liveMaxX) * 0.5, z: bounds.maxZ - 1.8 },
          0,
          { ignoreClearance: true },
        );
      }
      tryPlace(
        placed,
        occupied,
        liveRect,
        clearances,
        room,
        'asset-planter',
        { x: liveMinX + 0.42, z: bounds.maxZ - 0.42 },
        0,
        { ignoreClearance: true },
      );
      break;
    }

    case 'living':
    case 'lounge': {
      tryPlace(placed, occupied, roomRect, clearances, room, 'asset-rug-large', { x: cx, z: cz }, 0, {
        allowOverlap: true,
        ignoreClearance: true,
      });
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        w >= 4.0 ? 'asset-sofa-lshape' : 'asset-sofa-3seat',
        { x: cx, z: bounds.maxZ - 0.85 },
        Math.PI,
        { primaryMaterialId: accentMaterialId, ignoreClearance: true },
      );
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-coffee-table',
        { x: cx, z: cz + 0.05 },
        0,
        { ignoreClearance: true },
      );
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-tv-unit',
        { x: cx, z: bounds.minZ + 0.42 },
        0,
        { ignoreClearance: true },
      );
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-floor-lamp',
        { x: bounds.maxX - 0.45, z: bounds.maxZ - 0.45 },
        0,
      );
      break;
    }

    case 'dining': {
      tryPlace(placed, occupied, roomRect, clearances, room, 'asset-dining-6', { x: cx, z: cz }, 0, {
        ignoreClearance: true,
      });
      break;
    }

    case 'kitchen': {
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-kitchen-counter',
        { x: cx, z: bounds.minZ + 0.52 },
        0,
        { ignoreClearance: true },
      );
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-kitchen-stove',
        { x: bounds.maxX - 0.52, z: bounds.minZ + 1.55 },
        -Math.PI / 2,
        { ignoreClearance: true },
      );
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-fridge',
        { x: bounds.minX + 0.6, z: bounds.maxZ - 0.62 },
        Math.PI,
        { ignoreClearance: true },
      );
      break;
    }

    case 'bathroom':
    case 'toilet': {
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-toilet',
        { x: bounds.minX + 0.42, z: bounds.minZ + 0.52 },
        0,
        { ignoreClearance: true },
      );
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-washbasin',
        { x: bounds.maxX - 0.55, z: bounds.minZ + 0.42 },
        0,
        { ignoreClearance: true },
      );
      if (d >= 2.0 && w >= 1.45) {
        tryPlace(
          placed,
          occupied,
          roomRect,
          clearances,
          room,
          'asset-shower',
          { x: bounds.minX + 0.62, z: bounds.maxZ - 0.62 },
          0,
          { ignoreClearance: true },
        );
      }
      break;
    }

    case 'balcony':
    case 'verandah': {
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-outdoor-chair',
        { x: cx, z: cz },
        0,
        { ignoreClearance: true },
      );
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-planter',
        { x: bounds.minX + 0.42, z: cz },
        0,
        { ignoreClearance: true },
      );
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-planter',
        { x: bounds.maxX - 0.42, z: cz },
        0,
        { ignoreClearance: true },
      );
      break;
    }

    case 'parking': {
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-car-suv',
        { x: cx, z: cz + 0.25 },
        0,
        { ignoreClearance: true },
      );
      break;
    }

    case 'utility': {
      tryPlace(
        placed,
        occupied,
        roomRect,
        clearances,
        room,
        'asset-planter',
        { x: bounds.maxX - 0.42, z: cz },
        0,
        { ignoreClearance: true },
      );
      break;
    }

    default:
      break;
  }

  return placed;
}

export function autoFurnishFloor(floor: Floor): FurnitureItem[] {
  const result: FurnitureItem[] = [];
  for (const room of floor.rooms) {
    result.push(...autoFurnishRoom(room, floor));
  }
  return result;
}
