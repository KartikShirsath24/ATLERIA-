import { EXTERIOR_STYLE_PRESETS } from '../data/materials';
import {
  CanonicalBuilding,
  Column,
  Floor,
  Opening,
  Room,
  Staircase,
  UnplacedOpeningWarning,
  Wall,
} from '../types/architecture';
import { enrichBuildingRelationships } from './architecturalValidator';
import { autoFurnishFloor, repairFloorFurniture } from './autoFurnish';
import {
  computePolygonArea,
  isPointInPolygon,
  pointToSegmentDistance,
  recalculateBuildingFootprint,
  recalculateFloorElevations,
  wallAngle,
  wallLength,
} from './geometryMath';
import { AiFloorAnalysis } from './validation';

function pickFloorMaterial(type: Room['type']): string {
  switch (type) {
    case 'living':
    case 'living_dining':
    case 'dining':
    case 'lounge':
    case 'foyer':
      return 'mat-marble-ivory';
    case 'bedroom':
      return 'mat-wood-oak';
    case 'kitchen':
      return 'mat-tile-ceramic';
    case 'bathroom':
    case 'toilet':
    case 'utility':
      return 'mat-tile-bath';
    case 'parking':
    case 'verandah':
    case 'balcony':
      return 'mat-stone-slate';
    default:
      return 'mat-stone-travertine';
  }
}

type CompassSide = 'north' | 'south' | 'east' | 'west';

interface RoomEdgeRecord {
  roomId: string;
  roomName: string;
  side: CompassSide;
  a: { x: number; z: number };
  b: { x: number; z: number };
}

interface LineFamily {
  ox: number;
  oz: number;
  ux: number;
  uz: number;
  nx: number;
  nz: number;
  edges: Array<RoomEdgeRecord & { t0: number; t1: number }>;
}

function classifyEdgeSide(
  a: { x: number; z: number },
  b: { x: number; z: number },
  roomCenter: { x: number; z: number },
): CompassSide {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const midX = (a.x + b.x) * 0.5;
  const midZ = (a.z + b.z) * 0.5;
  if (Math.abs(dx) >= Math.abs(dz)) {
    return midZ <= roomCenter.z ? 'north' : 'south';
  }
  return midX <= roomCenter.x ? 'west' : 'east';
}

function buildAtomicWallsFromRooms(
  rooms: Room[],
  floorId: string,
  floorHeight: number,
): {
  walls: Wall[];
  wallMeta: Map<string, { adjacentRooms: Array<{ roomId: string; roomName: string; side: CompassSide }> }>;
} {
  // Collect all directed boundary edges from every room polygon
  const families: LineFamily[] = [];

  for (const room of rooms) {
    const b = room.boundary;
    if (b.length < 3) continue;
    const minX = Math.min(...b.map((p) => p.x));
    const maxX = Math.max(...b.map((p) => p.x));
    const minZ = Math.min(...b.map((p) => p.z));
    const maxZ = Math.max(...b.map((p) => p.z));
    const center = { x: (minX + maxX) * 0.5, z: (minZ + maxZ) * 0.5 };

    for (let i = 0; i < b.length; i++) {
      const a = b[i];
      const c = b[(i + 1) % b.length];
      const dx = c.x - a.x;
      const dz = c.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 0.05) continue;

      // Normalize direction so opposite edges share the same tangent orientation
      let ux = dx / len;
      let uz = dz / len;
      if (Math.abs(ux) > 1e-4 ? ux < 0 : uz < 0) {
        ux = -ux;
        uz = -uz;
      }
      const nx = -uz;
      const nz = ux;
      const side = classifyEdgeSide(a, c, center);

      // Find matching collinear line family (parallel & perpendicular offset <= 0.12 m)
      let fam = families.find((f) => {
        const cross = Math.abs(f.ux * uz - f.uz * ux);
        if (cross > 0.04) return false;
        const perp = Math.abs((a.x - f.ox) * f.nx + (a.z - f.oz) * f.nz);
        return perp <= 0.12;
      });

      if (!fam) {
        fam = { ox: a.x, oz: a.z, ux, uz, nx, nz, edges: [] };
        families.push(fam);
      }

      const ta = (a.x - fam.ox) * fam.ux + (a.z - fam.oz) * fam.uz;
      const tc = (c.x - fam.ox) * fam.ux + (c.z - fam.oz) * fam.uz;
      fam.edges.push({
        roomId: room.id,
        roomName: room.name,
        side,
        a,
        b: c,
        t0: Math.min(ta, tc),
        t1: Math.max(ta, tc),
      });
    }
  }

  const walls: Wall[] = [];
  const wallMeta = new Map<string, { adjacentRooms: Array<{ roomId: string; roomName: string; side: CompassSide }> }>();
  let wallIdx = 0;

  // Split every collinear family at all merged T-junction breakpoints into atomic segments
  for (const fam of families) {
    const rawBreaks = fam.edges.flatMap((e) => [e.t0, e.t1]).sort((p, q) => p - q);
    const breaks: number[] = [];
    for (const bp of rawBreaks) {
      if (breaks.length === 0 || bp - breaks[breaks.length - 1] > 0.06) {
        breaks.push(bp);
      }
    }

    for (let k = 0; k < breaks.length - 1; k++) {
      const s = breaks[k];
      const e = breaks[k + 1];
      if (e - s < 0.08) continue;
      const mid = (s + e) * 0.5;

      const covering = fam.edges.filter((ed) => ed.t0 <= mid + 0.02 && ed.t1 >= mid - 0.02);
      if (covering.length === 0) continue;

      // Deduplicate by roomId (avoid counting self-overlapping polygon edge twice)
      const byRoom = new Map<string, { roomId: string; roomName: string; side: CompassSide }>();
      for (const cov of covering) {
        if (!byRoom.has(cov.roomId)) {
          byRoom.set(cov.roomId, { roomId: cov.roomId, roomName: cov.roomName, side: cov.side });
        }
      }
      const adj = Array.from(byRoom.values());
      const segStart = {
        x: Number((fam.ox + fam.ux * s).toFixed(3)),
        z: Number((fam.oz + fam.uz * s).toFixed(3)),
      };
      const segEnd = {
        x: Number((fam.ox + fam.ux * e).toFixed(3)),
        z: Number((fam.oz + fam.uz * e).toFixed(3)),
      };
      const midPt = { x: (segStart.x + segEnd.x) * 0.5, z: (segStart.z + segEnd.z) * 0.5 };
      const nx = -fam.uz;
      const nz = fam.ux;
      const inPlus = rooms.some((r) => isPointInPolygon({ x: midPt.x + nx * 0.25, z: midPt.z + nz * 0.25 }, r.boundary));
      const inMinus = rooms.some((r) => isPointInPolygon({ x: midPt.x - nx * 0.25, z: midPt.z - nz * 0.25 }, r.boundary));
      // Treat wall as exterior when its two sides straddle interior/exterior space (avoids
      // falsely marking interior walls inside overlapping rooms as external).
      const isExternal = inPlus !== inMinus || (adj.length === 1 && !inPlus && !inMinus);
      const wallId = `${floorId}-wall-${wallIdx++}`;

      walls.push({
        id: wallId,
        floorId,
        start: {
          x: Number((fam.ox + fam.ux * s).toFixed(3)),
          z: Number((fam.oz + fam.uz * s).toFixed(3)),
        },
        end: {
          x: Number((fam.ox + fam.ux * e).toFixed(3)),
          z: Number((fam.oz + fam.uz * e).toFixed(3)),
        },
        thickness: isExternal ? 0.23 : 0.14,
        height: floorHeight,
        isExternal,
        materialId: isExternal ? 'mat-paint-warm-white' : 'mat-paint-ivory-int',
        interiorMaterialId: 'mat-paint-ivory-int',
        openingIds: [],
        confidence: isExternal ? 0.88 : 0.82,
        source: 'inferred',
      });
      wallMeta.set(wallId, { adjacentRooms: adj });
    }
  }

  return { walls, wallMeta };
}

function chooseSafeOffsetAlongWall(
  wallLen: number,
  width: number,
  desiredRatio: number | undefined,
  existing: Opening[],
  jambMargin = 0.08,
): number | null {
  const half = width * 0.5;
  const minCenter = half + jambMargin;
  const maxCenter = wallLen - half - jambMargin;
  if (maxCenter < minCenter - 0.01) return null;

  const isFree = (c: number) =>
    existing.every((ex) => Math.abs(c - ex.offsetAlongWall) >= (width + ex.width) * 0.5 + 0.12);

  if (desiredRatio !== undefined) {
    const clamped = Math.max(minCenter, Math.min(maxCenter, wallLen * desiredRatio));
    if (isFree(clamped)) return Number(clamped.toFixed(3));
  }

  // Try balanced candidate positions along the wall
  const candidates = [0.5, 0.3, 0.7, 0.2, 0.8, 0.4, 0.6];
  for (const r of candidates) {
    const c = Math.max(minCenter, Math.min(maxCenter, wallLen * r));
    if (isFree(c)) return Number(c.toFixed(3));
  }

  // Linear scan fallback
  for (let c = minCenter; c <= maxCenter; c += 0.15) {
    if (isFree(c)) return Number(c.toFixed(3));
  }
  return null;
}

export function deduplicateRoomNames<T extends { name: string }>(rooms: T[]): Array<T & { originalName: string }> {
  const counts = new Map<string, number>();
  for (const r of rooms) {
    const key = r.name.trim().toLowerCase() || 'unclassified room';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return rooms.map((r) => {
    const raw = r.name.trim() || 'Unclassified Room';
    const key = raw.toLowerCase();
    const total = counts.get(key) ?? 1;
    if (total <= 1) return { ...r, originalName: raw, name: raw };
    const idx = (seen.get(key) ?? 0) + 1;
    seen.set(key, idx);
    // Avoid double-numbering if name already ends with digits
    const hasTrailingNum = /\s\d+$/.test(raw);
    return { ...r, originalName: raw, name: hasTrailingNum ? `${raw} (${idx})` : `${raw} ${idx}` };
  });
}

export function sanitizeRoomBoundary(
  boundary: Array<{ x: number; z: number }>,
  eps = 0.02,
): Array<{ x: number; z: number }> {
  const cleaned: Array<{ x: number; z: number }> = [];
  for (const pt of boundary) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.z)) continue;
    const prev = cleaned[cleaned.length - 1];
    if (!prev || Math.hypot(pt.x - prev.x, pt.z - prev.z) > eps) {
      cleaned.push({ x: pt.x, z: pt.z });
    }
  }
  while (
    cleaned.length > 2 &&
    Math.hypot(cleaned[0].x - cleaned[cleaned.length - 1].x, cleaned[0].z - cleaned[cleaned.length - 1].z) <= eps
  ) {
    cleaned.pop();
  }
  return cleaned.length >= 3 ? cleaned : [];
}

export function normalizeAnalysisFloors(analysisFloors: AiFloorAnalysis['floors']): Array<{
  floor: AiFloorAnalysis['floors'][number];
  normalizedLevel: number;
}> {
  const sorted = [...analysisFloors].sort((a, b) => a.level - b.level);
  const minLevel = sorted[0]?.level ?? 0;
  return sorted.map((floor, idx) => ({
    floor,
    // Keep sequential 0-based levels so a single "Ground Floor" labeled level:1 normalizes to level:0
    normalizedLevel: sorted.length === 1 ? 0 : Math.max(0, floor.level - minLevel === idx ? idx : floor.level - minLevel),
  }));
}

/**
 * Converts validated AI floor-plan analysis JSON into a canonical multi-floor
 * architectural model with 0-based floor normalization, deduplicated room names,
 * atomic T-junction-split walls, structured unplaced opening warnings,
 * aligned staircases, corner columns, and relationship-first auto-furnishing.
 */
export function convertAiAnalysisToBuilding(
  analysis: AiFloorAnalysis,
  existingId?: string,
): CanonicalBuilding {
  const defaultFloorHeight = 3.1;
  const defaultSlab = 0.2;
  const unplacedOpenings: UnplacedOpeningWarning[] = [];
  const normalizedFloors = normalizeAnalysisFloors(analysis.floors);

  const floors: Floor[] = normalizedFloors.map(({ floor: af, normalizedLevel }, idx) => {
    const floorId = `floor-${normalizedLevel}`;
    const preparedNames = deduplicateRoomNames(
      af.rooms.map((r) => {
        const safeType = r.type === 'other' && r.source === 'unknown' ? 'unclassified' : r.type;
        const safeName =
          safeType === 'unclassified' || !r.name.trim()
            ? 'Unclassified Room'
            : r.name.trim();
        return { raw: r, safeType, name: safeName };
      }),
    );

    const roomAliasMap = new Map<string, string[]>(); // original lower name -> list of roomIds
    const rooms: Room[] = preparedNames.map(({ raw: r, safeType, name: dedupName, originalName }, rIdx) => {
      const sanitizedAiBoundary =
        Array.isArray(r.boundary) && r.boundary.length >= 3 ? sanitizeRoomBoundary(r.boundary) : [];
      const boundary =
        sanitizedAiBoundary.length >= 3
          ? sanitizedAiBoundary
          : [
              { x: r.x, z: r.z },
              { x: r.x + r.width, z: r.z },
              { x: r.x + r.width, z: r.z + r.depth },
              { x: r.x, z: r.z + r.depth },
            ];
      const bMinX = Math.min(...boundary.map((p) => p.x));
      const bMaxX = Math.max(...boundary.map((p) => p.x));
      const bMinZ = Math.min(...boundary.map((p) => p.z));
      const bMaxZ = Math.max(...boundary.map((p) => p.z));
      const roomId = `${floorId}-room-${rIdx}`;
      const origKey = originalName.toLowerCase();
      const existingAliases = roomAliasMap.get(origKey) ?? [];
      existingAliases.push(roomId);
      roomAliasMap.set(origKey, existingAliases);
      if (dedupName.toLowerCase() !== origKey) {
        roomAliasMap.set(dedupName.toLowerCase(), [roomId]);
      }

      return {
        id: roomId,
        name: dedupName,
        type: safeType,
        floorId,
        boundary,
        area: Number(computePolygonArea(boundary).toFixed(2)),
        dimensions: {
          width: Number((bMaxX - bMinX).toFixed(2)),
          depth: Number((bMaxZ - bMinZ).toFixed(2)),
        },
        dimensionsEstimated: r.dimensionsEstimated ?? true,
        height: defaultFloorHeight,
        connectedRooms: [],
        wallIds: [],
        openingIds: [],
        floorMaterialId: pickFloorMaterial(safeType),
        wallMaterialId: 'mat-paint-ivory-int',
        confidence: r.confidence,
        source: safeType === 'unclassified' ? 'unknown' : r.source,
        notes: r.notes,
      };
    });

    // Split collinear room edges at T-junctions so zero duplicate walls ever block doors
    const { walls, wallMeta } = buildAtomicWallsFromRooms(rooms, floorId, defaultFloorHeight);
    const wallLenById = new Map<string, number>(walls.map((w) => [w.id, wallLength(w)]));
    const openings: Opening[] = [];
    let openIdx = 0;

    // Place EVERY AI-detected opening on the best matching wall segment
    for (const aiOp of af.openings) {
      const targetName = aiOp.roomName.trim().toLowerCase();
      const connectName = aiOp.connectsToRoom?.trim().toLowerCase();
      const isWindow = aiOp.type === 'window' || aiOp.type === 'vent';
      const isEntranceHint =
        !isWindow &&
        Boolean(
          aiOp.isEntrance ||
            aiOp.type === 'gate' ||
            /\b(main|entry|entrance|front door|front|foyer)\b/i.test(aiOp.label ?? ''),
        );
      const isInternalTarget = Boolean(
        connectName && connectName !== 'exterior' && connectName !== 'outside' && connectName !== 'unknown',
      );
      const targetRoomIds = new Set(roomAliasMap.get(targetName) ?? []);
      const connectRoomIds = isInternalTarget ? new Set(roomAliasMap.get(connectName!) ?? []) : new Set<string>();

      // Rank candidate walls for this opening (alias-aware so duplicate names like "Bathroom" still resolve by side)
      const scored = walls
        .map((w) => {
          const meta = wallMeta.get(w.id);
          if (!meta) return null;
          const adj = meta.adjacentRooms;
          const matchesRoom = adj.find(
            (a) => targetRoomIds.has(a.roomId) || a.roomName.toLowerCase() === targetName,
          );
          const matchesOther = isInternalTarget
            ? adj.find((a) => connectRoomIds.has(a.roomId) || a.roomName.toLowerCase() === connectName)
            : undefined;
          if (!matchesRoom && !matchesOther) return null;

          const len = wallLenById.get(w.id) ?? wallLength(w);
          let score = 0;
          if (matchesRoom && matchesOther) score += 130;
          else if (matchesRoom) score += 45;
          else if (matchesOther) score += 30;

          if (matchesRoom?.side === aiOp.side) score += 35;
          else if (matchesRoom && aiOp.side) score -= 18;
          // For ambiguous duplicate room names, prefer wall matching the requested compass side
          if (!matchesRoom && matchesOther && aiOp.side) {
            const opp: Record<CompassSide, CompassSide> = {
              north: 'south',
              south: 'north',
              east: 'west',
              west: 'east',
            };
            if (matchesOther.side === opp[aiOp.side]) score += 20;
          }
          if (isEntranceHint && w.isExternal) score += 45;
          if (connectName === 'exterior' && w.isExternal) score += 35;
          if (isWindow && w.isExternal) score += 40;
          if (isInternalTarget && !w.isExternal) score += 35;
          // Strongly prefer shared internal walls between 2 rooms for internal doors (even if connectsToRoom is omitted)
          if (!isWindow && !isEntranceHint && connectName !== 'exterior') {
            if (!w.isExternal) score += 28;
            if (adj.length >= 2) score += 20;
          }
          // Prefer walls wide enough for the opening
          if (len >= aiOp.width + 0.25) score += 20;
          else if (len >= 0.85) score += 5;
          else score -= 40;
          // Slight tie-breaker toward walls with fewer existing openings
          score -= w.openingIds.length * 4;
          return { wall: w, adj, len, score };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .sort((a, b) => b.score - a.score);

      const minWidth = aiOp.type === 'vent' ? 0.45 : isWindow ? 0.6 : 0.72;
      let placed = false;

      for (const cand of scored) {
        if (cand.len < minWidth + 0.16) continue;
        const fitWidth = Math.min(aiOp.width, Math.max(minWidth, cand.len - 0.18));
        const existingOnWall = openings.filter((o) => o.wallId === cand.wall.id);
        const offset = chooseSafeOffsetAlongWall(cand.len, fitWidth, aiOp.offsetRatio, existingOnWall);
        if (offset === null) continue;

        const opId = `${floorId}-op-${openIdx++}`;
        const connectsRooms = cand.wall.isExternal
          ? [...cand.adj.map((a) => a.roomId), 'exterior']
          : cand.adj.map((a) => a.roomId);
        const uncertain = aiOp.source === 'unknown' || aiOp.confidence < 0.6 || Boolean(aiOp.reviewRequired);
        const shrunkNote =
          fitWidth < aiOp.width - 0.15
            ? `Clamped width from ${aiOp.width.toFixed(2)}m to ${fitWidth.toFixed(2)}m to fit host wall.`
            : undefined;

        const op: Opening = {
          id: opId,
          floorId,
          wallId: cand.wall.id,
          type: aiOp.type,
          offsetAlongWall: offset,
          width: Number(fitWidth.toFixed(2)),
          height: isWindow ? (aiOp.type === 'vent' ? 0.6 : 1.35) : 2.15,
          sillHeight: aiOp.type === 'window' ? 0.9 : aiOp.type === 'vent' ? 1.9 : 0,
          direction:
            aiOp.swingDirection ??
            (isWindow
              ? 'fixed'
              : aiOp.type === 'sliding_door'
                ? 'sliding'
                : aiOp.type === 'archway'
                  ? 'none'
                  : 'inward_right'),
          frameMaterialId: 'mat-metal-bronze',
          isEntrance: isEntranceHint && cand.wall.isExternal,
          connectsRooms,
          reviewRequired: uncertain || Boolean(shrunkNote),
          reviewReason:
            aiOp.reviewReason ??
            shrunkNote ??
            (uncertain ? 'Low detection confidence — confirm door position and swing in AI Architect.' : undefined),
          confidence: aiOp.confidence,
          source: aiOp.source,
          label: aiOp.label ?? (isEntranceHint && cand.wall.isExternal ? 'Main Entrance' : undefined),
        };
        openings.push(op);
        cand.wall.openingIds.push(opId);
        placed = true;
        break;
      }

      // Never silently drop an unplaceable opening — emit a structured warning on CanonicalBuilding
      if (!placed) {
        const reason =
          scored.length === 0
            ? `No matching ${aiOp.side} wall found for "${aiOp.roomName}"${aiOp.connectsToRoom ? ` → "${aiOp.connectsToRoom}"` : ''}.`
            : `No candidate wall had sufficient space for ${aiOp.width.toFixed(2)}m ${aiOp.type}.`;
        unplacedOpenings.push({
          floorId,
          roomName: aiOp.roomName,
          connectsToRoom: aiOp.connectsToRoom,
          type: aiOp.type,
          side: aiOp.side,
          width: aiOp.width,
          reason,
          source: aiOp.source,
          confidence: aiOp.confidence,
        });
      }
    }

    // If the ground floor has exterior doors/gates but none were explicitly marked isEntrance,
    // promote the highest-confidence exterior door (preferring living/foyer/verandah) without inventing doors.
    if (normalizedLevel === 0 && !openings.some((o) => o.isEntrance)) {
      const extDoors = openings
        .filter((o) => (o.type === 'door' || o.type === 'gate') && walls.find((w) => w.id === o.wallId)?.isExternal)
        .sort((a, b) => {
          const aScore =
            (a.connectsRooms?.includes('exterior') ? 2 : 0) +
            (a.type === 'gate' ? 1 : 0) +
            (/\b(living|foyer|hall|entry|verandah|porch)\b/i.test(
              a.connectsRooms?.map((id) => rooms.find((r) => r.id === id)?.type ?? '').join(' ') ?? '',
            )
              ? 3
              : 0);
          const bScore =
            (b.connectsRooms?.includes('exterior') ? 2 : 0) +
            (b.type === 'gate' ? 1 : 0) +
            (/\b(living|foyer|hall|entry|verandah|porch)\b/i.test(
              b.connectsRooms?.map((id) => rooms.find((r) => r.id === id)?.type ?? '').join(' ') ?? '',
            )
              ? 3
              : 0);
          return bScore - aScore || b.confidence - a.confidence;
        });
      if (extDoors.length > 0) {
        extDoors[0].isEntrance = true;
        extDoors[0].reviewRequired = true;
        extDoors[0].reviewReason =
          extDoors[0].reviewReason ?? 'Promoted as ground-floor main entrance from exterior door — confirm on drawing.';
      }
    }

    const staircases: Staircase[] = [];
    if (af.hasStaircase && af.staircasePosition) {
      const nextFloorLevel = idx < normalizedFloors.length - 1 ? normalizedFloors[idx + 1].normalizedLevel : undefined;
      const rotRad = Number((((af.staircasePosition.rotationDeg ?? 0) * Math.PI) / 180).toFixed(4));
      staircases.push({
        id: `${floorId}-stair-0`,
        floorId,
        targetFloorId: nextFloorLevel !== undefined ? `floor-${nextFloorLevel}` : undefined,
        position: { x: af.staircasePosition.x, z: af.staircasePosition.z },
        width: af.staircasePosition.width,
        length: af.staircasePosition.length,
        rotation: rotRad,
        riserHeight: Number(((defaultFloorHeight + defaultSlab) / 18).toFixed(3)),
        treadDepth: 0.26,
        stepsCount: 18,
        style: af.staircasePosition.style ?? 'dog_leg',
        materialId: 'mat-granite-charcoal',
        railingMaterialId: 'mat-metal-bronze',
        confidence: af.staircasePosition.style ? 0.8 : 0.72,
        source: af.staircasePosition.style ? 'detected' : 'inferred',
      });
    }

    // Derive inferred structural columns only at true exterior corners or >=3-room junctions,
    // sized flush within adjacent walls so they do not protrude beyond thin interior partitions.
    const cornerMeta = new Map<string, { p: { x: number; z: number }; roomCount: number; onExternal: boolean; maxWallT: number }>();
    const snapKey = (p: { x: number; z: number }) => `${Math.round(p.x * 10) / 10},${Math.round(p.z * 10) / 10}`;
    rooms.forEach((r) => {
      const seenInRoom = new Set<string>();
      r.boundary.forEach((p) => {
        const key = snapKey(p);
        if (seenInRoom.has(key)) return;
        seenInRoom.add(key);
        const existing = cornerMeta.get(key);
        if (existing) {
          existing.roomCount += 1;
        } else {
          cornerMeta.set(key, { p, roomCount: 1, onExternal: false, maxWallT: 0 });
        }
      });
    });
    walls.forEach((w) => {
      for (const endPt of [w.start, w.end]) {
        const key = snapKey(endPt);
        const meta = cornerMeta.get(key);
        if (!meta) continue;
        if (w.isExternal) meta.onExternal = true;
        meta.maxWallT = Math.max(meta.maxWallT, w.thickness);
      }
    });
    const columns: Column[] = Array.from(cornerMeta.values())
      .filter((m) => m.onExternal || m.roomCount >= 3)
      .slice(0, 16)
      .map((m, cIdx) => {
        const size = Math.max(0.12, Math.min(0.22, m.maxWallT || (m.onExternal ? 0.2 : 0.14)));
        return {
          id: `${floorId}-col-${cIdx}`,
          floorId,
          position: m.p,
          width: Number(size.toFixed(2)),
          depth: Number(size.toFixed(2)),
          height: defaultFloorHeight,
          materialId: m.onExternal ? 'mat-paint-warm-white' : 'mat-concrete-arch',
          confidence: 0.68,
          source: 'inferred',
        };
      });

    const floor: Floor = {
      id: floorId,
      name: af.name,
      level: normalizedLevel,
      elevation: 0,
      height: defaultFloorHeight,
      slabThickness: defaultSlab,
      rooms,
      walls,
      openings,
      staircases,
      columns,
      furniture: [],
      source: 'inferred',
    };

    return floor;
  });

  const stackedFloors = recalculateFloorElevations(floors);
  const extPreset = EXTERIOR_STYLE_PRESETS.contemporary_indian;

  const building: CanonicalBuilding = {
    id: existingId ?? `bldg-${crypto.randomUUID().slice(0, 8)}`,
    buildingType: analysis.buildingType,
    architecturalStyle: analysis.architecturalStyle,
    units: 'metric',
    footprint: { width: 10, depth: 10 },
    plotDimensions: { width: 17, depth: 19 },
    floors: stackedFloors,
    exterior: {
      style: 'contemporary_indian',
      facadeMaterialId: extPreset.facadeMaterialId,
      accentCladdingMaterialId: extPreset.accentCladdingMaterialId,
      plinthMaterialId: extPreset.plinthMaterialId,
      roofStyle: extPreset.roofStyle,
      windowStyle: extPreset.windowStyle,
      railingStyle: extPreset.railingStyle,
      showLandscaping: true,
      treeDensity: 'moderate',
      showBoundaryWall: true,
      showDriveway: true,
      showOutdoorLighting: true,
      showLouvers: extPreset.showLouvers,
    },
    lighting: {
      mood: 'golden_hour',
      sunAzimuth: 138,
      sunElevation: 34,
      sunIntensity: 2.6,
      ambientIntensity: 0.65,
      exposure: 1.08,
      interiorWarmth: 0.85,
      enableShadows: true,
    },
    calibration: {
      isCalibrated: false,
      warningMessage: analysis.scaleWarning,
    },
    renderQuality: 'high',
  };

  // Run enrichBuildingRelationships BEFORE autoFurnishFloor so wallIds/openingIds/connectedRooms are normalized
  const preEnriched = enrichBuildingRelationships({
    ...building,
    unplacedOpenings: unplacedOpenings.length > 0 ? unplacedOpenings : undefined,
  });
  preEnriched.floors = preEnriched.floors.map((floor) => ({
    ...floor,
    furniture: autoFurnishFloor(floor),
  }));
  const enriched = enrichBuildingRelationships(preEnriched);
  enriched.footprint = recalculateBuildingFootprint(enriched);
  enriched.plotDimensions = {
    width: Number((enriched.footprint.width + 6.5).toFixed(2)),
    depth: Number((enriched.footprint.depth + 8.5).toFixed(2)),
  };

  // Flag elongated/stretched extracted footprints honestly in calibration warning without mutating geometry
  const minSpan = Math.min(enriched.footprint.width, enriched.footprint.depth);
  const maxSpan = Math.max(enriched.footprint.width, enriched.footprint.depth);
  if (minSpan > 0.5 && maxSpan / minSpan > 2.6) {
    const ratio = (maxSpan / minSpan).toFixed(2);
    const ratioNote = ` Note: extracted footprint ratio (${enriched.footprint.width.toFixed(1)}×${enriched.footprint.depth.toFixed(1)} m, ${ratio}:1) appears elongated — verify proportions against source drawing before calibrating.`;
    if (!enriched.calibration.warningMessage.includes('elongated')) {
      enriched.calibration.warningMessage = `${enriched.calibration.warningMessage.trim()}${ratioNote}`;
    }
  }

  return enriched;
}

/**
 * Rebuilds atomic T-junction-split walls and re-projects existing openings from a legacy
 * CanonicalBuilding's current rooms without calling Gemini. Preserves room geometry,
 * calibration, staircases, exterior settings, lighting, and custom materials while repairing
 * duplicate collinear wall overlaps and stale relational links.
 */
/**
 * Groups existing legacy walls into collinear line families, splits them at wall endpoints and
 * room polygon corners, drops duplicate overlapping wall segments, and preserves open-plan edges
 * (such as staircase entries, verandahs, balconies, and parking porticos) plus original
 * exterior/material metadata.
 */
const isSemiOpenSpace = (room: Room): boolean =>
  room.type === 'balcony' || room.type === 'verandah' || room.type === 'parking';

/**
 * Classifies a wall segment as exterior vs. interior from actual room-side polygon occupancy.
 * - Both sides inside enclosed rooms  => provably interior (false), overriding stale legacy flags.
 * - Exactly one side enclosed         => provably exterior (true), including walls facing balconies/verandahs/parking.
 * - Neither side inside enclosed room => ambiguous; preserves legacy fallbackIsExternal.
 */
function classifyLegacyWallIsExternal(
  segStart: { x: number; z: number },
  segEnd: { x: number; z: number },
  rooms: Room[],
  fallbackIsExternal: boolean,
): boolean {
  const dx = segEnd.x - segStart.x;
  const dz = segEnd.z - segStart.z;
  const len = Math.hypot(dx, dz);
  if (len < 0.05) return fallbackIsExternal;
  const nx = -dz / len;
  const nz = dx / len;
  const midPt = { x: (segStart.x + segEnd.x) * 0.5, z: (segStart.z + segEnd.z) * 0.5 };
  const inPlusEnclosed = rooms.some(
    (r) => !isSemiOpenSpace(r) && isPointInPolygon({ x: midPt.x + nx * 0.25, z: midPt.z + nz * 0.25 }, r.boundary),
  );
  const inMinusEnclosed = rooms.some(
    (r) => !isSemiOpenSpace(r) && isPointInPolygon({ x: midPt.x - nx * 0.25, z: midPt.z - nz * 0.25 }, r.boundary),
  );
  if (inPlusEnclosed && inMinusEnclosed) return false;
  if (inPlusEnclosed !== inMinusEnclosed) return true;
  return fallbackIsExternal;
}

function splitAndDedupeLegacyWalls(floor: Floor): Wall[] {
  interface LegacyEdge {
    wall: Wall;
    a: { x: number; z: number };
    b: { x: number; z: number };
  }
  interface LegacyLineFamily {
    ox: number;
    oz: number;
    ux: number;
    uz: number;
    edges: Array<{ wall: Wall; t0: number; t1: number }>;
  }

  const families: LegacyLineFamily[] = [];
  const rawEdges: LegacyEdge[] = floor.walls
    .filter((w) => wallLength(w) >= 0.08)
    .map((w) => ({ wall: w, a: w.start, b: w.end }));

  const findOrCreateFamily = (a: { x: number; z: number }, b: { x: number; z: number }): LegacyLineFamily | null => {
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.08) return null;
    let ux = dx / len;
    let uz = dz / len;
    if (ux < -1e-4 || (Math.abs(ux) <= 1e-4 && uz < 0)) {
      ux = -ux;
      uz = -uz;
    }
    for (const fam of families) {
      const dot = Math.abs(fam.ux * ux + fam.uz * uz);
      if (dot < 0.992) continue;
      const perp = Math.abs((a.x - fam.ox) * -fam.uz + (a.z - fam.oz) * fam.ux);
      if (perp <= 0.08) return fam;
    }
    const fam: LegacyLineFamily = { ox: a.x, oz: a.z, ux, uz, edges: [] };
    families.push(fam);
    return fam;
  };

  for (const edge of rawEdges) {
    const fam = findOrCreateFamily(edge.a, edge.b);
    if (!fam) continue;
    const ta = (edge.a.x - fam.ox) * fam.ux + (edge.a.z - fam.oz) * fam.uz;
    const tb = (edge.b.x - fam.ox) * fam.ux + (edge.b.z - fam.oz) * fam.uz;
    fam.edges.push({ wall: edge.wall, t0: Math.min(ta, tb), t1: Math.max(ta, tb) });
  }

  // Collect room corners so long legacy walls split cleanly at room T-junctions
  const roomVertices = floor.rooms.flatMap((r) => r.boundary);
  const allLegacyEndpoints = floor.walls.flatMap((w) => [w.start, w.end]);
  const snapPoints = [...roomVertices, ...allLegacyEndpoints];

  const atomicWalls: Wall[] = [];
  const usedWallIds = new Set<string>();
  let wallIdx = 0;

  // First pass: preserve all non-overlapping wall families verbatim and record their IDs
  // so newly split segments never collide with preserved wall IDs.
  const overlappingFamilies: LegacyLineFamily[] = [];
  for (const fam of families) {
    let hasOverlap = false;
    for (let i = 0; i < fam.edges.length && !hasOverlap; i++) {
      for (let j = i + 1; j < fam.edges.length; j++) {
        const ov = Math.min(fam.edges[i].t1, fam.edges[j].t1) - Math.max(fam.edges[i].t0, fam.edges[j].t0);
        if (ov > 0.05) {
          hasOverlap = true;
          break;
        }
      }
    }
    if (!hasOverlap) {
      for (const edge of fam.edges) {
        let id = edge.wall.id;
        while (usedWallIds.has(id)) {
          id = `${floor.id}-wall-${wallIdx++}`;
        }
        usedWallIds.add(id);
        atomicWalls.push({
          ...edge.wall,
          id,
          openingIds: [],
        });
      }
    } else {
      overlappingFamilies.push(fam);
    }
  }

  const nextUniqueWallId = (): string => {
    let candidate = `${floor.id}-wall-${wallIdx++}`;
    while (usedWallIds.has(candidate)) {
      candidate = `${floor.id}-wall-${wallIdx++}`;
    }
    usedWallIds.add(candidate);
    return candidate;
  };

  // Second pass: split and deduplicate only families containing collinear overlaps.
  for (const fam of overlappingFamilies) {
    const rawBreaks = fam.edges.flatMap((e) => [e.t0, e.t1]);
    const minT = Math.min(...rawBreaks);
    const maxT = Math.max(...rawBreaks);
    for (const pt of snapPoints) {
      const perp = Math.abs((pt.x - fam.ox) * -fam.uz + (pt.z - fam.oz) * fam.ux);
      if (perp <= 0.14) {
        const t = (pt.x - fam.ox) * fam.ux + (pt.z - fam.oz) * fam.uz;
        if (t >= minT - 0.02 && t <= maxT + 0.02) {
          rawBreaks.push(t);
        }
      }
    }
    rawBreaks.sort((p, q) => p - q);
    const breaks: number[] = [];
    for (const bp of rawBreaks) {
      if (breaks.length === 0 || bp - breaks[breaks.length - 1] > 0.06) {
        breaks.push(bp);
      }
    }

    for (let k = 0; k < breaks.length - 1; k++) {
      const s = breaks[k];
      const e = breaks[k + 1];
      if (e - s < 0.08) continue;
      const mid = (s + e) * 0.5;
      const covering = fam.edges.filter((ed) => ed.t0 <= mid + 0.02 && ed.t1 >= mid - 0.02);
      if (covering.length === 0) continue;

      // Prefer an external wall or one carrying more openings/confidence when merging duplicates
      const best = [...covering].sort(
        (a, b) =>
          Number(b.wall.isExternal) - Number(a.wall.isExternal) ||
          (b.wall.openingIds?.length ?? 0) - (a.wall.openingIds?.length ?? 0) ||
          (b.wall.thickness ?? 0) - (a.wall.thickness ?? 0) ||
          (b.wall.confidence ?? 0) - (a.wall.confidence ?? 0),
      )[0].wall;

      const segStart = {
        x: Number((fam.ox + fam.ux * s).toFixed(3)),
        z: Number((fam.oz + fam.uz * s).toFixed(3)),
      };
      const segEnd = {
        x: Number((fam.ox + fam.ux * e).toFixed(3)),
        z: Number((fam.oz + fam.uz * e).toFixed(3)),
      };

      const isExternal = classifyLegacyWallIsExternal(segStart, segEnd, floor.rooms, best.isExternal);

      atomicWalls.push({
        id: nextUniqueWallId(),
        floorId: floor.id,
        start: segStart,
        end: segEnd,
        thickness: isExternal ? Math.max(best.thickness ?? 0.23, 0.23) : best.isExternal ? 0.14 : (best.thickness ?? 0.14),
        height: best.height ?? floor.height,
        isExternal,
        materialId: isExternal ? (best.materialId ?? 'mat-paint-warm-white') : (best.isExternal ? (best.interiorMaterialId ?? 'mat-paint-ivory-int') : (best.materialId ?? 'mat-paint-ivory-int')),
        interiorMaterialId: best.interiorMaterialId ?? 'mat-paint-ivory-int',
        openingIds: [],
        confidence: best.confidence ?? (isExternal ? 0.88 : 0.82),
        source: best.source ?? 'inferred',
      });
    }
  }

  return atomicWalls;
}

export function rebuildLegacyBuildingGeometry(
  source: CanonicalBuilding,
  options?: { repairFurniture?: boolean },
): { building: CanonicalBuilding; movedFurnitureCount: number; reattachedOpenings: number; unplacedOpenings: UnplacedOpeningWarning[] } {
  const cloned: CanonicalBuilding = JSON.parse(JSON.stringify(source));
  const unplacedOpenings: UnplacedOpeningWarning[] = [];
  let movedFurnitureCount = 0;
  let reattachedOpenings = 0;

  const sortedFloors = [...cloned.floors].sort((a, b) => a.level - b.level);
  const minLevel = sortedFloors[0]?.level ?? 0;

  const rebuiltFloors: Floor[] = sortedFloors.map((floor, fIdx) => {
    const targetLevel = sortedFloors.length === 1 ? 0 : Math.max(0, floor.level - minLevel === fIdx ? fIdx : floor.level - minLevel);
    const atomicWalls = floor.walls.length > 0
      ? splitAndDedupeLegacyWalls(floor)
      : buildAtomicWallsFromRooms(floor.rooms, floor.id, floor.height).walls;

    // Build lookup of old walls so existing openings can be re-projected accurately to world coordinates
    const oldWallById = new Map(floor.walls.map((w) => [w.id, w]));
    const newOpenings: Opening[] = [];

    for (const oldOp of floor.openings) {
      const oldWall = oldWallById.get(oldOp.wallId);
      if (!oldWall) {
        unplacedOpenings.push({
          floorId: floor.id,
          roomName: oldOp.label ?? oldOp.type,
          type: oldOp.type,
          side: 'north',
          width: oldOp.width,
          reason: `Legacy wall "${oldOp.wallId}" was missing during geometry rebuild.`,
          source: oldOp.source,
          confidence: oldOp.confidence,
        });
        continue;
      }
      const oldAng = wallAngle(oldWall);
      const midPt = {
        x: oldWall.start.x + Math.cos(oldAng) * oldOp.offsetAlongWall,
        z: oldWall.start.z + Math.sin(oldAng) * oldOp.offsetAlongWall,
      };
      const oldDirX = Math.cos(oldAng);
      const oldDirZ = Math.sin(oldAng);

      // Pass 1: exact/near match to the opening's world center
      const rankedAll = atomicWalls
        .map((w) => {
          const wAng = wallAngle(w);
          const wx = Math.cos(wAng);
          const wz = Math.sin(wAng);
          const parallel = Math.abs(wx * oldDirX + wz * oldDirZ);
          const dist = pointToSegmentDistance(midPt, w.start, w.end);
          const len = wallLength(w);
          return { wall: w, len, dist, parallel, wAng };
        })
        .filter((c) => c.parallel > 0.85 && c.len >= Math.min(0.6, oldOp.width) + 0.1);

      const strictCandidates = rankedAll
        .filter((c) => c.dist <= 0.35)
        .sort((a, b) => a.dist - b.dist || b.len - a.len);

      // Pass 2: fallback to sibling collinear atomic segments covered by oldWall's original span
      // (prevents dropping doors when overlapping legacy walls split and share a single segment).
      const oldLen = wallLength(oldWall);
      const hostSpanCandidates = rankedAll
        .filter((c) => {
          if (c.dist <= 0.35) return false;
          const perpS = Math.abs((c.wall.start.x - oldWall.start.x) * -oldDirZ + (c.wall.start.z - oldWall.start.z) * oldDirX);
          const perpE = Math.abs((c.wall.end.x - oldWall.start.x) * -oldDirZ + (c.wall.end.z - oldWall.start.z) * oldDirX);
          if (perpS > 0.25 || perpE > 0.25) return false;
          const ts = (c.wall.start.x - oldWall.start.x) * oldDirX + (c.wall.start.z - oldWall.start.z) * oldDirZ;
          const te = (c.wall.end.x - oldWall.start.x) * oldDirX + (c.wall.end.z - oldWall.start.z) * oldDirZ;
          const ov = Math.min(oldLen, Math.max(ts, te)) - Math.max(0, Math.min(ts, te));
          return ov >= 0.55;
        })
        .sort((a, b) => a.dist - b.dist || b.len - a.len);

      const ranked = [...strictCandidates, ...hostSpanCandidates];

      // Try preserving exact original opening width first (matching the 0.05m jamb margin
      // used by clampOpeningOffset/computeWallSegments) before falling back to shrinking.
      const LEGACY_JAMB_MARGIN = 0.05;
      const attempts = [
        ...ranked.map((cand) => ({ cand, fitWidth: oldOp.width })),
        ...ranked.map((cand) => ({
          cand,
          fitWidth: Math.min(oldOp.width, Math.max(0.45, cand.len - LEGACY_JAMB_MARGIN * 2)),
        })),
      ];

      let placed = false;
      for (const { cand, fitWidth } of attempts) {
        if (cand.len + 1e-6 < fitWidth + LEGACY_JAMB_MARGIN * 2) continue;
        const proj =
          (midPt.x - cand.wall.start.x) * Math.cos(cand.wAng) +
          (midPt.z - cand.wall.start.z) * Math.sin(cand.wAng);
        const ratio = Math.max(0, Math.min(1, proj / Math.max(0.01, cand.len)));
        const existingOnWall = newOpenings.filter((o) => o.wallId === cand.wall.id);
        const offset = chooseSafeOffsetAlongWall(cand.len, fitWidth, ratio, existingOnWall, LEGACY_JAMB_MARGIN);
        if (offset === null) continue;

        const isExplicitLegacyEntrance =
          oldOp.isEntrance === true ||
          (oldOp.isEntrance === undefined &&
            floor.level === minLevel &&
            oldWall.isExternal &&
            (oldOp.type === 'door' || oldOp.type === 'gate') &&
            /\b(main|front|entry|entrance)\b/i.test(oldOp.label ?? ''));

        // Do not overwrite a provably interior shared wall back to external from a stale legacy flag
        if (oldWall.isExternal && !cand.wall.isExternal) {
          const verifiedExt = classifyLegacyWallIsExternal(cand.wall.start, cand.wall.end, floor.rooms, true);
          if (verifiedExt) {
            cand.wall.isExternal = true;
            cand.wall.thickness = Math.max(cand.wall.thickness, oldWall.thickness);
            cand.wall.materialId = oldWall.materialId;
          }
        }

        const nextOp: Opening = {
          ...oldOp,
          wallId: cand.wall.id,
          offsetAlongWall: offset,
          width: Number(fitWidth.toFixed(2)),
          ...(isExplicitLegacyEntrance ? { isEntrance: true } : {}),
        };
        newOpenings.push(nextOp);
        cand.wall.openingIds.push(nextOp.id);
        reattachedOpenings++;
        placed = true;
        break;
      }

      if (!placed) {
        unplacedOpenings.push({
          floorId: floor.id,
          roomName: oldOp.label ?? oldOp.type,
          type: oldOp.type,
          side: Math.abs(oldDirX) >= Math.abs(oldDirZ) ? 'north' : 'west',
          width: oldOp.width,
          reason: `Could not re-attach opening "${oldOp.id}" (${oldOp.width.toFixed(2)}m) to an atomic wall segment.`,
          source: oldOp.source,
          confidence: oldOp.confidence,
        });
      }
    }

    return {
      ...floor,
      level: targetLevel,
      walls: atomicWalls,
      openings: newOpenings,
    };
  });

  const stacked = recalculateFloorElevations(rebuiltFloors);
  const enriched = enrichBuildingRelationships({
    ...cloned,
    floors: stacked,
    unplacedOpenings: unplacedOpenings.length > 0 ? unplacedOpenings : undefined,
    validationConfirmedAt: undefined,
  });

  if (options?.repairFurniture !== false) {
    enriched.floors = enriched.floors.map((floor) => {
      const rep = repairFloorFurniture(floor);
      movedFurnitureCount += rep.movedIds.length;
      return rep.floor;
    });
  }

  enriched.footprint = recalculateBuildingFootprint(enriched);
  return {
    building: enriched,
    movedFurnitureCount,
    reattachedOpenings,
    unplacedOpenings,
  };
}
