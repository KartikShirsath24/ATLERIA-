import { DEFAULT_MATERIALS, EXTERIOR_STYLE_PRESETS } from './materials';
import {
  CanonicalBuilding,
  Column,
  Floor,
  Opening,
  Project,
  ProvenanceSource,
  Room,
  Wall,
} from '../types/architecture';
import { enrichBuildingRelationships } from '../utils/architecturalValidator';
import { autoFurnishFloor } from '../utils/autoFurnish';
import { computePolygonArea, recalculateBuildingFootprint, recalculateFloorElevations } from '../utils/geometryMath';

function makeRectRoom(
  id: string,
  floorId: string,
  name: string,
  type: Room['type'],
  x: number,
  z: number,
  w: number,
  d: number,
  floorMaterialId: string,
  wallMaterialId: string,
  confidence: number,
  source: ProvenanceSource,
  notes?: string,
): Room {
  const boundary = [
    { x, z },
    { x: x + w, z },
    { x: x + w, z: z + d },
    { x, z: z + d },
  ];
  return {
    id,
    floorId,
    name,
    type,
    boundary,
    area: Number(computePolygonArea(boundary).toFixed(2)),
    height: 3.1,
    connectedRooms: [],
    floorMaterialId,
    wallMaterialId,
    confidence,
    source,
    notes,
  };
}

function makeWall(
  id: string,
  floorId: string,
  sx: number,
  sz: number,
  ex: number,
  ez: number,
  isExternal: boolean,
  height = 3.1,
  source: ProvenanceSource = 'detected',
  confidence = 0.88,
  materialId?: string,
): Wall {
  return {
    id,
    floorId,
    start: { x: sx, z: sz },
    end: { x: ex, z: ez },
    thickness: isExternal ? 0.23 : 0.14,
    height,
    isExternal,
    materialId: materialId ?? (isExternal ? 'mat-paint-warm-white' : 'mat-paint-ivory-int'),
    interiorMaterialId: 'mat-paint-ivory-int',
    openingIds: [],
    confidence,
    source,
  };
}

function attachOpening(
  wall: Wall,
  openings: Opening[],
  id: string,
  type: Opening['type'],
  offsetAlongWall: number,
  width: number,
  height: number,
  sillHeight: number,
  direction: Opening['direction'],
  source: ProvenanceSource = 'inferred',
  confidence = 0.78,
  label?: string,
): void {
  const opening: Opening = {
    id,
    floorId: wall.floorId,
    wallId: wall.id,
    type,
    offsetAlongWall,
    width,
    height,
    sillHeight,
    direction,
    frameMaterialId: 'mat-metal-bronze',
    confidence,
    source,
    label,
  };
  wall.openingIds.push(id);
  openings.push(opening);
}

/**
 * Builds ALTERIA TEST PROJECT 001 — Two-Floor Indian Residence.
 * Layout closely mirrors a classic dual-floor Indian architectural plan:
 * - Ground Floor (left sheet): Utility (rear right), Kitchen, Common Toilet, Bedroom 1,
 *   Attached Toilet, Living/Dining Hall, Aligned Dog-Leg Staircase, Covered Car Parking, Front Verandah.
 * - First Floor (right sheet): Rear Balconies, Master Bedroom, Attached Toilet, Rear Bedroom 2,
 *   Family Lounge, Aligned Dog-Leg Staircase, Common Toilet, Front Bedroom 3 & 4, Front Balconies.
 *
 * NOTE: Initial proportions are explicitly flagged as uncalibrated (inferred proportional scale)
 * so the user is prompted to calibrate using one known real-world measurement.
 */
export function buildSeedTwoFloorBuilding(): CanonicalBuilding {
  const H = 3.1;
  const SLAB = 0.22;

  // Footprint: X from 0 to 10.6 m (wide), Z from 0 (rear/north) to 11.4 m (front/south)
  // ---------------- GROUND FLOOR ----------------
  const gfId = 'floor-0';
  const gfRooms: Room[] = [
    makeRectRoom('gf-bed1', gfId, 'Bedroom 1', 'bedroom', 0, 0, 3.8, 3.6, 'mat-wood-oak', 'mat-paint-ivory-int', 0.89, 'detected', 'Ground floor rear-left bedroom; exact dimensions require calibration.'),
    makeRectRoom('gf-toilet2', gfId, 'Common Toilet 2', 'toilet', 3.8, 0, 2.0, 2.7, 'mat-tile-bath', 'mat-tile-ceramic', 0.82, 'detected', 'Shared ground floor toilet with ventilator shaft.'),
    makeRectRoom('gf-kitchen', gfId, 'Kitchen', 'kitchen', 5.8, 0, 4.8, 3.6, 'mat-tile-ceramic', 'mat-paint-warm-white', 0.91, 'detected', 'Modular kitchen connected to rear utility deck.'),
    makeRectRoom('gf-utility', gfId, 'Utility Area', 'utility', 6.4, -1.6, 4.2, 1.6, 'mat-stone-slate', 'mat-paint-warm-white', 0.72, 'inferred', 'Rear open utility verandah extending beyond kitchen wall.'),
    makeRectRoom('gf-toilet1', gfId, 'Attached Toilet 1', 'toilet', 0, 3.6, 2.2, 2.6, 'mat-tile-bath', 'mat-tile-ceramic', 0.81, 'detected', 'Attached bath serving Bedroom 1.'),
    (() => {
      const boundary = [
        { x: 2.2, z: 3.6 },
        { x: 7.4, z: 3.6 },
        { x: 7.4, z: 9.5 },
        { x: 3.6, z: 9.5 },
        { x: 3.6, z: 6.2 },
        { x: 2.2, z: 6.2 },
      ];
      return {
        id: 'gf-living',
        floorId: gfId,
        name: 'Living & Dining Hall',
        type: 'living_dining' as const,
        boundary,
        area: Number(computePolygonArea(boundary).toFixed(2)),
        height: 3.1,
        connectedRooms: [],
        floorMaterialId: 'mat-marble-ivory',
        wallMaterialId: 'mat-paint-ivory-int',
        confidence: 0.92,
        source: 'detected' as const,
        notes: 'Central double-zone hall uniting dining and formal seating.',
      };
    })(),
    makeRectRoom('gf-stair-room', gfId, 'Staircase Core', 'staircase', 7.4, 3.6, 3.2, 3.2, 'mat-stone-travertine', 'mat-paint-ivory-int', 0.86, 'detected', 'Dog-leg staircase vertically aligned with First Floor core.'),
    makeRectRoom('gf-lounge-ext', gfId, 'Living Alcove', 'living', 7.4, 6.8, 3.2, 2.7, 'mat-marble-ivory', 'mat-paint-ivory-int', 0.76, 'inferred', 'Front-right seating lounge overlooking verandah.'),
    makeRectRoom('gf-parking', gfId, 'Car Parking Portico', 'parking', 0, 6.2, 3.6, 5.2, 'mat-stone-slate', 'mat-paint-warm-white', 0.88, 'detected', 'Covered single-car residential parking bay.'),
    makeRectRoom('gf-verandah', gfId, 'Front Verandah', 'verandah', 3.6, 9.5, 7.0, 1.9, 'mat-stone-travertine', 'mat-paint-warm-white', 0.84, 'inferred', 'Elevated entry verandah with welcoming steps.'),
  ];

  const gfWalls: Wall[] = [
    // Exterior perimeter walls
    makeWall('gf-w-n1', gfId, 0, 0, 10.6, 0, true, H, 'detected', 0.9),
    makeWall('gf-w-w1', gfId, 0, 0, 0, 6.2, true, H, 'detected', 0.9),
    makeWall('gf-w-e1', gfId, 10.6, 0, 10.6, 9.5, true, H, 'detected', 0.89),
    // Front wall of living/lounge behind verandah
    makeWall('gf-w-s-main', gfId, 3.6, 9.5, 10.6, 9.5, true, H, 'detected', 0.87),
    // Parking west low boundary/column wall & rear divider
    makeWall('gf-w-park-w', gfId, 0, 6.2, 0, 11.4, true, 1.15, 'inferred', 0.65, 'mat-stone-slate'),
    makeWall('gf-w-park-e', gfId, 3.6, 6.2, 3.6, 9.5, true, H, 'inferred', 0.76),
    makeWall('gf-w-park-n', gfId, 0, 6.2, 3.6, 6.2, true, H, 'detected', 0.85),
    // Rear utility parapet walls
    makeWall('gf-w-util-n', gfId, 6.4, -1.6, 10.6, -1.6, true, 1.1, 'inferred', 0.6, 'mat-stone-slate'),
    makeWall('gf-w-util-e', gfId, 10.6, -1.6, 10.6, 0, true, 1.1, 'inferred', 0.6, 'mat-stone-slate'),
    makeWall('gf-w-util-w', gfId, 6.4, -1.6, 6.4, 0, true, 1.1, 'inferred', 0.6, 'mat-stone-slate'),

    // Interior partitions
    makeWall('gf-wi-bed1-s', gfId, 0, 3.6, 3.8, 3.6, false, H, 'detected', 0.85),
    makeWall('gf-wi-bed1-e', gfId, 3.8, 0, 3.8, 3.6, false, H, 'detected', 0.85),
    makeWall('gf-wi-t2-s', gfId, 3.8, 2.7, 5.8, 2.7, false, H, 'detected', 0.8),
    makeWall('gf-wi-kit-w', gfId, 5.8, 0, 5.8, 3.6, false, H, 'detected', 0.87),
    makeWall('gf-wi-kit-s', gfId, 5.8, 3.6, 10.6, 3.6, false, H, 'detected', 0.86),
    makeWall('gf-wi-t1-e', gfId, 2.2, 3.6, 2.2, 6.2, false, H, 'detected', 0.82),
    makeWall('gf-wi-stair-s', gfId, 7.4, 6.8, 10.6, 6.8, false, H, 'inferred', 0.72),
    makeWall('gf-wi-stair-w', gfId, 7.4, 3.6, 7.4, 4.9, false, H, 'inferred', 0.7),
  ];

  const gfOpenings: Opening[] = [];
  const wallById = (walls: Wall[], id: string) => walls.find((w) => w.id === id)!;

  // Ground floor windows & doors
  attachOpening(wallById(gfWalls, 'gf-w-n1'), gfOpenings, 'gf-op-w-bed1', 'window', 1.85, 1.5, 1.35, 0.9, 'fixed', 'detected', 0.86, 'Bedroom 1 Window');
  attachOpening(wallById(gfWalls, 'gf-w-n1'), gfOpenings, 'gf-op-v-t2', 'vent', 4.8, 0.75, 0.55, 1.95, 'fixed', 'inferred', 0.68, 'Toilet 2 Vent');
  attachOpening(wallById(gfWalls, 'gf-w-n1'), gfOpenings, 'gf-op-w-kit', 'window', 7.35, 1.25, 1.1, 1.1, 'fixed', 'detected', 0.88, 'Kitchen Window');
  attachOpening(wallById(gfWalls, 'gf-w-n1'), gfOpenings, 'gf-op-d-util', 'door', 9.45, 0.95, 2.1, 0, 'outward_right', 'inferred', 0.74, 'Utility Door');
  attachOpening(wallById(gfWalls, 'gf-w-w1'), gfOpenings, 'gf-op-w-bed1w', 'window', 1.8, 1.3, 1.35, 0.9, 'fixed', 'detected', 0.82, 'Bedroom 1 West Window');
  attachOpening(wallById(gfWalls, 'gf-w-w1'), gfOpenings, 'gf-op-v-t1', 'vent', 4.9, 0.75, 0.55, 1.95, 'fixed', 'inferred', 0.65, 'Toilet 1 Vent');
  attachOpening(wallById(gfWalls, 'gf-w-e1'), gfOpenings, 'gf-op-w-kit-e', 'window', 1.8, 1.2, 1.1, 1.1, 'fixed', 'detected', 0.8, 'Kitchen East Window');
  attachOpening(wallById(gfWalls, 'gf-w-e1'), gfOpenings, 'gf-op-w-stair-e', 'window', 5.2, 1.2, 2.1, 0.45, 'fixed', 'inferred', 0.74, 'Staircase Tall Glazing');
  attachOpening(wallById(gfWalls, 'gf-w-e1'), gfOpenings, 'gf-op-w-lounge-e', 'window', 8.1, 1.6, 1.45, 0.85, 'fixed', 'detected', 0.84, 'Living East Window');

  // Front main entrance & sliding glass to verandah
  attachOpening(wallById(gfWalls, 'gf-w-s-main'), gfOpenings, 'gf-op-d-main', 'door', 1.35, 1.2, 2.25, 0, 'inward_right', 'detected', 0.92, 'Main Teak Entry Door');
  attachOpening(wallById(gfWalls, 'gf-w-s-main'), gfOpenings, 'gf-op-sd-front', 'sliding_door', 4.65, 2.8, 2.25, 0, 'sliding', 'inferred', 0.78, 'Verandah Sliding Glass');

  // Interior doors
  attachOpening(wallById(gfWalls, 'gf-wi-bed1-s'), gfOpenings, 'gf-op-d-bed1', 'door', 3.05, 0.92, 2.1, 0, 'inward_left', 'detected', 0.85, 'Bedroom 1 Door');
  attachOpening(wallById(gfWalls, 'gf-wi-bed1-s'), gfOpenings, 'gf-op-d-t1', 'door', 1.1, 0.78, 2.1, 0, 'inward_right', 'inferred', 0.75, 'Attached Toilet 1 Door');
  attachOpening(wallById(gfWalls, 'gf-wi-t2-s'), gfOpenings, 'gf-op-d-t2', 'door', 0.95, 0.78, 2.1, 0, 'inward_right', 'inferred', 0.75, 'Common Toilet 2 Door');
  attachOpening(wallById(gfWalls, 'gf-wi-kit-s'), gfOpenings, 'gf-op-arch-kit', 'archway', 0.85, 1.25, 2.2, 0, 'none', 'inferred', 0.72, 'Kitchen Entry Opening');

  const gfColumns: Column[] = [
    { id: 'gf-c1', floorId: gfId, position: { x: 0, z: 0 }, width: 0.28, depth: 0.28, height: H, materialId: 'mat-concrete-arch', confidence: 0.86, source: 'detected' },
    { id: 'gf-c2', floorId: gfId, position: { x: 3.8, z: 0 }, width: 0.28, depth: 0.28, height: H, materialId: 'mat-concrete-arch', confidence: 0.84, source: 'detected' },
    { id: 'gf-c3', floorId: gfId, position: { x: 10.6, z: 0 }, width: 0.28, depth: 0.28, height: H, materialId: 'mat-concrete-arch', confidence: 0.86, source: 'detected' },
    { id: 'gf-c4', floorId: gfId, position: { x: 0, z: 6.2 }, width: 0.28, depth: 0.28, height: H, materialId: 'mat-concrete-arch', confidence: 0.82, source: 'detected' },
    { id: 'gf-c5', floorId: gfId, position: { x: 0, z: 11.4 }, width: 0.34, depth: 0.34, height: H, materialId: 'mat-stone-slate', confidence: 0.8, source: 'inferred' },
    { id: 'gf-c6', floorId: gfId, position: { x: 3.6, z: 11.4 }, width: 0.34, depth: 0.34, height: H, materialId: 'mat-stone-slate', confidence: 0.8, source: 'inferred' },
    { id: 'gf-c7', floorId: gfId, position: { x: 10.6, z: 11.4 }, width: 0.32, depth: 0.32, height: H, materialId: 'mat-stone-slate', confidence: 0.78, source: 'inferred' },
    { id: 'gf-c8', floorId: gfId, position: { x: 10.6, z: 6.8 }, width: 0.28, depth: 0.28, height: H, materialId: 'mat-concrete-arch', confidence: 0.84, source: 'detected' },
  ];

  const groundFloor: Floor = {
    id: gfId,
    name: 'Ground Floor',
    level: 0,
    elevation: 0,
    height: H,
    slabThickness: SLAB,
    rooms: gfRooms,
    walls: gfWalls,
    openings: gfOpenings,
    staircases: [
      {
        id: 'gf-stair-main',
        floorId: gfId,
        targetFloorId: 'floor-1',
        position: { x: 7.55, z: 3.78 },
        width: 2.85,
        length: 2.85,
        rotation: 0,
        riserHeight: Number(((H + SLAB) / 18).toFixed(3)),
        treadDepth: 0.25,
        stepsCount: 18,
        style: 'dog_leg',
        materialId: 'mat-granite-charcoal',
        railingMaterialId: 'mat-metal-bronze',
        confidence: 0.87,
        source: 'detected',
        alignedStairId: 'ff-stair-main',
      },
    ],
    columns: gfColumns,
    furniture: [],
    source: 'detected',
  };
  groundFloor.furniture = autoFurnishFloor(groundFloor);

  // ---------------- FIRST FLOOR ----------------
  const ffId = 'floor-1';
  const ffRooms: Room[] = [
    makeRectRoom('ff-bal-r1', ffId, 'Rear Balcony 1', 'balcony', 0, -1.25, 4.1, 1.25, 'mat-stone-travertine', 'mat-paint-warm-white', 0.8, 'detected', 'Rear cantilevered balcony serving Master Bedroom.'),
    makeRectRoom('ff-bal-r2', ffId, 'Rear Balcony 2', 'balcony', 6.5, -1.25, 4.1, 1.25, 'mat-stone-travertine', 'mat-paint-warm-white', 0.8, 'detected', 'Rear cantilevered balcony serving Bedroom 3.'),
    makeRectRoom('ff-master', ffId, 'Master Bedroom', 'bedroom', 0, 0, 4.2, 3.8, 'mat-wood-oak', 'mat-paint-sage', 0.91, 'detected', 'Primary suite with balcony access and attached bath.'),
    makeRectRoom('ff-toilet3', ffId, 'Attached Toilet 3', 'toilet', 4.2, 0, 2.2, 2.8, 'mat-tile-bath', 'mat-tile-ceramic', 0.84, 'detected', 'Master suite attached bathroom.'),
    makeRectRoom('ff-bed3', ffId, 'Bedroom 3', 'bedroom', 6.4, 0, 4.2, 3.8, 'mat-wood-oak', 'mat-paint-ivory-int', 0.89, 'detected', 'Rear-right bedroom with attached balcony.'),
    makeRectRoom('ff-toilet-common', ffId, 'Common Toilet 4', 'toilet', 0, 3.8, 2.2, 2.9, 'mat-tile-bath', 'mat-tile-ceramic', 0.78, 'inferred', 'Common upper-level toilet near family lounge.'),
    makeRectRoom('ff-lounge', ffId, 'Family Lounge', 'lounge', 2.2, 3.8, 5.2, 3.2, 'mat-marble-ivory', 'mat-paint-ivory-int', 0.9, 'detected', 'Central upstairs family lounge connected to staircase landing.'),
    makeRectRoom('ff-stair-room', ffId, 'Staircase Landing', 'staircase', 7.4, 3.6, 3.2, 3.2, 'mat-stone-travertine', 'mat-paint-ivory-int', 0.88, 'detected', 'Aligned directly above Ground Floor staircase core.'),
    makeRectRoom('ff-bed4', ffId, 'Bedroom 4', 'bedroom', 0, 6.7, 4.2, 3.6, 'mat-wood-oak', 'mat-paint-ivory-int', 0.86, 'detected', 'Front-left bedroom overlooking main street elevation.'),
    makeRectRoom('ff-toilet5', ffId, 'Common Toilet 5', 'toilet', 4.2, 7.0, 2.2, 3.3, 'mat-tile-bath', 'mat-tile-ceramic', 0.75, 'inferred', 'Front common bath serving Bedrooms 4 & 5.'),
    makeRectRoom('ff-bed5', ffId, 'Bedroom 5', 'bedroom', 6.4, 6.8, 4.2, 3.5, 'mat-wood-oak', 'mat-paint-terracotta', 0.85, 'detected', 'Front-right bedroom with warm terracotta feature wall.'),
    makeRectRoom('ff-bal-front', ffId, 'Front Panoramic Balcony', 'balcony', 0, 10.3, 10.6, 1.35, 'mat-stone-travertine', 'mat-paint-warm-white', 0.88, 'detected', 'Continuous upper-level front balcony spanning facade.'),
  ];

  const ffWalls: Wall[] = [
    // Exterior shell
    makeWall('ff-w-n1', ffId, 0, 0, 10.6, 0, true, H, 'detected', 0.9),
    makeWall('ff-w-w1', ffId, 0, 0, 0, 10.3, true, H, 'detected', 0.9),
    makeWall('ff-w-e1', ffId, 10.6, 0, 10.6, 10.3, true, H, 'detected', 0.89),
    makeWall('ff-w-s1', ffId, 0, 10.3, 10.6, 10.3, true, H, 'detected', 0.9),

    // Interior partitions
    makeWall('ff-wi-m-e', ffId, 4.2, 0, 4.2, 3.8, false, H, 'detected', 0.85),
    makeWall('ff-wi-b3-w', ffId, 6.4, 0, 6.4, 3.8, false, H, 'detected', 0.85),
    makeWall('ff-wi-t3-s', ffId, 4.2, 2.8, 6.4, 2.8, false, H, 'detected', 0.8),
    makeWall('ff-wi-rear-s', ffId, 0, 3.8, 10.6, 3.8, false, H, 'detected', 0.87),
    makeWall('ff-wi-tc-e', ffId, 2.2, 3.8, 2.2, 6.7, false, H, 'inferred', 0.75),
    makeWall('ff-wi-b4-n', ffId, 0, 6.7, 4.2, 6.7, false, H, 'detected', 0.84),
    makeWall('ff-wi-b4-e', ffId, 4.2, 6.7, 4.2, 10.3, false, H, 'detected', 0.84),
    makeWall('ff-wi-b5-w', ffId, 6.4, 6.8, 6.4, 10.3, false, H, 'detected', 0.84),
    makeWall('ff-wi-b5-n', ffId, 6.4, 6.8, 10.6, 6.8, false, H, 'detected', 0.84),
    makeWall('ff-wi-t5-n', ffId, 4.2, 7.0, 6.4, 7.0, false, H, 'inferred', 0.74),
    makeWall('ff-wi-stair-w', ffId, 7.4, 3.8, 7.4, 5.1, false, H, 'inferred', 0.7),
  ];

  const ffOpenings: Opening[] = [];
  // Rear balcony doors & windows
  attachOpening(wallById(ffWalls, 'ff-w-n1'), ffOpenings, 'ff-op-sd-master', 'sliding_door', 2.0, 1.9, 2.2, 0, 'sliding', 'detected', 0.86, 'Master Rear Balcony Slider');
  attachOpening(wallById(ffWalls, 'ff-w-n1'), ffOpenings, 'ff-op-v-t3', 'vent', 5.3, 0.75, 0.55, 1.95, 'fixed', 'inferred', 0.68, 'Toilet 3 Vent');
  attachOpening(wallById(ffWalls, 'ff-w-n1'), ffOpenings, 'ff-op-sd-bed3', 'sliding_door', 8.45, 1.9, 2.2, 0, 'sliding', 'detected', 0.86, 'Bedroom 3 Rear Balcony Slider');

  // Side windows
  attachOpening(wallById(ffWalls, 'ff-w-w1'), ffOpenings, 'ff-op-w-masterw', 'window', 1.9, 1.45, 1.35, 0.9, 'fixed', 'detected', 0.82, 'Master West Window');
  attachOpening(wallById(ffWalls, 'ff-w-w1'), ffOpenings, 'ff-op-v-tc', 'vent', 5.2, 0.75, 0.55, 1.95, 'fixed', 'inferred', 0.64, 'Toilet 4 Vent');
  attachOpening(wallById(ffWalls, 'ff-w-w1'), ffOpenings, 'ff-op-w-bed4w', 'window', 8.5, 1.4, 1.35, 0.9, 'fixed', 'detected', 0.82, 'Bedroom 4 West Window');
  attachOpening(wallById(ffWalls, 'ff-w-e1'), ffOpenings, 'ff-op-w-bed3e', 'window', 1.9, 1.45, 1.35, 0.9, 'fixed', 'detected', 0.82, 'Bedroom 3 East Window');
  attachOpening(wallById(ffWalls, 'ff-w-e1'), ffOpenings, 'ff-op-w-staire', 'window', 5.3, 1.25, 2.1, 0.45, 'fixed', 'inferred', 0.75, 'Staircase Upper Glazing');
  attachOpening(wallById(ffWalls, 'ff-w-e1'), ffOpenings, 'ff-op-w-bed5e', 'window', 8.5, 1.4, 1.35, 0.9, 'fixed', 'detected', 0.82, 'Bedroom 5 East Window');

  // Front panoramic balcony sliding doors
  attachOpening(wallById(ffWalls, 'ff-w-s1'), ffOpenings, 'ff-op-sd-bed4', 'sliding_door', 2.05, 2.2, 2.25, 0, 'sliding', 'detected', 0.9, 'Bedroom 4 Balcony Slider');
  attachOpening(wallById(ffWalls, 'ff-w-s1'), ffOpenings, 'ff-op-v-t5', 'vent', 5.3, 0.8, 0.55, 1.95, 'fixed', 'inferred', 0.66, 'Toilet 5 Vent');
  attachOpening(wallById(ffWalls, 'ff-w-s1'), ffOpenings, 'ff-op-sd-bed5', 'sliding_door', 8.45, 2.2, 2.25, 0, 'sliding', 'detected', 0.9, 'Bedroom 5 Balcony Slider');

  // Interior doors
  attachOpening(wallById(ffWalls, 'ff-wi-rear-s'), ffOpenings, 'ff-op-d-master', 'door', 3.45, 0.92, 2.1, 0, 'inward_left', 'detected', 0.86, 'Master Bedroom Door');
  attachOpening(wallById(ffWalls, 'ff-wi-rear-s'), ffOpenings, 'ff-op-d-bed3', 'door', 7.05, 0.92, 2.1, 0, 'inward_right', 'detected', 0.86, 'Bedroom 3 Door');
  attachOpening(wallById(ffWalls, 'ff-wi-b4-n'), ffOpenings, 'ff-op-d-bed4', 'door', 3.35, 0.92, 2.1, 0, 'inward_right', 'detected', 0.84, 'Bedroom 4 Door');
  attachOpening(wallById(ffWalls, 'ff-wi-b5-n'), ffOpenings, 'ff-op-d-bed5', 'door', 0.8, 0.92, 2.1, 0, 'inward_left', 'detected', 0.84, 'Bedroom 5 Door');
  attachOpening(wallById(ffWalls, 'ff-wi-t3-s'), ffOpenings, 'ff-op-d-t3', 'door', 1.1, 0.78, 2.1, 0, 'inward_right', 'inferred', 0.75, 'Toilet 3 Door');
  attachOpening(wallById(ffWalls, 'ff-wi-tc-e'), ffOpenings, 'ff-op-d-tc', 'door', 1.4, 0.78, 2.1, 0, 'inward_left', 'inferred', 0.72, 'Toilet 4 Door');
  attachOpening(wallById(ffWalls, 'ff-wi-t5-n'), ffOpenings, 'ff-op-d-t5', 'door', 1.1, 0.78, 2.1, 0, 'inward_right', 'inferred', 0.72, 'Toilet 5 Door');

  const firstFloor: Floor = {
    id: ffId,
    name: 'First Floor',
    level: 1,
    elevation: H + SLAB,
    height: H,
    slabThickness: SLAB,
    rooms: ffRooms,
    walls: ffWalls,
    openings: ffOpenings,
    staircases: [
      {
        id: 'ff-stair-main',
        floorId: ffId,
        position: { x: 7.55, z: 3.78 },
        width: 2.85,
        length: 2.85,
        rotation: 0,
        riserHeight: Number(((H + SLAB) / 18).toFixed(3)),
        treadDepth: 0.25,
        stepsCount: 18,
        style: 'dog_leg',
        materialId: 'mat-granite-charcoal',
        railingMaterialId: 'mat-metal-bronze',
        confidence: 0.87,
        source: 'detected',
        alignedStairId: 'gf-stair-main',
      },
    ],
    columns: [
      { id: 'ff-c1', floorId: ffId, position: { x: 0, z: 0 }, width: 0.26, depth: 0.26, height: H, materialId: 'mat-concrete-arch', confidence: 0.86, source: 'detected' },
      { id: 'ff-c2', floorId: ffId, position: { x: 10.6, z: 0 }, width: 0.26, depth: 0.26, height: H, materialId: 'mat-concrete-arch', confidence: 0.86, source: 'detected' },
      { id: 'ff-c3', floorId: ffId, position: { x: 0, z: 10.3 }, width: 0.26, depth: 0.26, height: H, materialId: 'mat-concrete-arch', confidence: 0.86, source: 'detected' },
      { id: 'ff-c4', floorId: ffId, position: { x: 10.6, z: 10.3 }, width: 0.26, depth: 0.26, height: H, materialId: 'mat-concrete-arch', confidence: 0.86, source: 'detected' },
    ],
    furniture: [],
    source: 'detected',
  };
  firstFloor.furniture = autoFurnishFloor(firstFloor);

  const floors = recalculateFloorElevations([groundFloor, firstFloor]);
  const extPreset = EXTERIOR_STYLE_PRESETS.contemporary_indian;

  const building: CanonicalBuilding = {
    id: 'bldg-test-001',
    buildingType: 'Two-Floor Indian Residence',
    architecturalStyle: 'Contemporary Indian',
    units: 'metric',
    footprint: { width: 10.6, depth: 11.4 },
    plotDimensions: { width: 17.5, depth: 20.5 },
    floors,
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
      sunElevation: 31,
      sunIntensity: 2.75,
      ambientIntensity: 0.62,
      exposure: 1.08,
      interiorWarmth: 0.9,
      enableShadows: true,
    },
    calibration: {
      isCalibrated: false,
      warningMessage:
        'Proportional reconstruction active. Source drawing contains low-resolution annotations — confirm one known measurement (e.g., Car Parking width or Living Hall span) to calibrate exact building dimensions.',
    },
    renderQuality: 'high',
  };

  const enriched = enrichBuildingRelationships(building);
  enriched.footprint = recalculateBuildingFootprint(enriched);
  return enriched;
}

export function createSeedProject(): Project {
  const now = new Date().toISOString();
  return {
    id: 'alteria-test-001',
    name: 'ALTERIA TEST PROJECT 001',
    description:
      'Two-floor Indian residential house reconstructed from dual-floor plan (Left: Ground Floor, Right: First Floor) with aligned dog-leg staircase, car parking portico, verandahs, balconies, and utility area.',
    status: 'needs_calibration',
    thumbnailUrl: '/src/assets/images/alteria_villa_thumb_1798379035762.jpg',
    createdAt: now,
    lastModified: now,
    uploadedPlans: [
      {
        id: 'plan-dual-001',
        fileName: 'dual_floor_indian_residence_plan.jpg',
        mimeType: 'image/jpeg',
        dataUrl: '/src/assets/images/alteria_sample_plan_1798379035521.jpg',
        widthPx: 1408,
        heightPx: 1056,
        fileSizeBytes: 248320,
        assignedFloorIds: ['floor-0', 'floor-1'],
        floorRegionHint: 'left_ground_right_first',
        rotationDeg: 0,
        brightness: 100,
        contrast: 105,
        uploadedAt: now,
      },
    ],
    building: buildSeedTwoFloorBuilding(),
    customMaterials: [...DEFAULT_MATERIALS],
    renders: [],
    aiNotes: [
      'Left drawing mapped to Ground Floor (level 0); right drawing mapped to First Floor (level 1).',
      'Dog-leg staircase core aligned vertically at X: 7.55m, Z: 3.78m across both floors.',
      'Utility area behind Kitchen and front/rear First Floor balconies classified as inferred depth extensions.',
      'Ventilator positions and interior door swing directions marked as inferred pending user confirmation.',
      'Scale calibration required before generating construction-grade area schedules.',
    ],
    lastAiAnalyzedAt: now,
  };
}
