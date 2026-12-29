import { EXTERIOR_STYLE_PRESETS } from '../data/materials';
import {
  CanonicalBuilding,
  Column,
  Floor,
  Opening,
  Room,
  Staircase,
  Wall,
} from '../types/architecture';
import { enrichBuildingRelationships } from './architecturalValidator';
import { autoFurnishFloor } from './autoFurnish';
import {
  computePolygonArea,
  recalculateBuildingFootprint,
  recalculateFloorElevations,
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

function edgeKey(ax: number, az: number, bx: number, bz: number): string {
  const rx = (v: number) => Math.round(v * 20) / 20;
  const p1 = `${rx(ax)},${rx(az)}`;
  const p2 = `${rx(bx)},${rx(bz)}`;
  return p1 < p2 ? `${p1}|${p2}` : `${p2}|${p1}`;
}

/**
 * Converts validated AI floor-plan analysis JSON into a canonical multi-floor
 * architectural model with deduplicated walls, clamped openings, aligned
 * staircases, corner columns, and collision-aware interior furnishing.
 */
export function convertAiAnalysisToBuilding(
  analysis: AiFloorAnalysis,
  existingId?: string,
): CanonicalBuilding {
  const defaultFloorHeight = 3.1;
  const defaultSlab = 0.2;

  const floors: Floor[] = analysis.floors.map((af, idx) => {
    const floorId = `floor-${af.level}`;
    const rooms: Room[] = af.rooms.map((r, rIdx) => {
      const boundary = r.boundary?.length && r.boundary.length >= 3
        ? r.boundary
        : [
            { x: r.x, z: r.z },
            { x: r.x + r.width, z: r.z },
            { x: r.x + r.width, z: r.z + r.depth },
            { x: r.x, z: r.z + r.depth },
          ];
      const minX = Math.min(...boundary.map((p) => p.x));
      const maxX = Math.max(...boundary.map((p) => p.x));
      const minZ = Math.min(...boundary.map((p) => p.z));
      const maxZ = Math.max(...boundary.map((p) => p.z));
      const safeType = r.type === 'other' && r.source === 'unknown' ? 'unclassified' : r.type;
      const safeName =
        safeType === 'unclassified' || !r.name.trim()
          ? 'Unclassified Room'
          : r.name.trim();
      return {
        id: `${floorId}-room-${rIdx}`,
        name: safeName,
        type: safeType,
        floorId,
        boundary,
        area: Number(computePolygonArea(boundary).toFixed(2)),
        dimensions: {
          width: Number((maxX - minX).toFixed(2)),
          depth: Number((maxZ - minZ).toFixed(2)),
        },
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

    // Deduplicate wall segments along room edges and classify external vs internal
    const edgeCounts = new Map<
      string,
      {
        start: { x: number; z: number };
        end: { x: number; z: number };
        count: number;
        sideHints: Array<{ roomName: string; side: 'north' | 'south' | 'east' | 'west' }>;
      }
    >();

    const sides: Array<'north' | 'south' | 'east' | 'west'> = ['north', 'east', 'south', 'west'];
    rooms.forEach((room) => {
      const n = room.boundary.length;
      for (let i = 0; i < n; i++) {
        const a = room.boundary[i];
        const b = room.boundary[(i + 1) % n];
        const key = edgeKey(a.x, a.z, b.x, b.z);
        // Classify only axis-aligned polygon edges. Irregular polygons may have
        // more than four edges, so edge index is not a reliable compass direction.
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const epsilon = 1e-4;
        const sideHint =
          Math.abs(dz) <= epsilon
            ? (dx > 0 ? 'north' : 'south')
            : Math.abs(dx) <= epsilon
              ? (dz > 0 ? 'east' : 'west')
              : undefined;
        const existing = edgeCounts.get(key);
        if (existing) {
          existing.count += 1;
          if (sideHint) existing.sideHints.push({ roomName: room.name, side: sideHint });
        } else {
          edgeCounts.set(key, {
            start: a,
            end: b,
            count: 1,
            sideHints: sideHint ? [{ roomName: room.name, side: sideHint }] : [],
          });
        }
      }
    });

    const walls: Wall[] = [];
    const openings: Opening[] = [];
    let wallIdx = 0;
    let openIdx = 0;

    edgeCounts.forEach((entry) => {
      const isExternal = entry.count === 1;
      const wallId = `${floorId}-wall-${wallIdx++}`;
      const wall: Wall = {
        id: wallId,
        floorId,
        start: entry.start,
        end: entry.end,
        thickness: isExternal ? 0.23 : 0.14,
        height: defaultFloorHeight,
        isExternal,
        materialId: isExternal ? 'mat-paint-warm-white' : 'mat-paint-ivory-int',
        interiorMaterialId: 'mat-paint-ivory-int',
        openingIds: [],
        confidence: isExternal ? 0.86 : 0.78,
        source: 'inferred',
      };
      walls.push(wall);

      const len = wallLength(wall);
      const matchedOpening = af.openings.find((op) =>
        entry.sideHints.some(
          (h) =>
            h.roomName.toLowerCase() === op.roomName.toLowerCase() && h.side === op.side,
        ),
      );
      if (matchedOpening && len >= matchedOpening.width + 0.35) {
        const opId = `${floorId}-op-${openIdx++}`;
        const isWin = matchedOpening.type === 'window' || matchedOpening.type === 'vent';
        const op: Opening = {
          id: opId,
          floorId,
          wallId,
          type: matchedOpening.type,
          offsetAlongWall: Number((len * (matchedOpening.offsetRatio ?? 0.5)).toFixed(3)),
          width: Number(Math.min(matchedOpening.width, len - 0.35).toFixed(2)),
          height: isWin ? 1.35 : matchedOpening.type === 'vent' ? 0.6 : 2.15,
          sillHeight: matchedOpening.type === 'window' ? 0.9 : matchedOpening.type === 'vent' ? 1.9 : 0,
          direction: isWin ? 'fixed' : matchedOpening.type === 'sliding_door' ? 'sliding' : 'inward_right',
          frameMaterialId: 'mat-metal-bronze',
          confidence: matchedOpening.confidence,
          source: matchedOpening.source,
          label: matchedOpening.label,
        };
        openings.push(op);
        wall.openingIds.push(opId);
      }
    });

    const staircases: Staircase[] = [];
    if (af.hasStaircase && af.staircasePosition) {
      staircases.push({
        id: `${floorId}-stair-0`,
        floorId,
        targetFloorId: idx < analysis.floors.length - 1 ? `floor-${analysis.floors[idx + 1].level}` : undefined,
        position: { x: af.staircasePosition.x, z: af.staircasePosition.z },
        width: af.staircasePosition.width,
        length: af.staircasePosition.length,
        rotation: 0,
        riserHeight: Number(((defaultFloorHeight + defaultSlab) / 18).toFixed(3)),
        treadDepth: 0.26,
        stepsCount: 18,
        style: 'dog_leg',
        materialId: 'mat-granite-charcoal',
        railingMaterialId: 'mat-metal-bronze',
        confidence: 0.72,
        source: 'inferred',
      });
    }

    // Derive corner RCC columns from room intersections
    const colMap = new Map<string, { x: number; z: number }>();
    rooms.forEach((r) => {
      r.boundary.forEach((p) => {
        const key = `${Math.round(p.x * 4) / 4},${Math.round(p.z * 4) / 4}`;
        if (!colMap.has(key)) colMap.set(key, p);
      });
    });
    const columns: Column[] = Array.from(colMap.values())
      .slice(0, 16)
      .map((p, cIdx) => ({
        id: `${floorId}-col-${cIdx}`,
        floorId,
        position: p,
        width: 0.26,
        depth: 0.26,
        height: defaultFloorHeight,
        materialId: 'mat-concrete-arch',
        confidence: 0.68,
        source: 'inferred',
      }));

    const floor: Floor = {
      id: floorId,
      name: af.name,
      level: af.level,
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

    floor.furniture = autoFurnishFloor(floor);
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

  const enriched = enrichBuildingRelationships(building);
  enriched.footprint = recalculateBuildingFootprint(enriched);
  enriched.plotDimensions = {
    width: Number((enriched.footprint.width + 6.5).toFixed(2)),
    depth: Number((enriched.footprint.depth + 8.5).toFixed(2)),
  };

  return enriched;
}
