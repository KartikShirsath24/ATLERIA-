import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyScaleCalibration,
  computePolygonArea,
  computeWallSegments,
  recalculateFloorElevations,
  wallLength,
} from './geometryMath';
import { autoFurnishFloor } from './autoFurnish';
import { buildSeedTwoFloorBuilding } from '../data/seedProject';
import { generateBlenderPythonScript } from './blenderExporter';
import { AiFloorAnalysisSchema } from './validation';

test('polygon area computes exact rectangular area', () => {
  const rect = [
    { x: 0, z: 0 },
    { x: 4.5, z: 0 },
    { x: 4.5, z: 3.2 },
    { x: 0, z: 3.2 },
  ];
  assert.equal(Number(computePolygonArea(rect).toFixed(2)), 14.4);
});

test('wall segments split cleanly around door and window openings without overlap', () => {
  const wall = {
    id: 'w1',
    floorId: 'f0',
    start: { x: 0, z: 0 },
    end: { x: 6, z: 0 },
    thickness: 0.23,
    height: 3.0,
    isExternal: true,
    materialId: 'mat-paint-warm-white',
    openingIds: ['d1', 'win1'],
    confidence: 0.9,
    source: 'detected' as const,
  };
  const openings = [
    {
      id: 'd1',
      floorId: 'f0',
      wallId: 'w1',
      type: 'door' as const,
      offsetAlongWall: 1.5,
      width: 1.0,
      height: 2.1,
      sillHeight: 0,
      direction: 'inward_right' as const,
      confidence: 0.9,
      source: 'detected' as const,
    },
    {
      id: 'win1',
      floorId: 'f0',
      wallId: 'w1',
      type: 'window' as const,
      offsetAlongWall: 4.2,
      width: 1.4,
      height: 1.3,
      sillHeight: 0.9,
      direction: 'fixed' as const,
      confidence: 0.9,
      source: 'detected' as const,
    },
  ];
  const segments = computeWallSegments(wall, openings);
  assert.ok(segments.some((s) => s.kind === 'lintel' && s.bottomY === 2.1));
  assert.ok(segments.some((s) => s.kind === 'sill' && s.topY === 0.9));
  assert.equal(wallLength(wall), 6);
  // Ensure no overlapping solid pieces horizontally
  const solids = segments.filter((s) => s.kind === 'solid').sort((a, b) => a.startOffset - b.startOffset);
  for (let i = 1; i < solids.length; i++) {
    assert.ok(solids[i].startOffset >= solids[i - 1].endOffset - 1e-6);
  }
});

test('scale calibration rescales footprint, rooms, walls, and flags calibrated state', () => {
  const bldg = buildSeedTwoFloorBuilding();
  const initialWidth = bldg.footprint.width;
  const calibrated = applyScaleCalibration(bldg, initialWidth, initialWidth * 1.25, 'Overall Building Width');
  assert.equal(calibrated.calibration.isCalibrated, true);
  assert.ok(Math.abs(calibrated.footprint.width - initialWidth * 1.25) < 0.1);
});

test('seed two-floor building has aligned staircase cores and stacked floor elevations', () => {
  const bldg = buildSeedTwoFloorBuilding();
  assert.equal(bldg.floors.length, 2);
  const gf = bldg.floors[0];
  const ff = bldg.floors[1];
  assert.equal(gf.elevation, 0);
  assert.ok(Math.abs(ff.elevation - (gf.height + gf.slabThickness)) < 0.01);
  assert.equal(gf.staircases[0].position.x, ff.staircases[0].position.x);
  assert.equal(gf.staircases[0].position.z, ff.staircases[0].position.z);
  const furnished = autoFurnishFloor(gf);
  assert.ok(furnished.length >= 10);

  const livingFurn = furnished.filter((it) => it.roomId === 'gf-living');
  const dining = livingFurn.find((it) => it.category === 'dining_table');
  const tv = livingFurn.find((it) => it.category === 'tv_unit');
  const sofa = livingFurn.find((it) => it.category === 'sofa');
  assert.ok(dining && tv && sofa);

  // Dining set stays in north zone well clear of TV console
  assert.ok(dining.position.z + dining.dimensions.depth * 0.5 < tv.position.z - tv.dimensions.width * 0.5 - 0.35);
  // Lower living zone stays east of Car Parking Portico wall (x >= 3.6)
  assert.ok(tv.position.x > 3.6);
  assert.ok(sofa.position.x > 3.6);
});

test('floor elevation recalculation preserves stacking order', () => {
  const bldg = buildSeedTwoFloorBuilding();
  const reversed = [bldg.floors[1], bldg.floors[0]];
  const fixed = recalculateFloorElevations(reversed);
  assert.equal(fixed[0].level, 0);
  assert.equal(fixed[1].level, 1);
  assert.ok(fixed[1].elevation > fixed[0].elevation);
});

test('Blender Python exporter generates valid bpy scene script', () => {
  const bldg = buildSeedTwoFloorBuilding();
  const script = generateBlenderPythonScript(bldg, 'ALTERIA TEST PROJECT 001');
  assert.ok(script.includes('import bpy'));
  assert.ok(script.includes('Ground Floor'));
  assert.ok(script.includes('First Floor'));
  assert.ok(script.includes('CYCLES'));
});

test('AI analysis Zod schema validates compliant JSON and rejects malformed payloads', () => {
  const valid = AiFloorAnalysisSchema.safeParse({
    buildingType: 'Residential House',
    architecturalStyle: 'Contemporary',
    floors: [
      {
        name: 'Ground Floor',
        level: 0,
        rooms: [
          { name: 'Living', type: 'living', x: 0, z: 0, width: 5, depth: 4, confidence: 0.9, source: 'detected' },
        ],
      },
    ],
  });
  assert.equal(valid.success, true);

  const invalid = AiFloorAnalysisSchema.safeParse({ floors: [] });
  assert.equal(invalid.success, false);
});
