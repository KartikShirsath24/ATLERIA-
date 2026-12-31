import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  applyScaleCalibration,
  clampOpeningOffset,
  classifyWallOverlap,
  computePolygonArea,
  computeRoomInteriorOverlapArea,
  computeWallSegments,
  ensureCCW,
  isRectInsidePolygon,
  obbInsidePolygon,
  obbIntersectionArea,
  obbOverlapSAT,
  recalculateFloorElevations,
  signedPolygonArea,
  wallLength,
  type OBB2D,
} from './geometryMath';
import type {
  CanonicalBuilding,
  Column,
  Floor,
  FurnitureItem,
  Opening,
  Room,
  Wall,
} from '../types/architecture';
import {
  MAX_GRID_CELLS,
  analyzeRoomCirculation,
  buildCirculationGrid,
} from './circulationGrid';
import {
  PLASTER_CLEARANCE_GAP,
  autoFurnishFloor,
  buildWallSlabOBBs,
  computeRoomWallInsets,
  repairFloorFurniture,
  repairRoomLayout,
} from './autoFurnish';
import { buildSeedTwoFloorBuilding, createSeedProject } from '../data/seedProject';
import { generateBlenderPythonScript } from './blenderExporter';
import * as THREE from 'three';
import { AiFloorAnalysisSchema, PROMPT_VERSION, resolveModelChain } from './validation';
import {
  classifySharedRoomBoundaries,
  enrichBuildingRelationships,
  validateArchitecture,
} from './architecturalValidator';
import {
  convertAiAnalysisToBuilding,
  deduplicateRoomNames,
  normalizeAnalysisFloors,
  rebuildLegacyBuildingGeometry,
  sanitizeRoomBoundary,
} from './aiToCanonical';
import {
  clipStairHoleToPolygon,
  computeFloorFootprintLoops,
  computeWallEndpointExtensions,
  getOpenBalconyEdges,
  getStairWorldBounds,
  resolveColumnRenderSpec,
  resolveExteriorNormalSign,
  resolvePrimaryEntranceInfo,
  shouldRenderRoofTerraceDeck,
} from '../engine/buildingBuilder';
import { doesKitchenCounterOverlapWindow } from '../engine/furnitureFactory';
import { computeHeroCameraDirection } from '../engine/AlteriaViewport';
import { verifyBuiltScene } from '../engine/sceneVerifier';
import {
  createRevisionedScenePayload,
  focalLengthMmToFov,
  fovToFocalLengthMm,
  normalizeQualityTier,
  stampBuildingRevision,
} from './sceneRevision';
import {
  createBlenderAdapter,
  mapCanonicalMaterialToBlender,
  threeToBlenderCoords,
} from '../adapters/blenderAdapter';
import { createHiggsfieldAdapter } from '../adapters/higgsfieldAdapter';
import { DEFAULT_MATERIALS } from '../data/materials';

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

test('Blender Python exporter generates valid bpy PBR script with Nishita sky and cameras', () => {
  const bldg = buildSeedTwoFloorBuilding();
  const script = generateBlenderPythonScript(bldg, 'ALTERIA TEST PROJECT 001');
  assert.ok(script.includes('ShaderNodeTexSky'));
  assert.ok(script.includes('ShaderNodeBump'));
  assert.ok(script.includes('ALTERIA_Rear_Cam'));
  assert.ok(script.includes('ALTERIA_Interior_Living'));
});

test('enrichBuildingRelationships links dimensions, walls, openings, and aligned staircases', () => {
  const bldg = enrichBuildingRelationships(buildSeedTwoFloorBuilding());
  const living = bldg.floors[0].rooms.find((r) => r.id === 'gf-living');
  assert.ok(living);
  assert.ok(living.dimensions && living.dimensions.width > 4 && living.dimensions.depth > 5);
  assert.ok((living.wallIds?.length ?? 0) >= 3);
  assert.ok((living.openingIds?.length ?? 0) >= 1);
  assert.equal(bldg.floors[0].staircases[0].alignedStairId, 'ff-stair-main');
  assert.equal(bldg.floors[1].staircases[0].alignedStairId, 'gf-stair-main');
});

test('seed two-floor building passes deterministic architectural validation aside from two known legacy First Floor room overlaps', () => {
  const bldg = buildSeedTwoFloorBuilding();
  const report = validateArchitecture(bldg);
  const errors = report.issues.filter((i) => i.severity === 'error');
  const nonOverlapErrors = errors.filter((i) => i.code !== 'ROOM_OVERLAP');
  assert.equal(
    nonOverlapErrors.length,
    0,
    `Expected zero non-overlap validation errors on seed building, got: ${JSON.stringify(nonOverlapErrors, null, 2)}`,
  );
  const overlapErrors = errors.filter((i) => i.code === 'ROOM_OVERLAP');
  assert.equal(overlapErrors.length, 2);
  assert.deepEqual(
    overlapErrors.map((i) => i.entityIds),
    [
      ['ff-bed3', 'ff-stair-room'],
      ['ff-lounge', 'ff-bed4'],
    ],
  );
  assert.equal(report.isValid, false);
});

test('architectural validator catches duplicate walls, bad openings, misaligned staircases, and furniture collisions', () => {
  const bldg = buildSeedTwoFloorBuilding();
  // Inject duplicate wall
  bldg.floors[0].walls.push({
    ...bldg.floors[0].walls[0],
    id: 'dup-wall-test',
  });
  // Inject out-of-bounds window
  bldg.floors[0].openings.push({
    id: 'bad-win',
    floorId: 'floor-0',
    wallId: bldg.floors[0].walls[0].id,
    type: 'window',
    offsetAlongWall: 100,
    width: 1.5,
    height: 1.2,
    sillHeight: 0.9,
    direction: 'fixed',
    confidence: 0.5,
    source: 'inferred',
  });
  // Misalign upper staircase
  bldg.floors[1].staircases[0].position.x += 2.0;
  // Inject furniture collision
  const firstFurn = bldg.floors[0].furniture.find((f) => f.category !== 'rug');
  assert.ok(firstFurn);
  bldg.floors[0].furniture.push({ ...firstFurn, id: 'dup-furn-test' });

  const report = validateArchitecture(bldg);
  assert.ok(report.issues.some((i) => i.category === 'duplicate_wall' && i.severity === 'error'));
  assert.ok(report.issues.some((i) => i.category === 'window_alignment' && i.severity === 'error'));
  assert.ok(report.issues.some((i) => i.category === 'staircase_alignment' && i.severity === 'error'));
  assert.ok(report.issues.some((i) => i.category === 'furniture' && i.severity === 'error'));
});

test('AI-to-canonical mapper preserves Unclassified Room without inventing labels', () => {
  const mapped = convertAiAnalysisToBuilding({
    buildingType: 'House',
    architecturalStyle: 'Modern',
    notes: [],
    scaleWarning: 'Uncalibrated',
    floors: [
      {
        name: 'Ground Floor',
        level: 0,
        hasStaircase: false,
        openings: [],
        rooms: [
          { name: 'Unclassified Room', type: 'unclassified', x: 0, z: 0, width: 4, depth: 3.5, confidence: 0.3, source: 'unknown' },
        ],
      },
    ],
  });
  assert.equal(mapped.floors[0].rooms[0].name, 'Unclassified Room');
  assert.equal(mapped.floors[0].rooms[0].type, 'unclassified');
  assert.equal(mapped.floors[0].rooms[0].source, 'unknown');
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
          { name: 'Unclassified Room', type: 'unclassified', x: 5, z: 0, width: 3, depth: 4, confidence: 0.3, source: 'unknown' },
        ],
      },
    ],
  });
  assert.equal(valid.success, true);

  const invalid = AiFloorAnalysisSchema.safeParse({ floors: [] });
  assert.equal(invalid.success, false);
});

test('quality tier normalization maps legacy and new presets into draft/high/preview', () => {
  assert.equal(normalizeQualityTier('realtime'), 'draft');
  assert.equal(normalizeQualityTier('draft'), 'draft');
  assert.equal(normalizeQualityTier('high'), 'high');
  assert.equal(normalizeQualityTier('ultra'), 'preview');
  assert.equal(normalizeQualityTier('preview'), 'preview');
  assert.equal(normalizeQualityTier(undefined), 'high');
});

test('camera FOV and 35mm focal length stay synchronized across Three.js and Blender', () => {
  const lens = fovToFocalLengthMm(40);
  const backFov = focalLengthMmToFov(lens);
  assert.ok(Math.abs(backFov - 40) < 0.3, `Expected ~40deg roundtrip, got ${backFov}`);
  const bCoords = threeToBlenderCoords({ x: 3.5, y: 2.0, z: 7.25 });
  assert.deepEqual(bCoords, [3.5, -7.25, 2.0]);
});

test('building revision stamping avoids duplicates and increments on structural edits', () => {
  const base = createSeedProject();
  const rev1 = stampBuildingRevision(base, 'Initial baseline');
  assert.equal(rev1.building.revision, 1);
  assert.ok(rev1.building.revisionId?.startsWith('rev-1-'));
  assert.equal(rev1.revisions?.length, 1);

  const unchanged = stampBuildingRevision(rev1, 'No-op save');
  assert.equal(unchanged.building.revision, 1);
  assert.equal(unchanged.revisions?.length, 1);

  const modified = stampBuildingRevision(
    {
      ...rev1,
      building: {
        ...rev1.building,
        lighting: { ...rev1.building.lighting, mood: 'twilight' },
      },
    },
    'Switched to twilight',
  );
  assert.equal(modified.building.revision, 2);
  assert.notEqual(modified.building.revisionId, rev1.building.revisionId);
  assert.equal(modified.revisions?.length, 2);
});

test('Blender adapter reports not configured honestly and emits valid dual-mode Python script', () => {
  const adapter = createBlenderAdapter(undefined);
  const status = adapter.getWorkerStatus();
  assert.equal(status.enabled, false);
  assert.equal(status.status, 'not_configured');

  const proj = stampBuildingRevision(createSeedProject(), 'Seed rev');
  const scene = createRevisionedScenePayload(proj);
  const job = adapter.buildJobRequest(proj, {
    purpose: 'interior_luxury',
    qualityTier: 'preview',
    camera: scene.cameras[0],
    outputFormat: 'png',
  });
  assert.equal(job.revisionId, scene.revisionId);
  assert.equal(job.resolutionX, 3840);
  assert.equal(job.samples, 512);

  const glassSpec = DEFAULT_MATERIALS.find((m) => m.category === 'glass')!;
  const mappedGlass = mapCanonicalMaterialToBlender(glassSpec);
  assert.ok(mappedGlass.transmissionWeight > 0);
  assert.equal(mappedGlass.ior, 1.52);

  const script = adapter.generatePythonScript(scene, job);
  assert.ok(script.includes('bpy.ops.import_scene.gltf'));
  assert.ok(script.includes('NISHITA'));
  assert.ok(script.includes('AgX'));
  assert.ok(script.includes(scene.revisionId));
});

test('Higgsfield adapter stays disabled without API key and never fabricates video jobs', async () => {
  const hf = createHiggsfieldAdapter(undefined);
  assert.equal(hf.getStatus().enabled, false);
  assert.equal(hf.getStatus().status, 'disabled');
  await assert.rejects(
    () =>
      hf.submitVideoJob({
        projectId: 'p1',
        revisionId: 'rev-1',
        prompt: 'Slow exterior orbit',
        durationSec: 4,
        aspectRatio: '16:9',
        cameraMotion: 'orbit_right',
      }),
    /HIGGSFIELD_API_KEY/,
  );
});

test('two distinct floor-plan analyses produce completely distinct building IDs, rooms, and footprints', () => {
  const planA = convertAiAnalysisToBuilding(
    {
      buildingType: 'Studio Apartment',
      architecturalStyle: 'Minimalist',
      notes: ['Single-floor studio'],
      scaleWarning: 'Uncalibrated',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          openings: [],
          rooms: [
            { name: 'Studio Living', type: 'living', x: 0, z: 0, width: 4.5, depth: 4, confidence: 0.9, source: 'detected' },
            { name: 'Bath', type: 'bathroom', x: 4.5, z: 0, width: 2, depth: 2.5, confidence: 0.85, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-plan-a',
  );

  const planB = convertAiAnalysisToBuilding(
    {
      buildingType: 'Two-Floor Family Villa',
      architecturalStyle: 'Contemporary',
      notes: ['Two floors'],
      scaleWarning: 'Uncalibrated',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: true,
          staircasePosition: { x: 4, z: 4, width: 2, length: 3 },
          openings: [],
          rooms: [
            { name: 'Living Hall', type: 'living', x: 0, z: 0, width: 6, depth: 5, confidence: 0.92, source: 'detected' },
            { name: 'Dining', type: 'dining', x: 6, z: 0, width: 4, depth: 5, confidence: 0.88, source: 'detected' },
            { name: 'Kitchen', type: 'kitchen', x: 6, z: 5, width: 4, depth: 3.5, confidence: 0.9, source: 'detected' },
          ],
        },
        {
          name: 'First Floor',
          level: 1,
          hasStaircase: true,
          staircasePosition: { x: 4, z: 4, width: 2, length: 3 },
          openings: [],
          rooms: [
            { name: 'Master Bedroom', type: 'bedroom', x: 0, z: 0, width: 5, depth: 5, confidence: 0.9, source: 'detected' },
            { name: 'Bedroom 2', type: 'bedroom', x: 5, z: 0, width: 5, depth: 5, confidence: 0.89, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-plan-b',
  );

  assert.notEqual(planA.id, planB.id);
  assert.notEqual(planA.id, 'alteria-test-001');
  assert.equal(planA.floors.length, 1);
  assert.equal(planB.floors.length, 2);
  assert.equal(planA.floors[0].rooms.length, 2);
  assert.equal(planB.floors[0].rooms.length, 3);
  assert.ok(planB.footprint.width > planA.footprint.width);
  assert.notDeepEqual(
    planA.floors[0].rooms.map((r) => r.name),
    planB.floors[0].rooms.map((r) => r.name),
  );
});

test('AI-to-canonical mapper preserves non-rectangular polygon boundaries when provided', () => {
  const lShape = [
    { x: 0, z: 0 },
    { x: 6, z: 0 },
    { x: 6, z: 3 },
    { x: 3, z: 3 },
    { x: 3, z: 5 },
    { x: 0, z: 5 },
  ];
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Apartment',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Uncalibrated',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          openings: [],
          rooms: [
            {
              name: 'L-Shaped Lounge',
              type: 'living',
              x: 0,
              z: 0,
              width: 6,
              depth: 5,
              confidence: 0.9,
              source: 'detected',
              boundary: lShape,
            },
          ],
        },
      ],
    },
    'bldg-poly-test',
  );
  assert.equal(bldg.floors[0].rooms[0].boundary.length, 6);
  assert.deepEqual(bldg.floors[0].rooms[0].boundary, lShape);
  assert.equal(bldg.floors[0].rooms[0].area, 24);
});

// ============================================================
// Phase 1 Acceptance Tests: 4 House Scenarios + Negative Checks
// ============================================================

test('Phase 1 test 1: simple rectangular house preserves footprint, doors, dimensions, reachability, and clearance', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Compact Single-Floor House',
      architecturalStyle: 'Modern',
      notes: ['Simple rectangular 9m x 7.5m house'],
      scaleWarning: 'Dimensions estimated from plan proportions.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living Room', type: 'living', x: 0, z: 0, width: 5.0, depth: 4.5, confidence: 0.94, source: 'detected', dimensionsEstimated: true },
            { name: 'Kitchen', type: 'kitchen', x: 5.0, z: 0, width: 4.0, depth: 3.5, confidence: 0.92, source: 'detected', dimensionsEstimated: true },
            { name: 'Bathroom', type: 'bathroom', x: 5.0, z: 3.5, width: 4.0, depth: 4.0, confidence: 0.9, source: 'detected', dimensionsEstimated: true },
            { name: 'Bedroom', type: 'bedroom', x: 0, z: 4.5, width: 5.0, depth: 3.0, confidence: 0.93, source: 'detected', dimensionsEstimated: true },
          ],
          openings: [
            { type: 'door', label: 'Main Entrance', roomName: 'Living Room', side: 'north', offsetRatio: 0.5, width: 1.0, isEntrance: true, swingDirection: 'inward_right', confidence: 0.96, source: 'detected' },
            { type: 'door', roomName: 'Living Room', connectsToRoom: 'Kitchen', side: 'east', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_left', confidence: 0.9, source: 'detected' },
            { type: 'door', roomName: 'Living Room', connectsToRoom: 'Bedroom', side: 'south', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_right', confidence: 0.92, source: 'detected' },
            { type: 'door', roomName: 'Bedroom', connectsToRoom: 'Bathroom', side: 'east', offsetRatio: 0.5, width: 0.85, swingDirection: 'inward_left', confidence: 0.88, source: 'detected' },
            { type: 'window', roomName: 'Living Room', side: 'west', offsetRatio: 0.5, width: 1.8, confidence: 0.91, source: 'detected' },
            { type: 'window', roomName: 'Bedroom', side: 'south', offsetRatio: 0.5, width: 1.5, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-p1-simple',
  );

  const report = validateArchitecture(bldg);
  assert.equal(
    report.errorCount,
    0,
    `Simple rectangular house should have 0 errors, got: ${JSON.stringify(report.issues.filter((i) => i.severity === 'error'), null, 2)}`,
  );
  assert.equal(report.connectivity?.entranceOpeningIds.length, 1);
  assert.equal(report.connectivity?.reachableRoomIds.length, 4);
  assert.equal(report.connectivity?.unreachableRoomIds.length, 0);
  assert.ok(bldg.floors[0].rooms.every((r) => r.dimensionsEstimated === true));
  assert.ok(bldg.floors[0].openings.filter((o) => o.type === 'door').length === 4);
  assert.ok(!report.issues.some((i) => i.category === 'duplicate_wall'));
  assert.ok(!report.issues.some((i) => i.category === 'circulation'));
});

test('Phase 1 test 2: multi-bedroom house splits T-junction walls cleanly with all rooms reachable', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Multi-Bedroom Family House',
      architecturalStyle: 'Contemporary',
      notes: ['3-bedroom single-floor layout with central corridor'],
      scaleWarning: 'Dimensions calibrated to 13m x 9m footprint.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 5.0, depth: 4.5, confidence: 0.94, source: 'detected', dimensionsEstimated: false },
            { name: 'Dining', type: 'dining', x: 5.0, z: 0, width: 4.0, depth: 4.5, confidence: 0.92, source: 'detected', dimensionsEstimated: false },
            { name: 'Kitchen', type: 'kitchen', x: 9.0, z: 0, width: 4.0, depth: 4.5, confidence: 0.92, source: 'detected', dimensionsEstimated: false },
            { name: 'Corridor', type: 'corridor', x: 0, z: 4.5, width: 13.0, depth: 1.5, confidence: 0.9, source: 'detected', dimensionsEstimated: false },
            { name: 'Master Bedroom', type: 'bedroom', x: 0, z: 6.0, width: 4.5, depth: 4.0, confidence: 0.95, source: 'detected', dimensionsEstimated: false },
            { name: 'Bedroom 2', type: 'bedroom', x: 4.5, z: 6.0, width: 3.5, depth: 4.0, confidence: 0.93, source: 'detected', dimensionsEstimated: false },
            { name: 'Bedroom 3', type: 'bedroom', x: 8.0, z: 6.0, width: 3.0, depth: 4.0, confidence: 0.91, source: 'detected', dimensionsEstimated: false },
            { name: 'Common Bath', type: 'bathroom', x: 11.0, z: 6.0, width: 2.0, depth: 4.0, confidence: 0.89, source: 'detected', dimensionsEstimated: false },
          ],
          openings: [
            { type: 'door', label: 'Main Entrance', roomName: 'Living', side: 'north', offsetRatio: 0.35, width: 1.0, isEntrance: true, swingDirection: 'inward_right', confidence: 0.96, source: 'detected' },
            { type: 'archway', roomName: 'Living', connectsToRoom: 'Dining', side: 'east', offsetRatio: 0.5, width: 1.6, confidence: 0.9, source: 'detected' },
            { type: 'door', roomName: 'Dining', connectsToRoom: 'Kitchen', side: 'east', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_right', confidence: 0.9, source: 'detected' },
            { type: 'door', roomName: 'Living', connectsToRoom: 'Corridor', side: 'south', offsetRatio: 0.5, width: 1.0, swingDirection: 'inward_right', confidence: 0.92, source: 'detected' },
            { type: 'door', roomName: 'Master Bedroom', connectsToRoom: 'Corridor', side: 'north', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_right', confidence: 0.94, source: 'detected' },
            { type: 'door', roomName: 'Bedroom 2', connectsToRoom: 'Corridor', side: 'north', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_right', confidence: 0.93, source: 'detected' },
            { type: 'door', roomName: 'Bedroom 3', connectsToRoom: 'Corridor', side: 'north', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_left', confidence: 0.91, source: 'detected' },
            { type: 'door', roomName: 'Common Bath', connectsToRoom: 'Corridor', side: 'north', offsetRatio: 0.5, width: 0.85, swingDirection: 'inward_right', confidence: 0.89, source: 'detected' },
            { type: 'window', roomName: 'Living', side: 'west', offsetRatio: 0.5, width: 2.0, confidence: 0.9, source: 'detected' },
            { type: 'window', roomName: 'Master Bedroom', side: 'south', offsetRatio: 0.5, width: 1.6, confidence: 0.9, source: 'detected' },
            { type: 'window', roomName: 'Bedroom 2', side: 'south', offsetRatio: 0.5, width: 1.4, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-p1-multibed',
  );

  const report = validateArchitecture(bldg);
  assert.equal(
    report.errorCount,
    0,
    `Multi-bedroom house should have 0 errors, got: ${JSON.stringify(report.issues.filter((i) => i.severity === 'error'), null, 2)}`,
  );
  assert.equal(report.connectivity?.reachableRoomIds.length, 8);
  assert.equal(report.connectivity?.unreachableRoomIds.length, 0);
  assert.ok(!report.issues.some((i) => i.category === 'duplicate_wall'));
  assert.ok(!report.issues.some((i) => i.category === 'door_alignment'));
  assert.ok(!report.issues.some((i) => i.category === 'circulation'));
});

test('Phase 1 test 3: house with irregular L-shaped room preserves polygon and keeps furniture inside', () => {
  const lLiving = [
    { x: 0, z: 0 },
    { x: 8, z: 0 },
    { x: 8, z: 3.5 },
    { x: 4.2, z: 3.5 },
    { x: 4.2, z: 7.5 },
    { x: 0, z: 7.5 },
  ];
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'L-Shape Plan House',
      architecturalStyle: 'Modern',
      notes: ['6-vertex L-shaped living/dining wrapping bedroom and bath'],
      scaleWarning: 'Dimensions estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            {
              name: 'L-Shaped Living',
              type: 'living_dining',
              x: 0,
              z: 0,
              width: 8,
              depth: 7.5,
              confidence: 0.93,
              source: 'detected',
              boundary: lLiving,
            },
            { name: 'Bedroom', type: 'bedroom', x: 4.2, z: 3.5, width: 3.8, depth: 4.0, confidence: 0.92, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Entrance', roomName: 'L-Shaped Living', side: 'north', offsetRatio: 0.3, width: 1.0, isEntrance: true, swingDirection: 'inward_right', confidence: 0.95, source: 'detected' },
            { type: 'door', roomName: 'L-Shaped Living', connectsToRoom: 'Bedroom', side: 'east', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_right', confidence: 0.9, source: 'detected' },
            { type: 'window', roomName: 'L-Shaped Living', side: 'west', offsetRatio: 0.5, width: 1.8, confidence: 0.9, source: 'detected' },
            { type: 'window', roomName: 'Bedroom', side: 'south', offsetRatio: 0.5, width: 1.5, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-p1-lshape',
  );

  const living = bldg.floors[0].rooms.find((r) => r.name === 'L-Shaped Living');
  assert.ok(living);
  assert.equal(living.boundary.length, 6);
  assert.deepEqual(living.boundary, lLiving);
  assert.equal(living.area, 44.8);

  // Every solid furniture item inside L-Shaped Living must fit inside the true polygon (not the notched-out corner)
  const livingItems = bldg.floors[0].furniture.filter(
    (it) => it.roomId === living.id && it.category !== 'rug',
  );
  for (const item of livingItems) {
    const rad = Math.abs(Math.sin(item.rotation));
    const hw = (Math.abs(Math.cos(item.rotation)) * item.dimensions.width + rad * item.dimensions.depth) * 0.5;
    const hd = (rad * item.dimensions.width + Math.abs(Math.cos(item.rotation)) * item.dimensions.depth) * 0.5;
    assert.ok(
      isRectInsidePolygon(
        item.position.x - hw,
        item.position.x + hw,
        item.position.z - hd,
        item.position.z + hd,
        living.boundary,
        0.02,
      ),
      `Furniture "${item.name}" exceeded L-shaped polygon at (${item.position.x}, ${item.position.z})`,
    );
  }

  const report = validateArchitecture(bldg);
  assert.equal(
    report.errorCount,
    0,
    `L-shape house should have 0 errors, got: ${JSON.stringify(report.issues.filter((i) => i.severity === 'error'), null, 2)}`,
  );
  assert.equal(report.connectivity?.reachableRoomIds.length, 2);
});

test('Phase 1 test 4: two-floor house aligns footprint, staircase core, and connects both floors from ground entrance', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Two-Floor Duplex',
      architecturalStyle: 'Modern',
      notes: ['Two stacked floors sharing 9m x 8m footprint'],
      scaleWarning: 'Estimated proportions.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: true,
          staircasePosition: { x: 6.5, z: 4.5, width: 2.2, length: 3.2 },
          rooms: [
            { name: 'Living Hall', type: 'living', x: 0, z: 0, width: 5.5, depth: 5.0, confidence: 0.94, source: 'detected' },
            { name: 'Kitchen', type: 'kitchen', x: 5.5, z: 0, width: 3.5, depth: 3.6, confidence: 0.92, source: 'detected' },
            { name: 'Stair Lobby', type: 'staircase', x: 5.5, z: 3.6, width: 3.5, depth: 4.4, confidence: 0.9, source: 'detected' },
            { name: 'Ground Bedroom', type: 'bedroom', x: 0, z: 5.0, width: 5.5, depth: 3.0, confidence: 0.91, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Entrance', roomName: 'Living Hall', side: 'north', offsetRatio: 0.5, width: 1.0, isEntrance: true, swingDirection: 'inward_right', confidence: 0.96, source: 'detected' },
            { type: 'door', roomName: 'Living Hall', connectsToRoom: 'Kitchen', side: 'east', offsetRatio: 0.45, width: 0.9, swingDirection: 'inward_right', confidence: 0.9, source: 'detected' },
            { type: 'archway', roomName: 'Living Hall', connectsToRoom: 'Stair Lobby', side: 'east', offsetRatio: 0.5, width: 1.0, confidence: 0.88, source: 'detected' },
            { type: 'door', roomName: 'Living Hall', connectsToRoom: 'Ground Bedroom', side: 'south', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_right', confidence: 0.9, source: 'detected' },
          ],
        },
        {
          name: 'First Floor',
          level: 1,
          hasStaircase: true,
          staircasePosition: { x: 6.5, z: 4.5, width: 2.2, length: 3.2 },
          rooms: [
            { name: 'Master Suite', type: 'bedroom', x: 0, z: 0, width: 5.5, depth: 4.5, confidence: 0.93, source: 'detected' },
            { name: 'Upper Lounge', type: 'lounge', x: 5.5, z: 0, width: 3.5, depth: 3.6, confidence: 0.9, source: 'detected' },
            { name: 'Upper Stair Lobby', type: 'staircase', x: 5.5, z: 3.6, width: 3.5, depth: 4.4, confidence: 0.9, source: 'detected' },
            { name: 'Guest Bedroom', type: 'bedroom', x: 0, z: 4.5, width: 5.5, depth: 3.5, confidence: 0.91, source: 'detected' },
          ],
          openings: [
            { type: 'door', roomName: 'Upper Stair Lobby', connectsToRoom: 'Upper Lounge', side: 'north', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_right', confidence: 0.9, source: 'detected' },
            { type: 'door', roomName: 'Upper Lounge', connectsToRoom: 'Master Suite', side: 'west', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_left', confidence: 0.9, source: 'detected' },
            { type: 'door', roomName: 'Upper Stair Lobby', connectsToRoom: 'Guest Bedroom', side: 'west', offsetRatio: 0.5, width: 0.9, swingDirection: 'inward_right', confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-p1-twofloor',
  );

  const report = validateArchitecture(bldg);
  assert.equal(
    report.errorCount,
    0,
    `Two-floor house should have 0 errors, got: ${JSON.stringify(report.issues.filter((i) => i.severity === 'error'), null, 2)}`,
  );
  assert.equal(bldg.floors.length, 2);
  assert.equal(report.connectivity?.reachableRoomIds.length, 8);
  assert.equal(report.connectivity?.unreachableRoomIds.length, 0);
  assert.ok(!report.issues.some((i) => i.category === 'footprint' && i.severity !== 'info'));
  assert.ok(!report.issues.some((i) => i.category === 'staircase_alignment'));
});

test('Phase 1 negative checks: validator flags missing entrance, unreachable room, cramped room, wall sealing door, furniture blocking swing, misaligned floor, and review door', () => {
  const base = convertAiAnalysisToBuilding(
    {
      buildingType: 'Test House',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: true,
          staircasePosition: { x: 4.5, z: 1.5, width: 1.8, length: 2.5 },
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 5, depth: 4, confidence: 0.9, source: 'detected' },
            { name: 'Cramped Bed', type: 'bedroom', x: 5, z: 0, width: 1.4, depth: 2.0, confidence: 0.85, source: 'detected' },
          ],
          openings: [
            {
              type: 'door',
              roomName: 'Living',
              side: 'north',
              offsetRatio: 0.5,
              width: 0.9,
              isEntrance: false,
              confidence: 0.45,
              source: 'inferred',
              reviewRequired: true,
              reviewReason: 'Faint door arc in scan',
            },
          ],
        },
        {
          name: 'First Floor',
          level: 1,
          hasStaircase: true,
          staircasePosition: { x: 9.0, z: 1.5, width: 1.8, length: 2.5 },
          rooms: [
            { name: 'Shifted Room', type: 'bedroom', x: 6, z: 0, width: 4, depth: 4, confidence: 0.8, source: 'detected' },
          ],
          openings: [],
        },
      ],
    },
    'bldg-p1-neg',
  );

  // Inject perpendicular wall bisecting the door opening midpoint
  const doorOp = base.floors[0].openings[0];
  const doorWall = base.floors[0].walls.find((w) => w.id === doorOp.wallId)!;
  base.floors[0].walls.push({
    id: 'blocking-wall-test',
    floorId: base.floors[0].id,
    start: { x: (doorWall.start.x + doorWall.end.x) * 0.5, z: doorWall.start.z - 0.5 },
    end: { x: (doorWall.start.x + doorWall.end.x) * 0.5, z: doorWall.start.z + 0.5 },
    thickness: 0.15,
    height: 3.0,
    isExternal: false,
    materialId: 'mat-paint-warm-white',
    openingIds: [],
    confidence: 0.8,
    source: 'detected',
  });

  // Inject furniture directly outside Living room polygon AND one blocking door swing
  base.floors[0].furniture.push({
    id: 'outside-furn',
    assetId: 'asset-armchair-modern',
    roomId: base.floors[0].rooms[0].id,
    floorId: base.floors[0].id,
    category: 'armchair',
    name: 'Escaped Chair',
    position: { x: -3, z: -3 },
    rotation: 0,
    dimensions: { width: 0.7, height: 0.8, depth: 0.7 },
    primaryMaterialId: 'mat-walnut',
    source: 'detected',
  });
  base.floors[0].furniture.push({
    id: 'door-block-furn',
    assetId: 'asset-wardrobe-tall',
    roomId: base.floors[0].rooms[0].id,
    floorId: base.floors[0].id,
    category: 'wardrobe',
    name: 'Blocking Cabinet',
    position: {
      x: doorWall.start.x + (doorWall.end.x - doorWall.start.x) * (doorOp.offsetAlongWall / wallLength(doorWall)),
      z: doorWall.start.z + 0.35,
    },
    rotation: 0,
    dimensions: { width: 1.0, height: 2.0, depth: 0.5 },
    primaryMaterialId: 'mat-walnut',
    source: 'detected',
  });

  const report = validateArchitecture(base);
  assert.ok(report.issues.some((i) => i.category === 'connectivity' && /entrance/i.test(i.message)), 'Expected missing entrance error');
  assert.ok(report.issues.some((i) => i.category === 'connectivity' && /unreachable/i.test(i.message)), 'Expected unreachable room error');
  assert.ok(report.issues.some((i) => i.category === 'dimensions' && i.severity === 'error'), 'Expected cramped room dimension error');
  assert.ok(report.issues.some((i) => i.category === 'door_alignment' && i.severity === 'error'), 'Expected wall-blocking-door error');
  assert.ok(report.issues.some((i) => i.category === 'door_alignment' && i.severity === 'warning'), 'Expected review-required door warning');
  assert.ok(report.issues.some((i) => i.category === 'furniture' && i.severity === 'error'), 'Expected furniture-outside-polygon error');
  assert.ok(report.issues.some((i) => i.category === 'circulation' && i.severity === 'error'), 'Expected door-clearance blocked error');
  assert.ok(report.issues.some((i) => i.category === 'footprint' && i.severity === 'error'), 'Expected misaligned floor footprint error');
  assert.ok((report.connectivity?.reviewDoorIds.length ?? 0) >= 1);
});

test('disconnected kitchen reports exact shared wall, neighbor room, and does not misclassify internal door as entrance', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Compact House',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Dimensions estimated proportionally.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living Room', type: 'living', x: 0, z: 0, width: 6, depth: 6.5, confidence: 0.92, source: 'detected', dimensionsEstimated: true },
            { name: 'Kitchen', type: 'kitchen', x: 6, z: 0, width: 4, depth: 6.5, confidence: 0.9, source: 'detected', dimensionsEstimated: true },
          ],
          openings: [
            { type: 'door', label: 'Main Entrance', roomName: 'Living Room', side: 'west', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-unreach-kit',
  );
  const report = validateArchitecture(bldg);
  assert.equal(report.connectivity?.entranceOpeningIds.length, 1);
  assert.equal(report.connectivity?.unreachableRoomIds.length, 1);
  const kitIssue = report.issues.find(
    (i) => i.category === 'connectivity' && i.entityLabel === 'Kitchen',
  );
  assert.ok(kitIssue, 'Expected connectivity error specifically naming Kitchen');
  assert.ok(kitIssue.suggestedWallId, 'Expected suggested shared wall ID on Kitchen issue');
  assert.equal(kitIssue.neighborRoomName, 'Living Room');
  assert.equal(kitIssue.suggestedWallLength, 6.5);
  assert.ok(report.connectivity?.estimatedRoomIds?.length === 2);
});

test('unlabeled kitchen door on shared wall connects kitchen cleanly with real wall cutout', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Compact House',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Dimensions estimated proportionally.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living Room', type: 'living', x: 0, z: 0, width: 6, depth: 6.5, confidence: 0.92, source: 'detected' },
            { name: 'Kitchen', type: 'kitchen', x: 6, z: 0, width: 4, depth: 6.5, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Entry', roomName: 'Living Room', side: 'west', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
            // No connectsToRoom provided — mapper must place it on the shared internal wall
            { type: 'door', roomName: 'Kitchen', side: 'west', offsetRatio: 0.5, width: 0.9, confidence: 0.88, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-kit-connected',
  );
  const floor = bldg.floors[0];
  const kitDoor = floor.openings.find((o) => !o.isEntrance);
  assert.ok(kitDoor);
  const hostWall = floor.walls.find((w) => w.id === kitDoor.wallId)!;
  assert.equal(hostWall.isExternal, false, 'Kitchen door must attach to the shared internal wall');
  const segs = computeWallSegments(hostWall, floor.openings);
  assert.ok(segs.some((s) => s.kind === 'lintel' && Math.abs(s.bottomY - kitDoor.height) < 0.05));
  const report = validateArchitecture(bldg);
  assert.equal(report.errorCount, 0, `Expected 0 errors, got: ${JSON.stringify(report.issues.filter((i) => i.severity === 'error'))}`);
  assert.equal(report.connectivity?.reachableRoomIds.length, 2);
});

test('scale calibration updates room dimensions, clears estimated flag, keeps footprint consistent, and preserves walkable door widths', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Compact House',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living Room', type: 'living', x: 0, z: 0, width: 6, depth: 6.5, confidence: 0.92, source: 'detected', dimensionsEstimated: true },
            { name: 'Kitchen', type: 'kitchen', x: 6, z: 0, width: 4, depth: 6.5, confidence: 0.9, source: 'detected', dimensionsEstimated: true },
          ],
          openings: [
            { type: 'door', label: 'Main Entry', roomName: 'Living Room', side: 'west', offsetRatio: 0.5, width: 0.95, isEntrance: true, confidence: 0.95, source: 'detected' },
            { type: 'door', roomName: 'Kitchen', connectsToRoom: 'Living Room', side: 'west', offsetRatio: 0.5, width: 0.9, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-scale-test',
  );
  // Downscale from 10m x 6.5m to 8m x 5.2m (x0.8) — hinged doors must remain >= 0.75m walkable
  const downscaled = applyScaleCalibration(bldg, 10, 8, 'Overall Building (width)');
  assert.equal(downscaled.calibration.isCalibrated, true);
  assert.equal(downscaled.footprint.width, 8);
  assert.equal(downscaled.footprint.depth, 5.2);
  assert.ok(downscaled.floors[0].rooms.every((r) => r.dimensionsEstimated === false));
  assert.equal(downscaled.floors[0].rooms[0].dimensions?.width, 4.8);
  assert.equal(downscaled.floors[0].rooms[0].dimensions?.depth, 5.2);
  assert.ok(downscaled.floors[0].openings.every((o) => o.type !== 'door' || o.width >= 0.75));
  const rep = validateArchitecture(downscaled);
  assert.equal(rep.connectivity?.estimatedRoomIds?.length, 0);
});

test('validator catches rotated furniture footprint protruding past wall edge and tight walking gaps', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Compact House',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living Room', type: 'living', x: 0, z: 0, width: 6, depth: 5, confidence: 0.92, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Entry', roomName: 'Living Room', side: 'north', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-walk-test',
  );
  const room = bldg.floors[0].rooms[0];
  bldg.floors[0].furniture = [
    {
      id: 'rot-sofa',
      assetId: 'asset-sofa-3seat',
      name: 'Rotated Sofa',
      category: 'sofa',
      roomId: room.id,
      floorId: bldg.floors[0].id,
      position: { x: 0.9, z: 2.5 },
      rotation: Math.PI / 4, // Corner juts outside west wall at x=0
      dimensions: { width: 2.3, height: 0.8, depth: 0.92 },
      primaryMaterialId: 'mat-walnut',
      source: 'detected',
    },
    {
      id: 'tight-wardrobe',
      assetId: 'asset-wardrobe-tall',
      name: 'Blocking Wardrobe',
      category: 'wardrobe',
      roomId: room.id,
      floorId: bldg.floors[0].id,
      position: { x: 2.6, z: 2.5 }, // ~0.22m gap next to rotated sofa -> tight pinch point
      rotation: 0,
      dimensions: { width: 0.9, height: 2.0, depth: 0.6 },
      primaryMaterialId: 'mat-walnut',
      source: 'detected',
    },
  ];
  const rep = validateArchitecture(bldg);
  assert.ok(rep.issues.some((i) => i.category === 'furniture' && /footprint extends past/i.test(i.message)));
  assert.ok(rep.issues.some((i) => i.category === 'circulation' && /tight walking gap/i.test(i.message)));
});

// ──────────────────────────────────────────────────────────────────────────
// RoomPlan-Inspired Native TypeScript Integration Tests (Stages A–D)
// ──────────────────────────────────────────────────────────────────────────

test('Stage A: SAT OBB avoids diagonal AABB false positives and detects exact overlap area', () => {
  // Two parallel 2.0 x 0.6 beams rotated 45 deg separated cleanly across their minor axis
  const a = { center: { x: 2.0, z: 2.0 }, width: 2.0, depth: 0.6, rotation: Math.PI / 4 };
  const b = { center: { x: 2.75, z: 1.25 }, width: 2.0, depth: 0.6, rotation: Math.PI / 4 };
  // Separation along (-sin45, cos45) or (cos45, -sin45): delta = (0.75, -0.75), dist = 1.06m > 0.6m
  assert.equal(obbOverlapSAT(a, b, 0).overlapping, false);
  assert.equal(obbIntersectionArea(a, b), 0);

  // Overlapping axis-aligned boxes: 2x2 at (1,1) and 2x2 at (2,1) -> 1x2 = 2.0 m²
  const c = { center: { x: 1, z: 1 }, width: 2, depth: 2, rotation: 0 };
  const d = { center: { x: 2, z: 1 }, width: 2, depth: 2, rotation: 0 };
  const sat = obbOverlapSAT(c, d, 0);
  assert.equal(sat.overlapping, true);
  assert.ok(Math.abs(sat.penetrationDepth - 1.0) < 1e-4);
  assert.ok(Math.abs(obbIntersectionArea(c, d) - 2.0) < 1e-4);

  // Winding helper ensures positive signed area
  const cwRect = [
    { x: 0, z: 0 },
    { x: 0, z: 4 },
    { x: 4, z: 4 },
    { x: 4, z: 0 },
  ];
  assert.ok(signedPolygonArea(ensureCCW(cwRect)) > 0);
});

test('Stage A: obbInsidePolygon rejects box bridging concave notch of L-shaped room', () => {
  // L-shape occupying x:0..6, z:0..6 minus upper-right notch x:3..6, z:0..3
  const lShape = [
    { x: 0, z: 0 },
    { x: 3, z: 0 },
    { x: 3, z: 3 },
    { x: 6, z: 3 },
    { x: 6, z: 6 },
    { x: 0, z: 6 },
  ];
  // Rotated long bar with center inside lower wing, but crossing upper-right notch boundary
  const bridging = { center: { x: 2.8, z: 3.1 }, width: 4.0, depth: 0.4, rotation: -Math.PI / 6 };
  assert.equal(obbInsidePolygon(bridging, lShape, 0.01), false);

  // Compact sofa cleanly inside lower leg of L-shape
  const safeSofa = { center: { x: 2.5, z: 4.8 }, width: 2.0, depth: 0.9, rotation: 0 };
  assert.equal(obbInsidePolygon(safeSofa, lShape, 0.01), true);
});

test('Stage B: circulation grid bounds resolution cleanly on very large 30m x 20m hall', () => {
  const bigRoom = {
    id: 'big-hall',
    name: 'Grand Hall',
    type: 'living' as const,
    floorId: 'f0',
    boundary: [
      { x: 0, z: 0 },
      { x: 30, z: 0 },
      { x: 30, z: 20 },
      { x: 0, z: 20 },
    ],
    area: 600,
    height: 3.2,
    connectedRooms: [],
    floorMaterialId: 'mat-marble-ivory',
    wallMaterialId: 'mat-paint-ivory-int',
    confidence: 1,
    source: 'confirmed' as const,
  };
  const grid = buildCirculationGrid(bigRoom, []);
  assert.ok(grid !== null);
  assert.ok(grid.cols * grid.rows <= MAX_GRID_CELLS * 1.15, `Unexpectedly large grid: ${grid.cols * grid.rows}`);
  assert.ok(grid.resolution > 0.05 && grid.resolution <= 0.25);
});

test('Scenarios 1–3: single-entrance room, multiple connected rooms, and kitchen connected to hallway', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Hallway Apartment',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Hallway', type: 'corridor', x: 0, z: 0, width: 2.2, depth: 6.0, confidence: 0.95, source: 'detected' },
            { name: 'Living Room', type: 'living', x: 2.2, z: 0, width: 4.5, depth: 6.0, confidence: 0.95, source: 'detected' },
            { name: 'Kitchen', type: 'kitchen', x: -3.2, z: 0, width: 3.2, depth: 3.6, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Entrance', roomName: 'Hallway', side: 'north', offsetRatio: 0.5, width: 0.95, isEntrance: true, confidence: 0.95, source: 'detected' },
            { type: 'door', label: 'Living Door', roomName: 'Hallway', connectsToRoom: 'Living Room', side: 'east', offsetRatio: 0.5, width: 0.9, confidence: 0.95, source: 'detected' },
            { type: 'door', label: 'Kitchen Door', roomName: 'Kitchen', connectsToRoom: 'Hallway', side: 'east', offsetRatio: 0.5, width: 0.9, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-rp-123',
  );
  const rep = validateArchitecture(bldg);
  assert.equal(rep.errorCount, 0, `Expected 0 errors, got: ${JSON.stringify(rep.issues.filter((i) => i.severity === 'error'))}`);
  assert.equal(rep.connectivity?.reachableRoomIds.length, 3);
  assert.equal(rep.connectivity?.unreachableRoomIds.length, 0);
});

test('Scenarios 4–5: validator emits DOOR_SWING_BLOCKED and SAT ITEM_OVERLAP codes', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Single Room',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Bedroom', type: 'bedroom', x: 0, z: 0, width: 5, depth: 4.5, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Entry Door', roomName: 'Bedroom', side: 'west', offsetRatio: 0.5, width: 0.9, isEntrance: true, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-rp-45',
  );
  const floor = bldg.floors[0];
  const room = floor.rooms[0];
  floor.furniture = [
    {
      id: 'swing-blocker',
      assetId: 'asset-wardrobe-sliding',
      name: 'Swing Wardrobe',
      category: 'wardrobe',
      roomId: room.id,
      floorId: floor.id,
      position: { x: 0.65, z: 2.25 },
      rotation: Math.PI / 2,
      dimensions: { width: 1.5, depth: 0.6, height: 2.1 },
      source: 'confirmed',
    },
    {
      id: 'bed-a',
      assetId: 'asset-bed-queen',
      name: 'Bed A',
      category: 'bed',
      roomId: room.id,
      floorId: floor.id,
      position: { x: 3.4, z: 2.2 },
      rotation: 0.3,
      dimensions: { width: 1.6, depth: 2.0, height: 1.0 },
      source: 'confirmed',
    },
    {
      id: 'dresser-overlap',
      assetId: 'asset-dresser',
      name: 'Dresser B',
      category: 'dresser',
      roomId: room.id,
      floorId: floor.id,
      position: { x: 3.7, z: 2.5 },
      rotation: -0.2,
      dimensions: { width: 1.2, depth: 0.6, height: 0.9 },
      source: 'confirmed',
    },
  ];
  const rep = validateArchitecture(bldg);
  assert.ok(rep.issues.some((i) => i.code === 'DOOR_SWING_BLOCKED' && i.severity === 'error'));
  assert.ok(rep.issues.some((i) => i.code === 'ITEM_OVERLAP' && i.severity === 'error'));
});

test('Scenario 6: narrow corridor (< 0.90m) warns and severed through-route (< 0.55m) errors', () => {
  const makeHallway = (blockerWidth: number) => {
    const bldg = convertAiAnalysisToBuilding(
      {
        buildingType: 'Hallway Test',
        architecturalStyle: 'Modern',
        notes: [],
        scaleWarning: 'Estimated.',
        floors: [
          {
            name: 'Ground Floor',
            level: 0,
            hasStaircase: false,
            rooms: [
              { name: 'Hallway', type: 'corridor', x: 0, z: 0, width: 2.0, depth: 6.0, confidence: 0.95, source: 'detected' },
            ],
            openings: [
              { type: 'door', label: 'North Entry', roomName: 'Hallway', side: 'north', offsetRatio: 0.5, width: 0.9, isEntrance: true, confidence: 0.95, source: 'detected' },
              { type: 'door', label: 'South Exit', roomName: 'Hallway', side: 'south', offsetRatio: 0.5, width: 0.9, isEntrance: false, confidence: 0.95, source: 'detected' },
            ],
          },
        ],
      },
      'bldg-rp-6',
    );
    const floor = bldg.floors[0];
    floor.furniture = [
      {
        id: 'hall-sideboard',
        assetId: 'asset-tv-unit',
        name: 'Hallway Sideboard',
        category: 'sideboard',
        roomId: floor.rooms[0].id,
        floorId: floor.id,
        position: { x: blockerWidth * 0.5 + 0.04, z: 3.0 },
        rotation: 0,
        dimensions: { width: blockerWidth, depth: 0.6, height: 0.9 },
        source: 'confirmed',
      },
    ];
    return bldg;
  };

  // Leaves ~0.72m passage (< 0.90m comfort, >= 0.55m body width) -> NARROW_CORRIDOR warning
  const narrowRep = validateArchitecture(makeHallway(1.2));
  assert.ok(narrowRep.issues.some((i) => i.code === 'NARROW_CORRIDOR' && i.severity === 'warning'));
  assert.equal(narrowRep.issues.some((i) => i.code === 'PATH_BLOCKED_THROUGH_ROOM'), false);

  // Leaves ~0.32m passage (< 0.55m body width) -> PATH_BLOCKED_THROUGH_ROOM error
  const blockedRep = validateArchitecture(makeHallway(1.6));
  assert.ok(blockedRep.issues.some((i) => i.code === 'PATH_BLOCKED_THROUGH_ROOM' && i.severity === 'error'));
});

test('Scenarios 7–8: irregular L-shaped boundary check and unreachable room never injects fake door', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'L-Shape Test',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            {
              name: 'Living L',
              type: 'living',
              x: 0,
              z: 0,
              width: 6,
              depth: 6,
              boundary: [
                { x: 0, z: 0 },
                { x: 3, z: 0 },
                { x: 3, z: 3 },
                { x: 6, z: 3 },
                { x: 6, z: 6 },
                { x: 0, z: 6 },
              ],
              confidence: 0.95,
              source: 'detected',
            },
            {
              name: 'Sealed Store',
              type: 'bedroom',
              x: 6,
              z: 3,
              width: 3.5,
              depth: 3,
              confidence: 0.95,
              source: 'detected',
            },
          ],
          openings: [
            { type: 'door', label: 'Main Entrance', roomName: 'Living L', side: 'west', offsetRatio: 0.7, width: 0.95, isEntrance: true, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-rp-78',
  );
  const floor = bldg.floors[0];
  const openCountBefore = floor.openings.length;
  // Place item poking into upper-right notch of L-shaped Living L
  floor.furniture.push({
    id: 'notch-leak',
    assetId: 'asset-coffee-table',
    name: 'Notch Table',
    category: 'coffee_table',
    roomId: floor.rooms[0].id,
    floorId: floor.id,
    position: { x: 2.9, z: 2.0 },
    rotation: 0,
    dimensions: { width: 1.4, depth: 0.8, height: 0.45 },
    source: 'confirmed',
  });
  const rep = validateArchitecture(bldg);
  assert.ok(rep.issues.some((i) => i.code === 'OUT_OF_BOUNDS'));
  assert.ok(rep.issues.some((i) => i.code === 'ROOM_UNREACHABLE' && /Sealed Store/.test(i.message)));

  // Conservative layout repair must NOT invent any fake doors or alter room geometry
  const repaired = repairFloorFurniture(floor);
  assert.equal(repaired.floor.openings.length, openCountBefore);
  assert.equal(repaired.floor.walls.length, floor.walls.length);
  assert.equal(repaired.floor.rooms.length, floor.rooms.length);
});

test('Scenario 9: conservative repair resolves blocked hallway route and preserves locked/valid items', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Repair Test',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Transit Hall', type: 'corridor', x: 0, z: 0, width: 3.4, depth: 6.0, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Front Entry', roomName: 'Transit Hall', side: 'north', offsetRatio: 0.5, width: 0.95, isEntrance: true, confidence: 0.95, source: 'detected' },
            { type: 'door', label: 'Rear Door', roomName: 'Transit Hall', side: 'south', offsetRatio: 0.5, width: 0.95, isEntrance: false, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-rp-9',
  );
  const floor = bldg.floors[0];
  const hall = floor.rooms[0];
  const validLamp = {
    id: 'valid-lamp',
    assetId: 'asset-floor-lamp',
    name: 'Valid Corner Lamp',
    category: 'floor_lamp' as const,
    roomId: hall.id,
    floorId: floor.id,
    position: { x: 0.35, z: 0.45 },
    rotation: 0,
    dimensions: { width: 0.35, depth: 0.35, height: 1.6 },
    source: 'confirmed' as const,
  };
  const blockingConsole = {
    id: 'blocking-console',
    assetId: 'asset-tv-unit',
    name: 'Blocking Console',
    category: 'sideboard' as const,
    roomId: hall.id,
    floorId: floor.id,
    position: { x: 1.7, z: 0.65 }, // Blocks Front Entry swing/clearance directly
    rotation: 0,
    dimensions: { width: 1.2, depth: 0.5, height: 0.85 },
    source: 'confirmed' as const,
  };
  const res = repairRoomLayout(hall, floor, [validLamp, blockingConsole], {
    lockedItemIds: ['valid-lamp'],
  });
  assert.ok(res.movedIds.includes('blocking-console'));
  assert.equal(res.movedIds.includes('valid-lamp'), false);
  const lampAfter = res.items.find((it) => it.id === 'valid-lamp')!;
  assert.equal(lampAfter.position.x, 0.35);
  assert.equal(lampAfter.position.z, 0.45);
  assert.equal(res.items.length, 2); // Never deletes items
  assert.equal(res.remainingConflictIds.length, 0);

  floor.furniture = res.items;
  const circAfter = analyzeRoomCirculation(hall, floor, res.items);
  assert.equal(circAfter.ok, true);
});

// ──────────────────────────────────────────────────────────────────────────
// P1–P7 Audit Upgrade Tests: Helium v4, Dedupe, Rebuild, Builder & Verifier
// ──────────────────────────────────────────────────────────────────────────

test('P1: PROMPT_VERSION isolation and resolveModelChain honor approved Gemini model defaults', () => {
  assert.equal(PROMPT_VERSION, 'v4-strict-topology-helium');
  const prevModel = process.env.GEMINI_MODEL;
  delete process.env.GEMINI_MODEL;
  try {
    const balanced = resolveModelChain('balanced');
    assert.equal(balanced[0].model, 'gemini-helium');
    assert.equal(balanced[0].thinkingLevel, 'high');
    assert.equal(balanced[1].model, 'gemini-3.5-flash-lite');
    assert.equal(balanced[1].thinkingLevel, 'minimal');

    const detailed = resolveModelChain('detailed');
    assert.equal(detailed[0].model, 'gemini-helium');
    assert.equal(detailed[0].thinkingLevel, 'high');
    assert.ok(detailed[0].timeoutMs >= 120_000);

    const fast = resolveModelChain('fast');
    assert.equal(fast[0].model, 'gemini-3.5-flash-lite');
    assert.equal(fast[0].thinkingLevel, 'minimal');
    assert.equal(fast[1].model, 'gemini-helium');
  } finally {
    if (prevModel !== undefined) process.env.GEMINI_MODEL = prevModel;
  }
});

test('P2: deduplicateRoomNames & normalizeAnalysisFloors fix duplicate names and 1-based single floor', () => {
  const norm = normalizeAnalysisFloors([
    {
      name: 'Ground Floor',
      level: 1,
      hasStaircase: false,
      rooms: [],
      openings: [],
    },
  ]);
  assert.equal(norm[0].normalizedLevel, 0);

  const deduped = deduplicateRoomNames([
    { name: 'Bathroom', type: 'bathroom', x: 0, z: 0, width: 2, depth: 2, confidence: 0.9, source: 'detected' },
    { name: 'Bathroom', type: 'bathroom', x: 6, z: 0, width: 2, depth: 2, confidence: 0.9, source: 'detected' },
    { name: 'Living Room', type: 'living', x: 2, z: 0, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
  ]);
  assert.equal(deduped[0].name, 'Bathroom 1');
  assert.equal(deduped[1].name, 'Bathroom 2');
  assert.equal(deduped[2].name, 'Living Room');
  assert.equal(deduped[0].originalName, 'Bathroom');
  assert.equal(deduped[1].originalName, 'Bathroom');
});

test('P2: unplaceable opening emits structured building.unplacedOpenings instead of silent drop', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Test',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            {
              type: 'door',
              roomName: 'Ghost Room',
              connectsToRoom: 'NonExistent Hall',
              side: 'north',
              offsetRatio: 0.5,
              width: 0.9,
              confidence: 0.6,
              source: 'inferred',
            },
          ],
        },
      ],
    },
    'bldg-unplaced-test',
  );
  assert.equal(bldg.unplacedOpenings?.length, 1);
  assert.equal(bldg.unplacedOpenings?.[0].roomName, 'Ghost Room');
});

test('P3: rebuildLegacyBuildingGeometry splits legacy duplicate walls and preserves openings', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Legacy Fix',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 1,
          hasStaircase: false,
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 5, depth: 4, confidence: 0.9, source: 'detected' },
            { name: 'Kitchen', type: 'kitchen', x: 5, z: 0, width: 4, depth: 4, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Entry', roomName: 'Living', side: 'north', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
            { type: 'door', roomName: 'Living', connectsToRoom: 'Kitchen', side: 'east', offsetRatio: 0.5, width: 0.9, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-legacy-src',
  );
  // Simulate legacy single-floor level: 1 and duplicate collinear wall overlap
  bldg.floors[0].level = 1;
  bldg.floors[0].walls.push({
    ...bldg.floors[0].walls[0],
    id: 'legacy-dup-wall',
    openingIds: [],
  });
  const rebuilt = rebuildLegacyBuildingGeometry(bldg, { repairFurniture: true });
  assert.equal(rebuilt.building.floors[0].level, 0);
  assert.equal(rebuilt.reattachedOpenings, 2);
  assert.equal(rebuilt.unplacedOpenings.length, 0);
  const report = validateArchitecture(rebuilt.building);
  assert.ok(!report.issues.some((i) => i.category === 'duplicate_wall'));
});

test('P4: buildingBuilder pure helpers handle exterior normals, corner extensions, balcony edges, and stair cutouts', () => {
  const rooms = [
    {
      id: 'r-main',
      name: 'Bedroom',
      type: 'bedroom' as const,
      floorId: 'f0',
      boundary: [{ x: 0, z: 0 }, { x: 4, z: 0 }, { x: 4, z: 4 }, { x: 0, z: 4 }],
      area: 16,
      height: 3.1,
      connectedRooms: [],
      floorMaterialId: 'mat-wood-oak',
      wallMaterialId: 'mat-paint-warm-white',
      confidence: 1,
      source: 'confirmed' as const,
    },
    {
      id: 'r-balc',
      name: 'Balcony',
      type: 'balcony' as const,
      floorId: 'f0',
      boundary: [{ x: 0, z: 4 }, { x: 4, z: 4 }, { x: 4, z: 5.5 }, { x: 0, z: 5.5 }],
      area: 6,
      height: 3.1,
      connectedRooms: [],
      floorMaterialId: 'mat-stone-slate',
      wallMaterialId: 'mat-paint-warm-white',
      confidence: 1,
      source: 'confirmed' as const,
    },
  ];
  const wallNorth = {
    id: 'w-n',
    floorId: 'f0',
    start: { x: 0, z: 0 },
    end: { x: 4, z: 0 },
    thickness: 0.22,
    height: 3.1,
    isExternal: true,
    materialId: 'mat-plaster',
    openingIds: [],
    confidence: 1,
    source: 'confirmed' as const,
  };
  const wallWest = {
    id: 'w-w',
    floorId: 'f0',
    start: { x: 0, z: 0 },
    end: { x: 0, z: 4 },
    thickness: 0.22,
    height: 3.1,
    isExternal: true,
    materialId: 'mat-plaster',
    openingIds: [],
    confidence: 1,
    source: 'confirmed' as const,
  };
  // Normal for (0,0)->(4,0) is (0,+1) pointing INTO the room, so exterior sign must be -1
  assert.equal(resolveExteriorNormalSign(wallNorth, { offsetAlongWall: 2, width: 1.2 }, rooms), -1);

  const ext = computeWallEndpointExtensions(wallNorth, [wallNorth, wallWest]);
  assert.ok(ext.startExt > 0.08 && ext.startExt <= 0.18);
  assert.equal(ext.endExt, 0);

  // Only 3 of the 4 balcony edges are open; the north edge touching Bedroom must NOT receive a railing
  const openEdges = getOpenBalconyEdges(rooms[1], rooms);
  assert.equal(openEdges.length, 3);

  // Stair hole clipped to bedroom upper slab produces valid 4-point rectangle inside room bounds
  const hole = clipStairHoleToPolygon(
    {
      id: 'st-0',
      floorId: 'f0',
      position: { x: 1, z: 1 },
      width: 2,
      length: 2.4,
      rotation: 0,
      riserHeight: 0.17,
      treadDepth: 0.26,
      stepsCount: 18,
      style: 'straight',
      materialId: 'mat-granite-charcoal',
      railingMaterialId: 'mat-metal-bronze',
      confidence: 1,
      source: 'confirmed',
    },
    rooms[0].boundary,
  );
  assert.ok(hole && hole.length === 4);
});

test('P5: sceneVerifier flags blocking wall cutouts, NaN vertices, and asset load errors in headless Three.js', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Verifier Test',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 5, depth: 4, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Entry', roomName: 'Living', side: 'north', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-verifier-test',
  );
  const floor = bldg.floors[0];
  const door = floor.openings[0];
  const doorWall = floor.walls.find((w) => w.id === door.wallId)!;

  const root = new THREE.Group();
  const fGroup = new THREE.Group();
  fGroup.position.y = 0;
  root.add(fGroup);

  // Add room slab
  const slab = new THREE.Mesh(new THREE.BoxGeometry(5, 0.2, 4), new THREE.MeshBasicMaterial());
  slab.position.set(2.5, -0.1, 2);
  slab.userData = { kind: 'room', roomId: floor.rooms[0].id, floorId: floor.id, label: 'Living' };
  fGroup.add(slab);

  // Add clean non-blocking wall + opening marker
  const opNode = new THREE.Group();
  opNode.userData = { kind: 'opening', openingId: door.id, wallId: doorWall.id, floorId: floor.id };
  fGroup.add(opNode);

  const floorGroups = new Map([[floor.id, fGroup]]);
  const roofGroup = new THREE.Group();
  const built = {
    root,
    floorGroups,
    roofGroup,
    interactables: [],
    center: new THREE.Vector3(2.5, 1.5, 2),
    size: new THREE.Vector3(5, 3, 4),
  };

  // Valid minimal scene has 0 errors
  const cleanRep = verifyBuiltScene(bldg, built, []);
  assert.equal(cleanRep.passed, true);
  assert.equal(cleanRep.errorCount, 0);
  assert.equal(cleanRep.metrics.builtRoomSlabs, 1);
  assert.equal(cleanRep.metrics.builtOpenings, 1);

  // Inject solid wall blocking the opening center + NaN mesh + missing GLB asset error
  const blockingWall = new THREE.Mesh(new THREE.BoxGeometry(5, 3, 0.25), new THREE.MeshBasicMaterial());
  blockingWall.position.set((doorWall.start.x + doorWall.end.x) * 0.5, 1.5, (doorWall.start.z + doorWall.end.z) * 0.5);
  blockingWall.userData = { kind: 'wall', wallId: doorWall.id, floorId: floor.id };
  fGroup.add(blockingWall);

  const badGeo = new THREE.BoxGeometry(1, 1, 1);
  badGeo.getAttribute('position').setX(0, Number.NaN);
  const badMesh = new THREE.Mesh(badGeo, new THREE.MeshBasicMaterial());
  badMesh.name = 'CorruptNaNTest';
  root.add(badMesh);

  const badReport = verifyBuiltScene(bldg, built, ['/api/uploads/missing.glb']);
  assert.equal(badReport.passed, false);
  assert.ok(badReport.issues.some((i) => i.category === 'opening_cutout' && i.severity === 'error'));
  assert.ok(badReport.issues.some((i) => i.category === 'mesh_integrity' && i.severity === 'error'));
  assert.ok(badReport.issues.some((i) => i.category === 'asset_load' && i.severity === 'error'));
});

test('Batch 1: sceneVerifier catches overlapping duplicate walls, missing rooms, fascia blocking stair void, tree clipping, and elongated ratio', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Batch 1 Audit Test',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: true,
          staircasePosition: { x: 1, z: 1, width: 2.4, length: 2.4, style: 'dog_leg', rotationDeg: 0 },
          rooms: [
            { name: 'Hall', type: 'living', x: 0, z: 0, width: 17.5, depth: 5.0, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Door', roomName: 'Hall', side: 'north', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.9, source: 'detected' },
          ],
        },
        {
          name: 'First Floor',
          level: 1,
          hasStaircase: false,
          rooms: [
            { name: 'Upper Hall', type: 'lounge', x: 0, z: 0, width: 17.5, depth: 5.0, confidence: 0.9, source: 'detected' },
          ],
          openings: [],
        },
      ],
    },
    'bldg-batch1-audit',
  );
  const f0 = bldg.floors[0];
  const f1 = bldg.floors[1];
  const door = f0.openings[0];
  const hostWall = f0.walls.find((w) => w.id === door.wallId)!;

  const root = new THREE.Group();
  const fg0 = new THREE.Group();
  fg0.position.y = 0;
  const fg1 = new THREE.Group();
  fg1.position.y = f1.elevation;
  root.add(fg0, fg1);

  // Add ONLY f0 room slab (omit f1 slab to verify missing-room parity warning)
  const slab0 = new THREE.Mesh(new THREE.BoxGeometry(17.5, 0.2, 5.0), new THREE.MeshBasicMaterial());
  slab0.position.set(8.75, -0.1, 2.5);
  slab0.userData = { kind: 'room', roomId: f0.rooms[0].id, floorId: f0.id, label: 'Hall' };
  fg0.add(slab0);

  // Add an OVERLAPPING DIFFERENT wall mesh blocking f0's Main Door
  const dupWall = new THREE.Mesh(new THREE.BoxGeometry(4, 3, 0.25), new THREE.MeshBasicMaterial());
  dupWall.position.set((hostWall.start.x + hostWall.end.x) * 0.5, 1.5, (hostWall.start.z + hostWall.end.z) * 0.5);
  dupWall.userData = { kind: 'wall', wallId: 'other-dup-wall', floorId: f0.id };
  fg0.add(dupWall);

  // Add a solid upper-floor fascia mesh covering the lower-floor stairwell void
  const solidFascia = new THREE.Mesh(new THREE.BoxGeometry(17.8, 0.22, 5.3), new THREE.MeshBasicMaterial());
  solidFascia.position.set(8.75, -0.11, 2.5);
  solidFascia.userData = { kind: 'fascia', floorId: f1.id };
  fg1.add(solidFascia);

  // Add a tree clipping the roof overhang
  const tree = new THREE.Group();
  tree.position.set(0, -0.12, -0.6);
  tree.userData = { kind: 'tree', canopyRadius: 1.3 };
  root.add(tree);

  const built = {
    root,
    floorGroups: new Map([[f0.id, fg0], [f1.id, fg1]]),
    roofGroup: new THREE.Group(),
    interactables: [],
    center: new THREE.Vector3(8.75, 2.5, 2.5),
    size: new THREE.Vector3(17.5, 6, 5),
  };

  const report = verifyBuiltScene(bldg, built, []);
  assert.equal(report.passed, false);
  assert.equal(report.metrics.builtUniqueWalls, 1);
  assert.ok(report.issues.some((i) => i.category === 'opening_cutout' && i.message.includes('other-dup-wall')));
  assert.ok(report.issues.some((i) => i.category === 'stair_clearance' && i.severity === 'error'));
  assert.ok(report.issues.some((i) => i.category === 'parity' && i.message.includes('room')));
  assert.ok(report.issues.some((i) => i.category === 'site_clearance'));
  assert.ok(report.issues.some((i) => i.category === 'scale_proportion'));
});

test('Phase A: structured diagnostics distinguish exact duplicate walls from partial collinear overlaps', () => {
  const exact = classifyWallOverlap(
    { x: 0, z: 0 },
    { x: 4, z: 0 },
    { x: 4, z: 0 }, // reversed endpoints still exact duplicate
    { x: 0, z: 0 },
  );
  assert.equal(exact.kind, 'exact_duplicate');
  assert.equal(exact.overlapLength, 4);
  assert.equal(exact.maxEndpointDelta, 0);

  const partial = classifyWallOverlap(
    { x: 0, z: 0 },
    { x: 5, z: 0 },
    { x: 2, z: 0 },
    { x: 7, z: 0 },
  );
  assert.equal(partial.kind, 'partial_collinear');
  assert.equal(partial.overlapLength, 3);
  assert.ok(partial.maxEndpointDelta > 0.09);

  const bldg = buildSeedTwoFloorBuilding();
  const baseWall = bldg.floors[0].walls[0];
  bldg.floors[0].walls.push({
    ...baseWall,
    id: 'exact-dup-wall',
    start: { ...baseWall.end },
    end: { ...baseWall.start },
  });
  const baseLen = wallLength(baseWall);
  const dx = (baseWall.end.x - baseWall.start.x) / baseLen;
  const dz = (baseWall.end.z - baseWall.start.z) / baseLen;
  bldg.floors[0].walls.push({
    ...baseWall,
    id: 'partial-ov-wall',
    start: { x: baseWall.start.x + dx * 0.5, z: baseWall.start.z + dz * 0.5 },
    end: { x: baseWall.end.x + dx * 0.8, z: baseWall.end.z + dz * 0.8 },
  });

  const beforeWallCount = bldg.floors[0].walls.length;
  const report = validateArchitecture(bldg);
  // Validator must not auto-remove or merge duplicate walls
  assert.equal(bldg.floors[0].walls.length, beforeWallCount);

  const exactIssue = report.issues.find((i) => i.code === 'EXACT_DUPLICATE_WALL');
  assert.ok(exactIssue, 'Expected EXACT_DUPLICATE_WALL code');
  assert.equal(exactIssue.floorId, bldg.floors[0].id);
  assert.deepEqual(exactIssue.entityIds, [baseWall.id, 'exact-dup-wall']);
  assert.ok((exactIssue.measurements?.overlapMeters ?? 0) >= baseLen - 0.05);

  const partialIssue = report.issues.find((i) => i.code === 'COLLINEAR_WALL_OVERLAP');
  assert.ok(partialIssue, 'Expected COLLINEAR_WALL_OVERLAP code');
  assert.equal(partialIssue.floorId, bldg.floors[0].id);
  assert.ok(partialIssue.entityIds?.includes('partial-ov-wall'));
  assert.ok((partialIssue.measurements?.overlapMeters ?? 0) >= 0.35);
});

test('Phase A: room polygon overlap detection handles exact, concave L-shaped, shared-edge, and near-touching boundaries', () => {
  const rectA = [
    { x: 0, z: 0 },
    { x: 4, z: 0 },
    { x: 4, z: 4 },
    { x: 0, z: 4 },
  ];
  const rectTouching = [
    { x: 4, z: 0 },
    { x: 8, z: 0 },
    { x: 8, z: 4 },
    { x: 4, z: 4 },
  ];
  const rectNearGap1cm = [
    { x: 4.01, z: 0 },
    { x: 8, z: 0 },
    { x: 8, z: 4 },
    { x: 4.01, z: 4 },
  ];
  const rectNearGap5cm = [
    { x: 4.05, z: 0 },
    { x: 8, z: 0 },
    { x: 8, z: 4 },
    { x: 4.05, z: 4 },
  ];
  const rectHairline4cm = [
    { x: 3.96, z: 0 },
    { x: 8, z: 0 },
    { x: 8, z: 4 },
    { x: 3.96, z: 4 },
  ];
  const rectOverlap = [
    { x: 3, z: 1 },
    { x: 7, z: 1 },
    { x: 7, z: 3 },
    { x: 3, z: 3 },
  ];
  // L-shaped room whose upper-right notch (x:3..6, z:0..3) fits rectInNotch cleanly without overlapping
  const lShape = [
    { x: 0, z: 0 },
    { x: 3, z: 0 },
    { x: 3, z: 3 },
    { x: 6, z: 3 },
    { x: 6, z: 6 },
    { x: 0, z: 6 },
  ];
  const rectInNotch = [
    { x: 3, z: 0 },
    { x: 6, z: 0 },
    { x: 6, z: 3 },
    { x: 3, z: 3 },
  ];
  const rectCrossingL = [
    { x: 2, z: 1 },
    { x: 5, z: 1 },
    { x: 5, z: 4 },
    { x: 2, z: 4 },
  ];

  assert.equal(computeRoomInteriorOverlapArea(rectA, rectTouching).isMeaningful, false);
  assert.equal(computeRoomInteriorOverlapArea(rectA, rectTouching).areaSqm, 0);
  assert.equal(computeRoomInteriorOverlapArea(rectA, rectNearGap1cm).isMeaningful, false);
  assert.equal(computeRoomInteriorOverlapArea(rectA, rectNearGap5cm).isMeaningful, false);
  assert.equal(computeRoomInteriorOverlapArea(rectA, rectHairline4cm).isMeaningful, false);
  assert.equal(computeRoomInteriorOverlapArea(lShape, rectInNotch).isMeaningful, false);
  assert.equal(computeRoomInteriorOverlapArea(lShape, rectInNotch).areaSqm, 0);

  const ovRect = computeRoomInteriorOverlapArea(rectA, rectOverlap);
  assert.equal(ovRect.isMeaningful, true);
  assert.equal(ovRect.areaSqm, 2);

  // rectCrossingL covers x:2..3, z:1..4 (3 m²) + x:3..5, z:3..4 (2 m²) = 5 m² inside lShape
  const ovConcave = computeRoomInteriorOverlapArea(lShape, rectCrossingL);
  assert.equal(ovConcave.isMeaningful, true);
  assert.equal(ovConcave.areaSqm, 5);

  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Overlap Test',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Room A', type: 'living', x: 0, z: 0, width: 4, depth: 4, confidence: 0.9, source: 'detected' },
            { name: 'Room B', type: 'bedroom', x: 3, z: 1, width: 4, depth: 2, confidence: 0.9, source: 'detected' },
            { name: 'Room C', type: 'kitchen', x: 0, z: 4, width: 4, depth: 3, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main', roomName: 'Room A', side: 'west', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-phase-a-ov',
  );
  const report = validateArchitecture(bldg);
  const ovIssues = report.issues.filter((i) => i.code === 'ROOM_OVERLAP');
  assert.equal(ovIssues.length, 1);
  assert.deepEqual(ovIssues[0].entityIds, ['floor-0-room-0', 'floor-0-room-1']);
  assert.equal(ovIssues[0].measurements?.overlapAreaSqm, 2);
});

test('Phase A: open-plan boundaries and archways keep rooms reachable without inventing fake doors', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Open Plan Test',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 5, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'Kitchen', type: 'kitchen', x: 5, z: 0, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'Dining', type: 'dining', x: 0, z: 4, width: 5, depth: 3.5, confidence: 0.95, source: 'detected' },
            { name: 'Study', type: 'bedroom', x: 5, z: 4, width: 4, depth: 3.5, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Entry', roomName: 'Living', side: 'west', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
            { type: 'archway', roomName: 'Living', connectsToRoom: 'Dining', side: 'south', offsetRatio: 0.5, width: 1.8, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-phase-a-open',
  );

  // Remove the solid interior wall between Living and Kitchen to simulate an open-plan boundary
  const floor = bldg.floors[0];
  const living = floor.rooms.find((r) => r.name === 'Living')!;
  const kitchen = floor.rooms.find((r) => r.name === 'Kitchen')!;
  const dining = floor.rooms.find((r) => r.name === 'Dining')!;
  const study = floor.rooms.find((r) => r.name === 'Study')!;
  const openingCountBefore = floor.openings.length;
  floor.walls = floor.walls.filter((w) => {
    const isLivingKitchenWall =
      Math.abs(w.start.x - 5) < 0.05 &&
      Math.abs(w.end.x - 5) < 0.05 &&
      Math.min(w.start.z, w.end.z) >= -0.05 &&
      Math.max(w.start.z, w.end.z) <= 4.05;
    return !isLivingKitchenWall;
  });

  const boundaries = classifySharedRoomBoundaries(floor);
  const lk = boundaries.find(
    (b) => (b.roomAId === living.id && b.roomBId === kitchen.id) || (b.roomAId === kitchen.id && b.roomBId === living.id),
  );
  const ld = boundaries.find(
    (b) => (b.roomAId === living.id && b.roomBId === dining.id) || (b.roomAId === dining.id && b.roomBId === living.id),
  );
  const ds = boundaries.find(
    (b) => (b.roomAId === dining.id && b.roomBId === study.id) || (b.roomAId === study.id && b.roomBId === dining.id),
  );
  assert.equal(lk?.kind, 'open_boundary');
  assert.ok((lk?.openGapMeters ?? 0) >= 3.9);
  assert.equal(ld?.kind, 'archway_passage');
  assert.equal(ds?.kind, 'solid_wall');

  const snapshotBefore = JSON.stringify(bldg);
  const report = validateArchitecture(bldg);
  // No fake doors invented, input building untouched
  assert.equal(bldg.floors[0].openings.length, openingCountBefore);
  assert.equal(JSON.stringify(bldg), snapshotBefore);

  assert.ok(report.connectivity?.reachableRoomIds.includes(living.id));
  assert.ok(report.connectivity?.reachableRoomIds.includes(kitchen.id));
  assert.ok(report.connectivity?.reachableRoomIds.includes(dining.id));
  assert.ok(report.connectivity?.unreachableRoomIds.includes(study.id));
  assert.ok(report.issues.some((i) => i.code === 'ROOM_UNREACHABLE' && i.roomId === study.id));
});

test('Phase A: validator flags DOOR_BLOCKED_BY_WALL with blocking wall ID and elongated FOOTPRINT_ASPECT_RATIO', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Elongated Test',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Long Hall', type: 'living', x: 0, z: 0, width: 17.5, depth: 5.0, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Front', roomName: 'Long Hall', side: 'north', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-phase-a-ratio',
  );
  const door = bldg.floors[0].openings[0];
  const host = bldg.floors[0].walls.find((w) => w.id === door.wallId)!;
  bldg.floors[0].walls.push({
    ...host,
    id: 'sealing-wall-a',
    openingIds: [],
    isExternal: false,
  });

  const report = validateArchitecture(bldg);
  const blocked = report.issues.find((i) => i.code === 'DOOR_BLOCKED_BY_WALL');
  assert.ok(blocked, 'Expected DOOR_BLOCKED_BY_WALL');
  assert.equal(blocked.floorId, 'floor-0');
  assert.deepEqual(blocked.entityIds, [door.id, 'sealing-wall-a', host.id]);

  const aspect = report.issues.find((i) => i.code === 'FOOTPRINT_ASPECT_RATIO');
  assert.ok(aspect, 'Expected FOOTPRINT_ASPECT_RATIO warning');
  assert.equal(aspect.severity, 'warning');
  assert.equal(aspect.measurements?.aspectRatio, 3.5);
});

test('Phase A: buildAtomicWallsFromRooms does not classify interior walls inside overlapping room polygons as external', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Overlapping Rooms Wall Classification Test',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            // Room A covers [0, 6] x [0, 6]
            { name: 'Living', type: 'living', x: 0, z: 0, width: 6, depth: 6, confidence: 0.9, source: 'detected' },
            // Room B covers [2, 8] x [1, 5], overlapping Room A on [2, 6] x [1, 5]
            { name: 'Bedroom', type: 'bedroom', x: 2, z: 1, width: 6, depth: 4, confidence: 0.9, source: 'detected' },
          ],
          openings: [],
        },
      ],
    },
    'bldg-phase-a-overlap-wall-ext',
  );

  const walls = bldg.floors[0].walls;
  const findSegment = (x0: number, z0: number, x1: number, z1: number) =>
    walls.find((w) => {
      const matchDirect =
        Math.abs(w.start.x - x0) < 0.05 &&
        Math.abs(w.start.z - z0) < 0.05 &&
        Math.abs(w.end.x - x1) < 0.05 &&
        Math.abs(w.end.z - z1) < 0.05;
      const matchRev =
        Math.abs(w.start.x - x1) < 0.05 &&
        Math.abs(w.start.z - z1) < 0.05 &&
        Math.abs(w.end.x - x0) < 0.05 &&
        Math.abs(w.end.z - z0) < 0.05;
      return matchDirect || matchRev;
    });

  // Room A's east wall (x=6, z=0..6) has midpoint (6,3) inside Room B and only adj.length === 1,
  // yet both sides lie inside room polygons -> must be internal (isExternal === false).
  const livingEastInsideBedroom = findSegment(6, 0, 6, 6);
  assert.ok(livingEastInsideBedroom, 'Expected atomic wall segment at x=6, z=0..6');
  assert.equal(livingEastInsideBedroom.isExternal, false);

  // Room B's west (x=2, z=1..5), north (z=1, x=2..8), and south (z=5, x=2..8) segments
  // have midpoints straddling Room A's interior -> must all be internal.
  const bedroomWestInsideLiving = findSegment(2, 1, 2, 5);
  assert.ok(bedroomWestInsideLiving, 'Expected atomic wall segment at x=2, z=1..5');
  assert.equal(bedroomWestInsideLiving.isExternal, false);

  const bedroomNorthInsideLiving = findSegment(2, 1, 8, 1);
  assert.ok(bedroomNorthInsideLiving, 'Expected atomic wall segment at z=1, x=2..8');
  assert.equal(bedroomNorthInsideLiving.isExternal, false);

  const bedroomSouthInsideLiving = findSegment(2, 5, 8, 5);
  assert.ok(bedroomSouthInsideLiving, 'Expected atomic wall segment at z=5, x=2..8');
  assert.equal(bedroomSouthInsideLiving.isExternal, false);

  // Genuine outer perimeter segments remain external.
  const livingNorthOuter = findSegment(0, 0, 6, 0);
  assert.ok(livingNorthOuter, 'Expected outer wall segment at z=0, x=0..6');
  assert.equal(livingNorthOuter.isExternal, true);

  const livingSouthOuter = findSegment(0, 6, 6, 6);
  assert.ok(livingSouthOuter, 'Expected outer wall segment at z=6, x=0..6');
  assert.equal(livingSouthOuter.isExternal, true);

  const livingWestOuter = findSegment(0, 0, 0, 6);
  assert.ok(livingWestOuter, 'Expected outer wall segment at x=0, z=0..6');
  assert.equal(livingWestOuter.isExternal, true);

  const bedroomEastOuter = findSegment(8, 1, 8, 5);
  assert.ok(bedroomEastOuter, 'Expected outer wall segment at x=8, z=1..5');
  assert.equal(bedroomEastOuter.isExternal, true);
});

// ──────────────────────────────────────────────────────────────────────────
// Phase C: Comprehensive Regression Coverage (Gaps Across A–E)
// ──────────────────────────────────────────────────────────────────────────

test('Phase C [A]: wall diagnostics emit MICRO_WALL, UNCONNECTED_WALL, and WALL_INTERSECTION with entityIds and measurements', () => {
  const bldg = buildSeedTwoFloorBuilding();
  const floor = bldg.floors[0];
  floor.walls.push(
    {
      id: 'pc-micro-wall',
      floorId: floor.id,
      start: { x: 20, z: 20 },
      end: { x: 20.04, z: 20 },
      thickness: 0.14,
      height: 3.1,
      isExternal: false,
      materialId: 'mat-paint-ivory-int',
      openingIds: [],
      confidence: 0.5,
      source: 'inferred',
    },
    {
      id: 'pc-cross-a',
      floorId: floor.id,
      start: { x: 22, z: 20 },
      end: { x: 26, z: 24 },
      thickness: 0.14,
      height: 3.1,
      isExternal: false,
      materialId: 'mat-paint-ivory-int',
      openingIds: [],
      confidence: 0.8,
      source: 'inferred',
    },
    {
      id: 'pc-cross-b',
      floorId: floor.id,
      start: { x: 22, z: 24 },
      end: { x: 26, z: 20 },
      thickness: 0.14,
      height: 3.1,
      isExternal: false,
      materialId: 'mat-paint-ivory-int',
      openingIds: [],
      confidence: 0.8,
      source: 'inferred',
    },
  );

  const report = validateArchitecture(bldg);

  const micro = report.issues.find((i) => i.code === 'MICRO_WALL' && i.entityId === 'pc-micro-wall');
  assert.ok(micro, 'Expected MICRO_WALL diagnostic');
  assert.deepEqual(micro.entityIds, ['pc-micro-wall']);
  assert.ok((micro.measurements?.wallLengthMeters ?? 1) < 0.08);

  const unconnected = report.issues.filter((i) => i.code === 'UNCONNECTED_WALL' && i.entityId === 'pc-cross-a');
  assert.equal(unconnected.length, 2, 'Expected both endpoints of pc-cross-a to be flagged unconnected');

  const crossing = report.issues.find(
    (i) => i.code === 'WALL_INTERSECTION' && i.entityIds?.includes('pc-cross-a') && i.entityIds?.includes('pc-cross-b'),
  );
  assert.ok(crossing, 'Expected WALL_INTERSECTION diagnostic');
  assert.equal(crossing.severity, 'warning');
});

test('Phase C [B]: concave L-on-L overlap, CW/CCW winding invariance, and INVALID_ROOM_POLYGON diagnostics', () => {
  // L1 occupies [0,6]x[0,6] minus upper-right notch [3,6]x[0,3]
  const lA = [
    { x: 0, z: 0 },
    { x: 3, z: 0 },
    { x: 3, z: 3 },
    { x: 6, z: 3 },
    { x: 6, z: 6 },
    { x: 0, z: 6 },
  ];
  // L2 occupies [3,9]x[0,6] minus lower-left notch [3,6]x[3,6] -> only touches L1 along shared edges!
  const lBInterlocking = [
    { x: 3, z: 0 },
    { x: 9, z: 0 },
    { x: 9, z: 6 },
    { x: 6, z: 6 },
    { x: 6, z: 3 },
    { x: 3, z: 3 },
  ];
  // Interlocking concave L-shapes share zero interior area regardless of CW/CCW winding
  assert.equal(computeRoomInteriorOverlapArea(lA, lBInterlocking).areaSqm, 0);
  assert.equal(computeRoomInteriorOverlapArea(lA, lBInterlocking).isMeaningful, false);
  assert.equal(computeRoomInteriorOverlapArea([...lA].reverse(), [...lBInterlocking].reverse()).areaSqm, 0);

  // Shifted L2 by -1m in X creates exact overlap: [2,3]x[0,3] (3 m²) + [5,6]x[3,6] (3 m²) = 6 m²
  const lBOverlapping = lBInterlocking.map((p) => ({ x: p.x - 1, z: p.z }));
  const ovCCW = computeRoomInteriorOverlapArea(lA, lBOverlapping);
  const ovCW = computeRoomInteriorOverlapArea([...lA].reverse(), [...lBOverlapping].reverse());
  assert.equal(ovCCW.isMeaningful, true);
  assert.equal(ovCCW.areaSqm, 6);
  assert.equal(ovCW.areaSqm, 6);

  // Degenerate room polygon (< 0.25 m²) emits INVALID_ROOM_POLYGON
  const bldg = buildSeedTwoFloorBuilding();
  bldg.floors[0].rooms.push({
    id: 'pc-degen-room',
    name: 'Degenerate Sliver',
    type: 'other',
    floorId: bldg.floors[0].id,
    boundary: [
      { x: 0, z: 0 },
      { x: 0.2, z: 0 },
      { x: 0.2, z: 0.2 },
    ],
    area: 0.02,
    height: 3.1,
    connectedRooms: [],
    floorMaterialId: 'mat-marble-ivory',
    wallMaterialId: 'mat-paint-ivory-int',
    confidence: 0.4,
    source: 'unknown',
  });
  const report = validateArchitecture(bldg);
  const invalidPoly = report.issues.find((i) => i.code === 'INVALID_ROOM_POLYGON' && i.roomId === 'pc-degen-room');
  assert.ok(invalidPoly, 'Expected INVALID_ROOM_POLYGON diagnostic');
  assert.equal(invalidPoly.severity, 'error');
  assert.equal(invalidPoly.measurements?.vertexCount, 3);
});

test('Phase C [C]: opening diagnostics cover missing wall, out-of-bounds, head height, overlapping openings, and corner clamping', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Opening Regression Test',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 6, depth: 5, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Door', roomName: 'Living', side: 'north', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-pc-openings',
  );
  const floor = bldg.floors[0];
  const hostWall = floor.walls.find((w) => w.id === floor.openings[0].wallId)!;

  floor.openings.push(
    {
      id: 'pc-op-missing-wall',
      floorId: floor.id,
      wallId: 'non-existent-wall',
      type: 'door',
      offsetAlongWall: 1.0,
      width: 0.9,
      height: 2.1,
      sillHeight: 0,
      direction: 'inward_right',
      confidence: 0.8,
      source: 'inferred',
      label: 'Ghost Wall Door',
    },
    {
      id: 'pc-op-oob',
      floorId: floor.id,
      wallId: hostWall.id,
      type: 'window',
      offsetAlongWall: 0.1,
      width: 1.2,
      height: 1.2,
      sillHeight: 0.9,
      direction: 'fixed',
      confidence: 0.8,
      source: 'inferred',
      label: 'Corner Window',
    },
    {
      id: 'pc-op-head-high',
      floorId: floor.id,
      wallId: hostWall.id,
      type: 'window',
      offsetAlongWall: 3.1, // overlaps Main Door (center 3.0, width 1.0) and exceeds ceiling height
      width: 0.8,
      height: 2.4,
      sillHeight: 1.0,
      direction: 'fixed',
      confidence: 0.8,
      source: 'inferred',
      label: 'Too-Tall Window',
    },
  );

  // Corner-adjacent opening clamping in computeWallSegments must yield valid positive pieces without NaNs
  const segs = computeWallSegments(hostWall, [floor.openings.find((o) => o.id === 'pc-op-oob')!]);
  assert.ok(segs.length > 0);
  for (const s of segs) {
    assert.ok(Number.isFinite(s.startOffset) && Number.isFinite(s.endOffset));
    assert.ok(s.endOffset > s.startOffset);
    assert.ok(s.topY > s.bottomY);
  }

  const report = validateArchitecture(bldg);
  assert.ok(report.issues.some((i) => i.code === 'OPENING_MISSING_WALL' && i.entityId === 'pc-op-missing-wall'));
  assert.ok(report.issues.some((i) => i.code === 'OPENING_OUT_OF_BOUNDS' && i.entityId === 'pc-op-oob'));
  assert.ok(report.issues.some((i) => i.code === 'OPENING_HEAD_HEIGHT_EXCEEDED' && i.entityId === 'pc-op-head-high'));
  assert.ok(report.issues.some((i) => i.code === 'OVERLAPPING_OPENINGS' && i.entityIds?.includes('pc-op-head-high')));
});

test('Phase C [D]: multi-floor diagnostics emit staircase size mismatch, missing paired level, misalignment, and floor misalignment', () => {
  const bldg = buildSeedTwoFloorBuilding();
  // Case 1: staircase size mismatch
  bldg.floors[1].staircases[0] = {
    ...bldg.floors[1].staircases[0],
    width: bldg.floors[0].staircases[0].width + 0.6,
  };
  let report = validateArchitecture(bldg);
  const sizeIssue = report.issues.find((i) => i.code === 'STAIRCASE_SIZE_MISMATCH');
  assert.ok(sizeIssue, 'Expected STAIRCASE_SIZE_MISMATCH');
  assert.ok((sizeIssue.measurements?.sizeDeltaMeters ?? 0) >= 0.59);

  // Case 2: misaligned staircase & misaligned upper floor footprint
  bldg.floors[1].staircases[0] = {
    ...bldg.floors[0].staircases[0],
    id: 'ff-stair-shifted',
    position: { x: bldg.floors[0].staircases[0].position.x + 1.2, z: bldg.floors[0].staircases[0].position.z },
  };
  bldg.floors[1].rooms = bldg.floors[1].rooms.map((r) => ({
    ...r,
    boundary: r.boundary.map((p) => ({ x: p.x + 2.8, z: p.z })),
  }));
  report = validateArchitecture(bldg);
  assert.ok(report.issues.some((i) => i.code === 'STAIRCASE_MISALIGNED'));
  const floorMisalign = report.issues.find((i) => i.code === 'FLOOR_MISALIGNMENT');
  assert.ok(floorMisalign, 'Expected FLOOR_MISALIGNMENT');
  assert.equal(floorMisalign.severity, 'error');
  assert.ok((floorMisalign.measurements?.shiftXMeters ?? 0) >= 2.5);

  // Case 3: missing paired staircase on upper floor
  bldg.floors[1].staircases = [];
  report = validateArchitecture(bldg);
  assert.ok(report.issues.some((i) => i.code === 'STAIRCASE_MISSING_PAIRED_LEVEL'));
});

test('Phase C [E]: saved projects in data/projects.json load, enrich, and validate read-only without mutation', () => {
  const filePath = 'data/projects.json';
  const before = fs.readFileSync(filePath, 'utf8');
  const projects = JSON.parse(before) as Array<{ id: string; name: string; building: ReturnType<typeof buildSeedTwoFloorBuilding> }>;
  const ids = projects.map((p) => p.id);
  assert.ok(ids.includes('proj-90dce90f'));
  assert.ok(ids.includes('proj-a419ac1c'));
  assert.ok(ids.includes('alteria-test-001'));

  for (const proj of projects) {
    const snap = JSON.stringify(proj.building);
    const enriched = enrichBuildingRelationships(proj.building);
    assert.equal(JSON.stringify(proj.building), snap, `enrichBuildingRelationships must not mutate ${proj.id}`);
    assert.ok(enriched.floors.length >= 1);

    const report = validateArchitecture(proj.building);
    assert.equal(JSON.stringify(proj.building), snap, `validateArchitecture must not mutate ${proj.id}`);
    assert.equal(report.errorCount + report.warningCount + report.infoCount, report.issues.length);
    for (const iss of report.issues) {
      assert.ok(iss.id && iss.severity && iss.category && iss.message && iss.suggestion);
    }
  }

  const after = fs.readFileSync(filePath, 'utf8');
  assert.equal(after, before, 'data/projects.json must remain byte-for-byte unchanged');
});

test('Phase C [Reuse]: enrichBuildingRelationships derives room connectivity from classifySharedRoomBoundaries accurately', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Boundary Reuse Check',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Foyer', type: 'foyer', x: 0, z: 0, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'Lounge', type: 'living', x: 4, z: 0, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'Bath', type: 'bathroom', x: 0, z: 4, width: 4, depth: 3, confidence: 0.95, source: 'detected' },
            { name: 'Store', type: 'utility', x: 4, z: 4, width: 4, depth: 3, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Entry', roomName: 'Foyer', side: 'west', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
            { type: 'archway', roomName: 'Foyer', connectsToRoom: 'Lounge', side: 'east', offsetRatio: 0.5, width: 1.6, confidence: 0.95, source: 'detected' },
            { type: 'door', roomName: 'Foyer', connectsToRoom: 'Bath', side: 'south', offsetRatio: 0.5, width: 0.85, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-pc-boundary-reuse',
  );
  const floor = bldg.floors[0];
  // Open up Lounge <-> Store boundary by removing the dividing wall segment
  floor.walls = floor.walls.filter(
    (w) => !(Math.abs(w.start.z - 4) < 0.05 && Math.abs(w.end.z - 4) < 0.05 && Math.min(w.start.x, w.end.x) >= 3.95),
  );
  const enriched = enrichBuildingRelationships(bldg);
  const ef = enriched.floors[0];
  const byName = (n: string) => ef.rooms.find((r) => r.name === n)!;

  assert.ok(byName('Foyer').connectedRooms.includes(byName('Lounge').id), 'archway_passage connects Foyer <-> Lounge');
  assert.ok(byName('Foyer').connectedRooms.includes(byName('Bath').id), 'door_passage connects Foyer <-> Bath');
  assert.ok(byName('Lounge').connectedRooms.includes(byName('Store').id), 'open_boundary connects Lounge <-> Store');
  assert.ok(!byName('Bath').connectedRooms.includes(byName('Store').id), 'solid_wall must keep Bath and Store disconnected');
});

// ──────────────────────────────────────────────────────────────────────────
// Phase B: AI Extraction & Canonical Conversion Improvements
// ──────────────────────────────────────────────────────────────────────────

test('Phase B: sanitizeRoomBoundary strips duplicate/closing/non-finite vertices and preserves concave L-shape corners', () => {
  const dirtyL = [
    { x: 0, z: 0 },
    { x: 0.005, z: 0.005 }, // near-duplicate sequential
    { x: Number.NaN, z: 2 }, // non-finite
    { x: 6, z: 0 },
    { x: 6, z: 3 },
    { x: 3, z: 3 }, // concave inner corner
    { x: 3, z: 6 },
    { x: 0, z: 6 },
    { x: 0, z: 0.004 }, // closing duplicate
  ];
  const clean = sanitizeRoomBoundary(dirtyL);
  assert.equal(clean.length, 6, 'Expected 6 unique L-shape vertices');
  assert.deepEqual(clean, [
    { x: 0, z: 0 },
    { x: 6, z: 0 },
    { x: 6, z: 3 },
    { x: 3, z: 3 },
    { x: 3, z: 6 },
    { x: 0, z: 6 },
  ]);
  // Concave polygon area = 6*3 + 3*3 = 27 m²
  assert.ok(Math.abs(computePolygonArea(clean) - 27) < 1e-6);

  // Too few valid vertices returns []
  assert.deepEqual(sanitizeRoomBoundary([{ x: 0, z: 0 }, { x: 1, z: 0 }]), []);
});

test('Phase B: opening wall scoring prefers shared walls and penalizes mismatched compass side when connectsToRoom is omitted', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Shared Wall Scoring Check',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Hall', type: 'corridor', x: 0, z: 0, width: 4, depth: 3, confidence: 0.9, source: 'detected' },
            { name: 'Study', type: 'other', x: 4, z: 0, width: 4, depth: 3, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            // Intentionally omit connectsToRoom; side='east' on Hall MUST land on shared wall x=4, not exterior x=0/z=0/z=3
            { type: 'door', label: 'Hall-Study Door', roomName: 'Hall', side: 'east', offsetRatio: 0.5, width: 0.9, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-pb-shared-wall-score',
  );
  const floor = bldg.floors[0];
  const door = floor.openings.find((o) => o.label === 'Hall-Study Door');
  assert.ok(door, 'Expected Hall-Study Door opening');
  const hostWall = floor.walls.find((w) => w.id === door.wallId);
  assert.ok(hostWall, 'Expected host wall for door');
  assert.ok(Math.abs(hostWall.start.x - 4) < 0.05 && Math.abs(hostWall.end.x - 4) < 0.05, 'Door must bind to shared wall at x=4');
  assert.equal(hostWall.isExternal, false, 'Shared interior door must sit on an internal wall');
});

test('Phase B: ground-floor fallback promotes one exterior door to isEntrance with reviewRequired without inventing doors', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Entrance Fallback Check',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 5, depth: 4, confidence: 0.9, source: 'detected' },
            { name: 'Kitchen', type: 'kitchen', x: 5, z: 0, width: 4, depth: 4, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            // Omit both isEntrance and "front/main/entry" keywords so the fallback path executes
            { type: 'door', label: 'Living Exterior Door', roomName: 'Living', connectsToRoom: 'exterior', side: 'south', offsetRatio: 0.5, width: 1.0, confidence: 0.9, source: 'detected' },
            { type: 'door', label: 'Side Service', roomName: 'Kitchen', side: 'east', offsetRatio: 0.5, width: 0.85, confidence: 0.8, source: 'detected' },
            { type: 'door', label: 'Living-Kitchen', roomName: 'Living', connectsToRoom: 'Kitchen', side: 'east', offsetRatio: 0.5, width: 0.9, confidence: 0.9, source: 'detected' },
            { type: 'window', label: 'Entry Closet Window', roomName: 'Living', side: 'west', offsetRatio: 0.3, width: 0.9, confidence: 0.8, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-pb-entrance-fallback',
  );
  const floor = bldg.floors[0];
  assert.equal(floor.openings.length, 4, 'Must not invent extra openings');
  const closetWin = floor.openings.find((o) => o.label === 'Entry Closet Window')!;
  assert.equal(closetWin.isEntrance, false, 'Window labeled Entry Closet Window must not be tagged as an entrance');
  const entrances = floor.openings.filter((o) => o.isEntrance);
  assert.equal(entrances.length, 1, 'Exactly one exterior door should be promoted to entrance');
  assert.equal(entrances[0].label, 'Living Exterior Door', 'Living-room exterior door should be chosen over kitchen side door');
  assert.equal(entrances[0].reviewRequired, true, 'Promoted entrance must be flagged reviewRequired');
});

test('Phase B: elongated footprint (>2.6:1) appends aspect-ratio caution to calibration.warningMessage without mutating room geometry', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Elongated Footprint Check',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'No explicit scale bar detected.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Bay 1', type: 'living', x: 0, z: 0, width: 7, depth: 2.5, confidence: 0.9, source: 'detected' },
            { name: 'Bay 2', type: 'bedroom', x: 7, z: 0, width: 7, depth: 2.5, confidence: 0.9, source: 'detected' },
            { name: 'Bay 3', type: 'kitchen', x: 14, z: 0, width: 3.5, depth: 2.5, confidence: 0.9, source: 'detected' },
          ],
          openings: [],
        },
      ],
    },
    'bldg-pb-aspect-warning',
  );
  const floor = bldg.floors[0];
  assert.ok(bldg.calibration.warningMessage, 'Expected calibration.warningMessage');
  assert.match(bldg.calibration.warningMessage, /elongated/i);
  assert.match(bldg.calibration.warningMessage, /7\.00:1/);
  // Room dimensions must remain untouched (no automatic rescaling/repair)
  const bay1 = floor.rooms.find((r) => r.name === 'Bay 1')!;
  const bay3 = floor.rooms.find((r) => r.name === 'Bay 3')!;
  assert.equal(bay1.dimensions?.width, 7);
  assert.equal(bay1.dimensions?.depth, 2.5);
  assert.equal(bay3.dimensions?.width, 3.5);
});

test('Phase B: autoFurnishFloor keeps staircase landing clear and contextually furnishes Study rooms (type: other)', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Stair & Study Furnish Check',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: true,
          rooms: [
            { name: 'Study', type: 'other', x: 0, z: 0, width: 3.8, depth: 3.6, confidence: 0.9, source: 'detected' },
            { name: 'Stair Hall', type: 'corridor', x: 3.8, z: 0, width: 4.0, depth: 4.0, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Entry', roomName: 'Stair Hall', side: 'south', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.9, source: 'detected' },
            { type: 'door', label: 'Study Door', roomName: 'Study', connectsToRoom: 'Stair Hall', side: 'east', offsetRatio: 0.5, width: 0.9, confidence: 0.9, source: 'detected' },
            { type: 'window', label: 'Study Win', roomName: 'Study', side: 'west', offsetRatio: 0.5, width: 1.4, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-pb-furnish-stair-study',
  );
  const floor = bldg.floors[0];
  // Place a staircase directly inside Stair Hall
  floor.staircases = [
    {
      id: 'stair-pb-1',
      floorId: floor.id,
      position: { x: 4.5, z: 0.8 },
      width: 1.2,
      length: 2.6,
      rotation: 0,
      riserHeight: 0.175,
      treadDepth: 0.28,
      stepsCount: 14,
      style: 'straight',
      materialId: 'mat-wood-oak',
      railingMaterialId: 'mat-metal-black',
      confidence: 0.9,
      source: 'detected',
    },
  ];
  const furnished = autoFurnishFloor(floor);
  const studyRoom = floor.rooms.find((r) => r.name === 'Study')!;
  const studyItems = furnished.filter((f) => f.roomId === studyRoom.id);
  assert.ok(studyItems.some((f) => f.assetId === 'asset-desk'), 'Study (type: other) should receive a desk');
  assert.ok(studyItems.some((f) => f.assetId === 'asset-floor-lamp'), 'Sufficiently large Study should also receive a floor lamp');

  // Verify no furnished item encroaches on the staircase footprint + 0.35m landing pad
  const pad = 0.35;
  const s = floor.staircases[0];
  for (const item of furnished) {
    const hw = 0.3;
    const hd = 0.3;
    const overlaps =
      item.position.x + hw > s.position.x - pad &&
      item.position.x - hw < s.position.x + s.width + pad &&
      item.position.z + hd > s.position.z - pad &&
      item.position.z - hd < s.position.z + s.length + pad;
    assert.equal(overlaps, false, `Furniture ${item.assetId} must not overlap staircase clearance zone`);
  }
});

// ──────────────────────────────────────────────────────────────────────────
// Geometry-First Hardening: Walls, Doors & Staircases
// ──────────────────────────────────────────────────────────────────────────

test('Geometry-First: getStairWorldBounds matches Three.js Y-up rotation exactly across 0°, 90°, 180°, and 45°', () => {
  const baseStair = {
    id: 'st-rot',
    floorId: 'f0',
    position: { x: 4, z: 3 },
    width: 2,
    length: 3,
    rotation: 0,
    riserHeight: 0.17,
    treadDepth: 0.25,
    stepsCount: 16,
    style: 'dog_leg' as const,
    materialId: 'mat-granite-charcoal',
    railingMaterialId: 'mat-metal-bronze',
    confidence: 1,
    source: 'confirmed' as const,
  };

  for (const angle of [0, Math.PI / 2, Math.PI, Math.PI / 4, -Math.PI / 3]) {
    const st = { ...baseStair, rotation: angle };
    const b = getStairWorldBounds(st);
    const group = new THREE.Group();
    group.position.set(st.position.x, 0, st.position.z);
    group.rotation.y = angle;
    group.updateMatrixWorld(true);
    const pts = [
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(st.width, 0, 0),
      new THREE.Vector3(st.width, 0, st.length),
      new THREE.Vector3(0, 0, st.length),
    ].map((p) => p.applyMatrix4(group.matrixWorld));

    const expMinX = Math.min(...pts.map((p) => p.x));
    const expMaxX = Math.max(...pts.map((p) => p.x));
    const expMinZ = Math.min(...pts.map((p) => p.z));
    const expMaxZ = Math.max(...pts.map((p) => p.z));

    assert.ok(Math.abs(b.minX - expMinX) < 1e-4, `minX mismatch at ${angle}`);
    assert.ok(Math.abs(b.maxX - expMaxX) < 1e-4, `maxX mismatch at ${angle}`);
    assert.ok(Math.abs(b.minZ - expMinZ) < 1e-4, `minZ mismatch at ${angle}`);
    assert.ok(Math.abs(b.maxZ - expMaxZ) < 1e-4, `maxZ mismatch at ${angle}`);
  }
});

test('Geometry-First: computeWallEndpointExtensions assigns single owner at L-corners to eliminate coplanar Z-fighting', () => {
  const horiz = {
    id: 'w-horiz',
    floorId: 'f0',
    start: { x: 0, z: 0 },
    end: { x: 5, z: 0 },
    thickness: 0.22,
    height: 3.1,
    isExternal: true,
    materialId: 'mat-plaster',
    openingIds: [],
    confidence: 1,
    source: 'confirmed' as const,
  };
  const vert = {
    id: 'w-vert',
    floorId: 'f0',
    start: { x: 0, z: 0 },
    end: { x: 0, z: 4 },
    thickness: 0.22,
    height: 3.1,
    isExternal: true,
    materialId: 'mat-plaster',
    openingIds: [],
    confidence: 1,
    source: 'confirmed' as const,
  };

  const extH = computeWallEndpointExtensions(horiz, [horiz, vert]);
  const extV = computeWallEndpointExtensions(vert, [horiz, vert]);

  assert.ok(extH.startExt > 0.08 && extH.startExt <= 0.18, 'Horizontal wall owns L-corner extension');
  assert.equal(extH.endExt, 0);
  assert.equal(extV.startExt, 0, 'Vertical wall must stop flush to prevent coplanar corner Z-fighting');
  assert.equal(extV.endExt, 0);
});

test('Geometry-First: clampOpeningOffset and computeWallSegments keep wide openings centered inside short walls', () => {
  const wall = {
    id: 'w-short',
    floorId: 'f0',
    start: { x: 0, z: 0 },
    end: { x: 1.0, z: 0 },
    thickness: 0.14,
    height: 3.0,
    isExternal: false,
    materialId: 'mat-plaster',
    openingIds: ['op-wide'],
    confidence: 1,
    source: 'confirmed' as const,
  };
  assert.equal(clampOpeningOffset(1.0, 1.2, 0.1), 0.5, 'Opening wider than wall must center cleanly at length/2');
  const segs = computeWallSegments(wall, [
    {
      id: 'op-wide',
      floorId: 'f0',
      wallId: 'w-short',
      type: 'door',
      offsetAlongWall: 0.1,
      width: 1.2,
      height: 2.1,
      sillHeight: 0,
      direction: 'inward_left',
      confidence: 1,
      source: 'confirmed',
    },
  ]);
  for (const s of segs) {
    assert.ok(s.startOffset >= 0 && s.endOffset <= 1.0 + 1e-6, 'Segments must stay inside [0, wallLen]');
    assert.ok(s.endOffset > s.startOffset, 'Segment length must be positive');
  }
  assert.ok(segs.some((s) => s.kind === 'lintel'), 'Expected lintel above wide door');
});

test('Geometry-First: autoFurnishFloor keeps rotated staircase footprint clear using exact Three.js Y-up bounds', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'Rotated Stair Clearance Check',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: true,
          rooms: [
            { name: 'Lounge', type: 'living', x: 0, z: 0, width: 7.0, depth: 6.0, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Entry', roomName: 'Lounge', side: 'south', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-gf-rotated-stair',
  );
  const floor = bldg.floors[0];
  const st = {
    id: 'st-rot-90',
    floorId: floor.id,
    position: { x: 2.0, z: 3.5 },
    width: 1.8,
    length: 2.8,
    // rotation = +PI/2 maps local (0..1.8, 0..2.8) to world X:[2.0..4.8], Z:[1.7..3.5]
    rotation: Math.PI / 2,
    riserHeight: 0.175,
    treadDepth: 0.25,
    stepsCount: 16,
    style: 'dog_leg' as const,
    materialId: 'mat-granite-charcoal',
    railingMaterialId: 'mat-metal-bronze',
    confidence: 0.9,
    source: 'detected' as const,
  };
  floor.staircases = [st];
  const sb = getStairWorldBounds(st);
  const furnished = autoFurnishFloor(floor);
  const pad = 0.35;
  for (const item of furnished) {
    const overlaps =
      item.position.x + 0.25 > sb.minX - pad &&
      item.position.x - 0.25 < sb.maxX + pad &&
      item.position.z + 0.25 > sb.minZ - pad &&
      item.position.z - 0.25 < sb.maxZ + pad;
    assert.equal(overlaps, false, `Furniture ${item.assetId} must not overlap rotated staircase bounds`);
  }
});

test('Geometry-First: rebuildLegacyBuildingGeometry preserves unique wall IDs, all 16 Plan B doors, exact wall lines on Plan A, and Test001 connectivity without mutating saved data', () => {
  const filePath = 'data/projects.json';
  const beforeRaw = fs.readFileSync(filePath, 'utf8');
  const projects = JSON.parse(beforeRaw) as Array<{ id: string; building: ReturnType<typeof buildSeedTwoFloorBuilding> }>;

  for (const proj of projects) {
    const snap = JSON.stringify(proj.building);
    const res = rebuildLegacyBuildingGeometry(proj.building, { repairFurniture: false });
    assert.equal(JSON.stringify(proj.building), snap, `${proj.id} source must not be mutated`);
    assert.equal(res.unplacedOpenings.length, 0, `${proj.id} must not drop any opening`);

    // Unique wall IDs per floor
    for (const floor of res.building.floors) {
      const seen = new Set<string>();
      for (const w of floor.walls) {
        assert.equal(seen.has(w.id), false, `${proj.id}/${floor.id} produced duplicate wall ID "${w.id}"`);
        seen.add(w.id);
      }
    }

    // Every opening stays parallel and collinear with its original host wall
    for (let fi = 0; fi < proj.building.floors.length; fi++) {
      const fOld = proj.building.floors[fi];
      const fNew = res.building.floors[fi];
      assert.equal(fNew.openings.length, fOld.openings.length, `${proj.id}/${fOld.id} opening count changed`);
      for (const opOld of fOld.openings) {
        const opNew = fNew.openings.find((o) => o.id === opOld.id);
        assert.ok(opNew, `${proj.id} dropped opening ${opOld.id}`);
        const wOld = fOld.walls.find((w) => w.id === opOld.wallId)!;
        const wNew = fNew.walls.find((w) => w.id === opNew.wallId)!;
        assert.ok(wNew, `${proj.id} opening ${opOld.id} points to missing wall ${opNew.wallId}`);
        const aOld = Math.atan2(wOld.end.z - wOld.start.z, wOld.end.x - wOld.start.x);
        const aNew = Math.atan2(wNew.end.z - wNew.start.z, wNew.end.x - wNew.start.x);
        const par = Math.abs(Math.cos(aOld) * Math.cos(aNew) + Math.sin(aOld) * Math.sin(aNew));
        const perp = Math.abs((wNew.start.x - wOld.start.x) * -Math.sin(aOld) + (wNew.start.z - wOld.start.z) * Math.cos(aOld));
        assert.ok(par >= 0.99 && perp <= 0.25, `${proj.id} opening ${opOld.id} drifted off original wall line (par=${par}, perp=${perp})`);
      }
    }

    const rep = validateArchitecture(res.building);
    assert.equal(rep.issues.filter((i) => i.code === 'COLLINEAR_WALL_OVERLAP').length, 0, `${proj.id} must clear collinear overlaps`);
    assert.equal(rep.issues.filter((i) => i.code === 'DOOR_BLOCKED_BY_WALL').length, 0, `${proj.id} must clear wall-blocked doors`);

    if (proj.id === 'proj-90dce90f') {
      assert.equal(res.building.floors[0].openings.length, 16, 'Plan B must retain all 16 openings including floor-0-op-11');
      assert.ok(res.building.floors[0].openings.some((o) => o.id === 'floor-0-op-11'));
      assert.equal(rep.issues.filter((i) => i.code === 'ROOM_UNREACHABLE').length, 0, 'Plan B must remain fully reachable');
    } else if (proj.id === 'proj-a419ac1c') {
      assert.equal(res.building.floors[0].openings.length, 6, 'Plan A must retain all 6 openings');
      assert.equal(rep.issues.filter((i) => i.code === 'ROOM_UNREACHABLE').length, 1, 'Plan A must honestly report missing Kitchen archway');
    } else if (proj.id === 'alteria-test-001') {
      const oldWalls = proj.building.floors.reduce((s, f) => s + f.walls.length, 0);
      const newWalls = res.building.floors.reduce((s, f) => s + f.walls.length, 0);
      assert.equal(newWalls, oldWalls, 'Test001 must not double clean non-overlapping walls');
      assert.equal(rep.issues.filter((i) => i.code === 'ROOM_UNREACHABLE').length, 0, 'Test001 must retain full room connectivity');
    }
  }

  assert.equal(fs.readFileSync(filePath, 'utf8'), beforeRaw, 'data/projects.json must remain byte-for-byte unchanged');
});

// ──────────────────────────────────────────────────────────────────────────
// Phase D.4: Structural Integrity Hardening
// ──────────────────────────────────────────────────────────────────────────

test('Phase D.4 [Task 1]: rebuildLegacyBuildingGeometry classifies shared interior walls as isExternal=false while preserving exterior, semi-open, and ambiguous walls', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'D.4 Wall Classification Check',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            // Living [0..5] x [0..4], Dining [5..10] x [0..4], Balcony [0..5] x [4..6]
            { name: 'Living', type: 'living', x: 0, z: 0, width: 5, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'Dining', type: 'dining', x: 5, z: 0, width: 5, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'Balcony', type: 'balcony', x: 0, z: 4, width: 5, depth: 2, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Entry', roomName: 'Living', side: 'north', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
            { type: 'door', label: 'Living to Dining', roomName: 'Living', connectsToRoom: 'Dining', side: 'east', offsetRatio: 0.5, width: 0.9, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-d4-wall-class',
  );

  const floor = bldg.floors[0];
  // Simulate legacy overlapping collinear walls at x=5 (interior shared) and z=4 (facing semi-open balcony),
  // both carrying stale isExternal: true flags.
  const sharedIdx = floor.walls.findIndex(
    (w) => Math.abs(w.start.x - 5) < 0.05 && Math.abs(w.end.x - 5) < 0.05 && Math.min(w.start.z, w.end.z) < 0.1 && Math.max(w.start.z, w.end.z) > 3.9,
  );
  assert.ok(sharedIdx >= 0, 'Expected shared wall between Living and Dining');
  const sharedWall = floor.walls[sharedIdx];
  sharedWall.isExternal = true;
  floor.walls.push({
    ...sharedWall,
    id: 'legacy-dup-shared-ext',
    isExternal: true,
    openingIds: [],
  });

  const balconyWallIdx = floor.walls.findIndex(
    (w) => Math.abs(w.start.z - 4) < 0.05 && Math.abs(w.end.z - 4) < 0.05 && Math.min(w.start.x, w.end.x) < 0.1 && Math.max(w.start.x, w.end.x) > 4.9,
  );
  assert.ok(balconyWallIdx >= 0, 'Expected wall between Living and Balcony');
  const balconyWall = floor.walls[balconyWallIdx];
  balconyWall.isExternal = true;
  floor.walls.push({
    ...balconyWall,
    id: 'legacy-dup-balcony-ext',
    isExternal: true,
    openingIds: [],
  });

  // Ambiguous freestanding overlapping legacy wall pair far outside all rooms (neither side enclosed)
  // must preserve its legacy isExternal=true flag.
  floor.walls.push(
    {
      id: 'legacy-ambig-a',
      floorId: floor.id,
      start: { x: 20, z: 0 },
      end: { x: 24, z: 0 },
      thickness: 0.22,
      height: floor.height,
      isExternal: true,
      materialId: 'mat-paint-warm-white',
      openingIds: [],
      confidence: 0.8,
      source: 'detected',
    },
    {
      id: 'legacy-ambig-b',
      floorId: floor.id,
      start: { x: 21, z: 0 },
      end: { x: 25, z: 0 },
      thickness: 0.22,
      height: floor.height,
      isExternal: true,
      materialId: 'mat-paint-warm-white',
      openingIds: [],
      confidence: 0.7,
      source: 'inferred',
    },
  );

  const res = rebuildLegacyBuildingGeometry(bldg, { repairFurniture: false });
  assert.equal(res.unplacedOpenings.length, 0);
  const rw = res.building.floors[0].walls;

  const rebuiltShared = rw.find(
    (w) => Math.abs(w.start.x - 5) < 0.05 && Math.abs(w.end.x - 5) < 0.05 && Math.min(w.start.z, w.end.z) < 0.1 && Math.max(w.start.z, w.end.z) > 3.9,
  );
  assert.ok(rebuiltShared, 'Expected deduplicated shared wall at x=5');
  assert.equal(rebuiltShared.isExternal, false, 'Shared interior wall between enclosed rooms must be isExternal=false');
  assert.equal(
    res.building.floors[0].openings.some((o) => o.wallId === rebuiltShared.id && o.label === 'Living to Dining'),
    true,
    'Opening association on interior shared wall must be preserved',
  );

  const rebuiltBalconyWall = rw.find(
    (w) => Math.abs(w.start.z - 4) < 0.05 && Math.abs(w.end.z - 4) < 0.05 && Math.min(w.start.x, w.end.x) < 0.1 && Math.max(w.start.x, w.end.x) > 4.9,
  );
  assert.ok(rebuiltBalconyWall, 'Expected deduplicated balcony-facing wall at z=4');
  assert.equal(rebuiltBalconyWall.isExternal, true, 'Wall separating enclosed room from semi-open balcony must stay isExternal=true');

  const rebuiltOuterNorth = rw.find(
    (w) => Math.abs(w.start.z) < 0.05 && Math.abs(w.end.z) < 0.05 && Math.min(w.start.x, w.end.x) < 0.1 && Math.max(w.start.x, w.end.x) > 4.9,
  );
  assert.ok(rebuiltOuterNorth, 'Expected outer north wall');
  assert.equal(rebuiltOuterNorth.isExternal, true, 'Genuine exterior wall must stay isExternal=true');

  const rebuiltAmbig = rw.find((w) => Math.abs(w.start.z) < 0.05 && Math.min(w.start.x, w.end.x) >= 19.9);
  assert.ok(rebuiltAmbig, 'Expected ambiguous wall segment outside room polygons');
  assert.equal(rebuiltAmbig.isExternal, true, 'Ambiguous wall with no enclosed room on either side must preserve legacy isExternal=true');
});

test('Phase D.4 [Task 2]: detects disconnected room components without entrance flags and exempts parking/verandah', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'D.4 Disconnected Islands No Entrance',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            // Island A (2 rooms, connected by door)
            { name: 'Study', type: 'other', x: 0, z: 0, width: 4, depth: 4, confidence: 0.9, source: 'detected' },
            { name: 'Lounge', type: 'living', x: 4, z: 0, width: 4, depth: 4, confidence: 0.9, source: 'detected' },
            // Island B (3 rooms, connected by door + archway, but solid wall separating from Island A)
            { name: 'Dining', type: 'dining', x: 0, z: 4, width: 4, depth: 4, confidence: 0.9, source: 'detected' },
            { name: 'Kitchen', type: 'kitchen', x: 4, z: 4, width: 4, depth: 4, confidence: 0.9, source: 'detected' },
            { name: 'Bedroom', type: 'bedroom', x: 8, z: 4, width: 4, depth: 4, confidence: 0.9, source: 'detected' },
            // Exempt semi-open spaces (must NOT cause DISCONNECTED_ROOM_COMPONENT false positives)
            { name: 'Front Verandah', type: 'verandah', x: 0, z: 8, width: 4, depth: 2, confidence: 0.9, source: 'detected' },
            { name: 'Car Parking', type: 'parking', x: 4, z: 8, width: 4, depth: 2, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            { type: 'door', roomName: 'Study', connectsToRoom: 'Lounge', side: 'east', offsetRatio: 0.5, width: 0.9, confidence: 0.9, source: 'detected' },
            { type: 'archway', roomName: 'Dining', connectsToRoom: 'Kitchen', side: 'east', offsetRatio: 0.5, width: 1.5, confidence: 0.9, source: 'detected' },
            { type: 'door', roomName: 'Kitchen', connectsToRoom: 'Bedroom', side: 'east', offsetRatio: 0.5, width: 0.9, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-d4-disconnected-no-ent',
  );

  // Strip any inferred entrance flag to explicitly test buildings without entrance designation
  for (const op of bldg.floors[0].openings) op.isEntrance = false;
  const openingCountBefore = bldg.floors[0].openings.length;

  const report = validateArchitecture(bldg);
  // Existing entrance validation preserved
  assert.ok(report.issues.some((i) => i.code === 'MISSING_ENTRANCE'), 'MISSING_ENTRANCE must remain reported');
  // Validator must never invent doors
  assert.equal(bldg.floors[0].openings.length, openingCountBefore);

  const compIssues = report.issues.filter((i) => i.code === 'DISCONNECTED_ROOM_COMPONENT');
  assert.equal(compIssues.length, 1, 'Expected exactly 1 DISCONNECTED_ROOM_COMPONENT issue (verandah/parking exempt)');
  const studyId = bldg.floors[0].rooms.find((r) => r.name === 'Study')!.id;
  const loungeId = bldg.floors[0].rooms.find((r) => r.name === 'Lounge')!.id;
  assert.deepEqual(new Set(compIssues[0].entityIds), new Set([studyId, loungeId]));
  assert.equal(compIssues[0].measurements?.componentSize, 2);
  assert.equal(compIssues[0].measurements?.primaryComponentSize, 3);
  assert.equal(compIssues[0].measurements?.componentCount, 2);
});

test('Phase D.4 [Task 2]: connectivity distinguishes door, archway, open-boundary passages from solid walls across multiple disconnected groups', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'D.4 Passage Kind Connectivity Matrix',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            // Primary group (door + archway + open boundary = 4 connected rooms)
            { name: 'Foyer', type: 'foyer', x: 0, z: 0, width: 3, depth: 3, confidence: 0.9, source: 'detected' },
            { name: 'Living', type: 'living', x: 3, z: 0, width: 4, depth: 3, confidence: 0.9, source: 'detected' },
            { name: 'Dining', type: 'dining', x: 7, z: 0, width: 4, depth: 3, confidence: 0.9, source: 'detected' },
            { name: 'Kitchen', type: 'kitchen', x: 11, z: 0, width: 3, depth: 3, confidence: 0.9, source: 'detected' },
            // Disconnected Island 2 (2 rooms connected by door, separated by solid walls from primary group)
            { name: 'Guest Bed', type: 'bedroom', x: 0, z: 3, width: 4, depth: 4, confidence: 0.9, source: 'detected' },
            { name: 'Guest Bath', type: 'bathroom', x: 4, z: 3, width: 3, depth: 4, confidence: 0.9, source: 'detected' },
            // Disconnected Island 3 (2 rooms connected by archway, separated by solid walls from both groups)
            { name: 'Office', type: 'other', x: 7, z: 3, width: 4, depth: 4, confidence: 0.9, source: 'detected' },
            { name: 'Library', type: 'other', x: 11, z: 3, width: 3, depth: 4, confidence: 0.9, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Door', roomName: 'Foyer', side: 'west', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.9, source: 'detected' },
            { type: 'door', roomName: 'Foyer', connectsToRoom: 'Living', side: 'east', offsetRatio: 0.5, width: 0.9, confidence: 0.9, source: 'detected' },
            { type: 'archway', roomName: 'Living', connectsToRoom: 'Dining', side: 'east', offsetRatio: 0.5, width: 1.6, confidence: 0.9, source: 'detected' },
            { type: 'door', roomName: 'Guest Bed', connectsToRoom: 'Guest Bath', side: 'east', offsetRatio: 0.5, width: 0.85, confidence: 0.9, source: 'detected' },
            { type: 'archway', roomName: 'Office', connectsToRoom: 'Library', side: 'east', offsetRatio: 0.5, width: 1.4, confidence: 0.9, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-d4-passage-matrix',
  );

  // Remove the Dining <-> Kitchen wall to create an open boundary passage
  const floor = bldg.floors[0];
  floor.walls = floor.walls.filter(
    (w) => !(Math.abs(w.start.x - 11) < 0.05 && Math.abs(w.end.x - 11) < 0.05 && Math.min(w.start.z, w.end.z) < 0.1 && Math.max(w.start.z, w.end.z) <= 3.1),
  );

  const report = validateArchitecture(bldg);
  const byName = (n: string) => floor.rooms.find((r) => r.name === n)!;

  // Primary group connected via door (Foyer-Living), archway (Living-Dining), and open boundary (Dining-Kitchen)
  for (const name of ['Foyer', 'Living', 'Dining', 'Kitchen']) {
    assert.ok(report.connectivity?.reachableRoomIds.includes(byName(name).id), `${name} must be reachable`);
  }

  // Solid walls separating islands must NOT create connections
  const compIssues = report.issues.filter((i) => i.code === 'DISCONNECTED_ROOM_COMPONENT');
  assert.equal(compIssues.length, 2, 'Expected 2 disconnected multi-room components separated by solid walls');
  const idSets = compIssues.map((i) => new Set(i.entityIds));
  assert.ok(
    idSets.some((s) => s.size === 2 && s.has(byName('Guest Bed').id) && s.has(byName('Guest Bath').id)),
    'Expected Guest Bed + Guest Bath disconnected component',
  );
  assert.ok(
    idSets.some((s) => s.size === 2 && s.has(byName('Office').id) && s.has(byName('Library').id)),
    'Expected Office + Library disconnected component',
  );
  for (const ci of compIssues) {
    assert.equal(ci.measurements?.componentCount, 3);
    assert.equal(ci.measurements?.primaryComponentSize, 4);
  }
});

// ──────────────────────────────────────────────────────────────────────────
// Phase D.9: 3D Engine Quality & Architectural Visual Corrections
// ──────────────────────────────────────────────────────────────────────────

test('Phase D.9.1: computeFloorFootprintLoops preserves rectangular, stepped/concave, and courtyard-hole footprints with margins', () => {
  const rectBldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'D.9 Rect Footprint',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 6, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'Bedroom', type: 'bedroom', x: 6, z: 0, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
          ],
          openings: [],
        },
      ],
    },
    'bldg-d9-rect',
  );
  const rectLoops = computeFloorFootprintLoops(rectBldg.floors[0], 0.25);
  assert.ok(rectLoops, 'Expected rectangular footprint loops');
  assert.equal(rectLoops.outers.length, 1);
  assert.equal(rectLoops.holes.length, 0);
  assert.equal(rectLoops.outers[0].length, 4);
  const rxs = rectLoops.outers[0].map((p) => p.x);
  const rzs = rectLoops.outers[0].map((p) => p.z);
  assert.ok(Math.abs(Math.min(...rxs) - -0.25) < 1e-4);
  assert.ok(Math.abs(Math.max(...rxs) - 10.25) < 1e-4);
  assert.ok(Math.abs(Math.min(...rzs) - -0.25) < 1e-4);
  assert.ok(Math.abs(Math.max(...rzs) - 4.25) < 1e-4);

  // L-shaped / stepped footprint (empty corner at x=6..10, z=0..4 must NOT be filled!)
  const stepBldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'D.9 Stepped Footprint',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 6, depth: 8, confidence: 0.95, source: 'detected' },
            { name: 'Kitchen', type: 'kitchen', x: 6, z: 4, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
          ],
          openings: [],
        },
      ],
    },
    'bldg-d9-stepped',
  );
  const stepLoops = computeFloorFootprintLoops(stepBldg.floors[0], 0.25);
  assert.ok(stepLoops, 'Expected stepped footprint loops');
  assert.equal(stepLoops.outers.length, 1);
  assert.equal(stepLoops.holes.length, 0);
  assert.equal(stepLoops.outers[0].length, 6, 'L-shaped union must have 6 vertices, not a 4-vertex AABB');

  // Confirm NE notch (x > 6.6, z < 3.4) lies strictly outside the stepped outer loop
  const outer = stepLoops.outers[0];
  let inNotch = false;
  for (let i = 0, j = outer.length - 1; i < outer.length; j = i++) {
    const xi = outer[i].x, zi = outer[i].z;
    const xj = outer[j].x, zj = outer[j].z;
    const intersect = (zi > 1.5) !== (zj > 1.5) && 8.5 < ((xj - xi) * (1.5 - zi)) / (zj - zi) + xi;
    if (intersect) inNotch = !inNotch;
  }
  assert.equal(inNotch, false, 'Empty NE notch (8.5, 1.5) must lie strictly outside stepped footprint loop');

  // O-shaped ring with an enclosed courtyard hole
  const ringBldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'D.9 Courtyard Footprint',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'North Wing', type: 'living', x: 0, z: 0, width: 10, depth: 3, confidence: 0.95, source: 'detected' },
            { name: 'South Wing', type: 'bedroom', x: 0, z: 7, width: 10, depth: 3, confidence: 0.95, source: 'detected' },
            { name: 'West Wing', type: 'corridor', x: 0, z: 3, width: 3, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'East Wing', type: 'corridor', x: 7, z: 3, width: 3, depth: 4, confidence: 0.95, source: 'detected' },
          ],
          openings: [],
        },
      ],
    },
    'bldg-d9-courtyard',
  );
  const ringLoops = computeFloorFootprintLoops(ringBldg.floors[0], 0.0);
  assert.ok(ringLoops, 'Expected courtyard footprint loops');
  assert.equal(ringLoops.outers.length, 1);
  assert.equal(ringLoops.holes.length, 1, 'Ring layout must produce 1 courtyard hole loop');
});

test('Phase D.9.2: resolveColumnRenderSpec preserves explicit columns, skips redundant interior inferred columns, and clamps exterior inferred columns flush', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'D.9 Column Spec',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'R1', type: 'living', x: 0, z: 0, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'R2', type: 'dining', x: 4, z: 0, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'R3', type: 'kitchen', x: 0, z: 4, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
            { name: 'R4', type: 'bedroom', x: 4, z: 4, width: 4, depth: 4, confidence: 0.95, source: 'detected' },
          ],
          openings: [],
        },
      ],
    },
    'bldg-d9-cols',
  );
  const floor = bldg.floors[0];

  const explicitCol = {
    id: 'col-exp-1',
    floorId: floor.id,
    position: { x: 4, z: 4 },
    width: 0.35,
    depth: 0.35,
    height: floor.height,
    materialId: 'mat-concrete-arch',
    confidence: 0.95,
    source: 'detected' as const,
  };
  const expSpec = resolveColumnRenderSpec(explicitCol, floor);
  assert.equal(expSpec.render, true, 'Explicit detected column must always render');
  assert.equal(expSpec.width, 0.35);
  assert.equal(expSpec.depth, 0.35);
  assert.equal(expSpec.useFacadeMaterial, false);

  const confirmedCol = {
    ...explicitCol,
    id: 'col-conf-1',
    source: 'confirmed' as const,
  };
  assert.equal(resolveColumnRenderSpec(confirmedCol, floor).render, true, 'Confirmed column must always render');

  const interiorInferred = {
    ...explicitCol,
    id: 'col-inf-int',
    width: 0.26,
    depth: 0.26,
    source: 'inferred' as const,
  };
  const intSpec = resolveColumnRenderSpec(interiorInferred, floor);
  assert.equal(intSpec.render, false, 'Inferred interior column covered by intersecting walls must be skipped');

  const exteriorInferred = {
    ...explicitCol,
    id: 'col-inf-ext',
    position: { x: 0, z: 0 },
    width: 0.26,
    depth: 0.26,
    source: 'inferred' as const,
  };
  const extSpec = resolveColumnRenderSpec(exteriorInferred, floor);
  const maxExtT = Math.max(...floor.walls.filter((w) => w.isExternal).map((w) => w.thickness));
  assert.equal(extSpec.render, true);
  assert.ok(
    extSpec.width <= maxExtT + 1e-4 && extSpec.depth <= maxExtT + 1e-4,
    `Inferred exterior column (${extSpec.width}x${extSpec.depth}) must clamp flush to wall thickness (${maxExtT})`,
  );
  assert.equal(extSpec.useFacadeMaterial, true, 'Inferred exterior column must match exterior wall finish');
});

test('Phase D.9.3 & D.9.6: solid wall segments exclude openings for cutaway caps and roof terrace deck is gated by stairs/terrace room', () => {
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'D.9 Caps & Roof Deck',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Living', type: 'living', x: 0, z: 0, width: 6, depth: 5, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Main Door', roomName: 'Living', side: 'south', offsetRatio: 0.5, width: 1.2, isEntrance: true, confidence: 0.95, source: 'detected' },
            { type: 'window', label: 'Front Win', roomName: 'Living', side: 'east', offsetRatio: 0.5, width: 1.6, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-d9-caps',
  );
  const topFloor = bldg.floors[0];
  assert.equal(shouldRenderRoofTerraceDeck(bldg, topFloor), false, 'Single-floor roof without stairs/terrace must not render roof deck');

  // Verify solid wall segments along the south wall leave the entire doorway span clear at cutY=1.65m
  const doorOp = topFloor.openings.find((o) => o.label === 'Main Door')!;
  const southWall = topFloor.walls.find((w) => w.id === doorOp.wallId)!;
  const segs = computeWallSegments(southWall, [doorOp]);
  const solidAtCutY = segs.filter((s) => s.bottomY < 1.65 && s.topY > 1.65);
  assert.equal(solidAtCutY.length, 2, 'Doorway must split south wall into 2 solid piers at cutY=1.65m');
  for (const s of solidAtCutY) {
    assert.equal(
      s.startOffset < doorOp.offsetAlongWall && s.endOffset > doorOp.offsetAlongWall,
      false,
      'Solid segment at cutY=1.65m must never span across doorway center',
    );
  }

  // Explicitly named Terrace room must re-enable roof terrace deck support
  topFloor.rooms.push({
    ...topFloor.rooms[0],
    id: 'r-terrace',
    name: 'Roof Terrace',
    type: 'other',
  });
  assert.equal(shouldRenderRoofTerraceDeck(bldg, topFloor), true);
});

test('Phase D.9.5: computeHeroCameraDirection faces the building primary entrance normal at a 3/4 angle', () => {
  const westBldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'D.9 West Entrance',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [{ name: 'Living', type: 'living', x: 0, z: 0, width: 6, depth: 5, confidence: 0.95, source: 'detected' }],
          openings: [
            { type: 'door', label: 'Main Entrance', roomName: 'Living', side: 'west', offsetRatio: 0.5, width: 1.0, isEntrance: true, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-d9-hero-west',
  );
  const ent = resolvePrimaryEntranceInfo(westBldg);
  assert.equal(ent.foundExplicit, true);
  assert.ok(ent.dirX < -0.9, 'Expected west-facing outward entrance normal');
  const dir = computeHeroCameraDirection(westBldg);
  const dot = dir.x * ent.dirX + dir.z * ent.dirZ;
  assert.ok(dot > 0.7, `Hero camera must face west entrance (dot=${dot.toFixed(2)})`);
  assert.ok(dir.x < 0, 'Hero camera X must be on west side facing the entrance');
});

test('Phase D.9.4: autoFurnishFloor anchors rugs under beds, preserves manual furniture locks, and passes validation with 0 errors on D.7 Plan A & B if present', () => {
  // Synthetic manual lock preservation test
  const bldg = convertAiAnalysisToBuilding(
    {
      buildingType: 'D.9 Manual Lock',
      architecturalStyle: 'Modern',
      notes: [],
      scaleWarning: 'Estimated.',
      floors: [
        {
          name: 'Ground Floor',
          level: 0,
          hasStaircase: false,
          rooms: [
            { name: 'Master Bedroom', type: 'bedroom', x: 0, z: 0, width: 4.5, depth: 4.0, confidence: 0.95, source: 'detected' },
          ],
          openings: [
            { type: 'door', label: 'Entry', roomName: 'Master Bedroom', side: 'south', offsetRatio: 0.5, width: 0.9, isEntrance: true, confidence: 0.95, source: 'detected' },
            { type: 'window', label: 'W1', roomName: 'Master Bedroom', side: 'north', offsetRatio: 0.5, width: 1.6, confidence: 0.95, source: 'detected' },
          ],
        },
      ],
    },
    'bldg-d9-lock',
  );
  const floor = bldg.floors[0];
  const bed = floor.furniture.find((it) => it.assetId.startsWith('asset-bed-'));
  const rug = floor.furniture.find((it) => it.assetId === 'asset-rug-large');
  assert.ok(bed && rug, 'Expected bedroom to receive both bed and rug');
  const distBedRug = Math.hypot(bed.position.x - rug.position.x, bed.position.z - rug.position.z);
  assert.ok(distBedRug <= 0.6, `Bedroom rug must anchor beneath placed bed (dist=${distBedRug.toFixed(2)} m)`);

  // Ensure manual locked item coordinates never shift during repairFloorFurniture
  const manualItem = {
    ...bed,
    id: 'manual-locked-1',
    position: { x: 2.25, z: 2.0 },
    source: 'confirmed' as const,
  };
  floor.furniture = [manualItem];
  const repaired = repairFloorFurniture(floor, { lockedItemIds: ['manual-locked-1'] });
  const after = repaired.floor.furniture.find((it) => it.id === 'manual-locked-1')!;
  assert.equal(after.position.x, 2.25);
  assert.equal(after.position.z, 2.0);
  assert.equal(repaired.movedIds.includes('manual-locked-1'), false);

  // If D.7 live extractions exist under /tmp, assert 0 validator errors & rich furnishing on both plans
  for (const name of ['planA', 'planB']) {
    const p = `/tmp/alteria-d7-audit/${name}-result.json`;
    if (!fs.existsSync(p)) continue;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const model = convertAiAnalysisToBuilding(raw.rawAnalysis || raw.analysis || raw, `d9-test-${name}`);
    const report = validateArchitecture(model);
    const errors = report.issues.filter((i) => i.severity === 'error');
    assert.equal(errors.length, 0, `${name} D.9 auto-furnish must have 0 validation errors, got: ${errors.map((e) => e.message).join('; ')}`);
    const f = model.floors[0];
    const hasRoomAsset = (roomName: string, prefix: string) =>
      f.furniture.some((it) => f.rooms.find((r) => r.id === it.roomId)?.name === roomName && it.assetId.startsWith(prefix));
    if (name === 'planA') {
      assert.ok(hasRoomAsset('Living Room', 'asset-tv-unit'), 'Plan A Living Room needs TV unit');
      assert.ok(hasRoomAsset('Living Room', 'asset-sofa-'), 'Plan A Living Room needs sofa');
      assert.ok(hasRoomAsset('Kitchen', 'asset-kitchen-counter'), 'Plan A Kitchen needs counter');
      assert.ok(hasRoomAsset('Kitchen', 'asset-kitchen-stove'), 'Plan A Kitchen needs stove');
      assert.ok(hasRoomAsset('Kitchen', 'asset-fridge'), 'Plan A Kitchen needs fridge');
      assert.ok(hasRoomAsset('Bathroom', 'asset-toilet'), 'Plan A Bathroom needs toilet');
      assert.ok(hasRoomAsset('Bathroom', 'asset-washbasin'), 'Plan A Bathroom needs vanity');
    } else {
      assert.ok(hasRoomAsset('Living Hall', 'asset-tv-unit'), 'Plan B Living Hall needs TV unit');
      assert.ok(hasRoomAsset('Living Hall', 'asset-sofa-'), 'Plan B Living Hall needs sofa');
      assert.ok(hasRoomAsset('Kitchen', 'asset-kitchen-counter'), 'Plan B Kitchen needs counter');
      assert.ok(hasRoomAsset('Kitchen', 'asset-kitchen-stove'), 'Plan B Kitchen needs stove');
      assert.ok(hasRoomAsset('Kitchen', 'asset-fridge'), 'Plan B Kitchen needs fridge');
      assert.ok(hasRoomAsset('Bathroom 1', 'asset-shower'), 'Plan B Bathroom 1 needs shower');
      assert.ok(hasRoomAsset('Bathroom 2', 'asset-shower'), 'Plan B Bathroom 2 needs shower');
    }
  }
});

// ============================================================
// PHASE D.10 — KITCHEN OVERHEAD, PLASTER CLEARANCE & GEOMETRY
// ============================================================

const D10_WALL = (w: Pick<Wall, 'id' | 'floorId' | 'start' | 'end' | 'thickness' | 'height' | 'isExternal' | 'source'>): Wall => ({
  ...w,
  materialId: 'mat-wall',
  openingIds: [],
  confidence: 0.95,
});

const D10_OP = (op: Pick<Opening, 'id' | 'floorId' | 'wallId' | 'type' | 'width' | 'height' | 'sillHeight' | 'offsetAlongWall' | 'source'>): Opening => ({
  ...op,
  direction: 'inward_right',
  confidence: 0.95,
});

const D10_ROOM = (r: Pick<Room, 'id' | 'floorId' | 'name' | 'type' | 'boundary'>): Room => ({
  ...r,
  area: Math.abs(signedPolygonArea(r.boundary)),
  height: 3.0,
  connectedRooms: [],
  floorMaterialId: 'mat-tile',
  wallMaterialId: 'mat-wall',
  confidence: 0.95,
  source: 'detected',
});

const D10_COL = (c: Pick<Column, 'id' | 'floorId' | 'position' | 'width' | 'depth' | 'height' | 'source'>): Column => ({
  ...c,
  materialId: 'mat-concrete',
  confidence: 0.85,
});

const D10_FLOOR = (f: Partial<Floor> & Pick<Floor, 'id' | 'name' | 'rooms'>): Floor => ({
  level: 0,
  elevation: 0,
  height: 3.0,
  slabThickness: 0.15,
  walls: [],
  openings: [],
  columns: [],
  staircases: [],
  furniture: [],
  source: 'detected',
  ...f,
});

test('Phase D.10.1: doesKitchenCounterOverlapWindow accurately separates window vs solid walls and autoFurnish prefers solid walls or marks hideOverheadCabinets', () => {
  const mkKitchenFloor = (hasEastWindow: boolean, hasWestWindow: boolean, hasSouthWindow: boolean, hasNorthWindow: boolean): Floor => {
    const walls: Wall[] = [
      D10_WALL({ id: 'w-n', floorId: 'f0', start: { x: 0, z: 0 }, end: { x: 3.6, z: 0 }, thickness: 0.23, height: 3, isExternal: true, source: 'detected' }),
      D10_WALL({ id: 'w-s', floorId: 'f0', start: { x: 0, z: 3.2 }, end: { x: 3.6, z: 3.2 }, thickness: 0.23, height: 3, isExternal: true, source: 'detected' }),
      D10_WALL({ id: 'w-w', floorId: 'f0', start: { x: 0, z: 0 }, end: { x: 0, z: 3.2 }, thickness: 0.23, height: 3, isExternal: true, source: 'detected' }),
      D10_WALL({ id: 'w-e', floorId: 'f0', start: { x: 3.6, z: 0 }, end: { x: 3.6, z: 3.2 }, thickness: 0.23, height: 3, isExternal: true, source: 'detected' }),
    ];
    const openings: Opening[] = [
      D10_OP({ id: 'd-1', floorId: 'f0', wallId: 'w-n', type: 'door', width: 0.9, height: 2.1, sillHeight: 0, offsetAlongWall: 1.8, source: 'detected' }),
    ];
    if (hasEastWindow) {
      openings.push(D10_OP({ id: 'win-e', floorId: 'f0', wallId: 'w-e', type: 'window', width: 1.8, height: 1.2, sillHeight: 1.0, offsetAlongWall: 1.6, source: 'detected' }));
    }
    if (hasWestWindow) {
      openings.push(D10_OP({ id: 'win-w', floorId: 'f0', wallId: 'w-w', type: 'window', width: 1.8, height: 1.2, sillHeight: 1.0, offsetAlongWall: 1.6, source: 'detected' }));
    }
    if (hasSouthWindow) {
      openings.push(D10_OP({ id: 'win-s', floorId: 'f0', wallId: 'w-s', type: 'window', width: 1.8, height: 1.2, sillHeight: 1.0, offsetAlongWall: 1.8, source: 'detected' }));
    }
    if (hasNorthWindow) {
      openings.push(D10_OP({ id: 'win-n', floorId: 'f0', wallId: 'w-n', type: 'window', width: 0.9, height: 1.2, sillHeight: 1.0, offsetAlongWall: 0.6, source: 'detected' }));
    }
    const room = D10_ROOM({
      id: 'r-kit',
      floorId: 'f0',
      name: 'Kitchen',
      type: 'kitchen',
      boundary: [
        { x: 0, z: 0 },
        { x: 3.6, z: 0 },
        { x: 3.6, z: 3.2 },
        { x: 0, z: 3.2 },
      ],
    });
    return D10_FLOOR({
      id: 'f0',
      name: 'Ground Floor',
      rooms: [room],
      walls,
      openings,
    });
  };

  // Case 1: Only south wall has a window -> autoFurnish must pick solid west/east wall (no overlap)
  const mixedFloor = mkKitchenFloor(false, false, true, false);
  const mixedFurn = autoFurnishFloor(mixedFloor);
  const mixedCounters = mixedFurn.filter((i) => i.category === 'kitchen_counter');
  assert.equal(mixedCounters.length, 1, 'Kitchen must have exactly 1 counter (no duplicates)');
  assert.equal(doesKitchenCounterOverlapWindow(mixedCounters[0], mixedFloor), false, 'Counter should prefer solid window-free wall');
  assert.equal(Boolean(mixedCounters[0].hideOverheadCabinets), false, 'Solid-wall counter should retain overhead cabinets');

  // Case 2: South, west, and east walls all have windows -> counter must set hideOverheadCabinets: true
  const allWinFloor = mkKitchenFloor(true, true, true, true);
  const allWinFurn = autoFurnishFloor(allWinFloor);
  const winCounters = allWinFurn.filter((i) => i.category === 'kitchen_counter');
  assert.equal(winCounters.length, 1, 'Window-heavy kitchen must still place 1 counter');
  assert.equal(doesKitchenCounterOverlapWindow(winCounters[0], allWinFloor), true, 'Under-window counter must be detected by helper');
  assert.equal(winCounters[0].hideOverheadCabinets, true, 'Under-window counter must set hideOverheadCabinets: true');

  // Case 3: Verify helper detects a counter pushed under south window vs solid west wall
  const counterOnSouth: FurnitureItem = {
    ...winCounters[0],
    position: { x: 1.8, z: 3.2 - 0.13 - 0.325 },
    rotation: Math.PI,
  };
  assert.equal(doesKitchenCounterOverlapWindow(counterOnSouth, mixedFloor), true);
  const counterOnWest: FurnitureItem = {
    ...winCounters[0],
    position: { x: 0.13 + 0.325, z: 1.6 },
    rotation: Math.PI / 2,
  };
  assert.equal(doesKitchenCounterOverlapWindow(counterOnWest, mixedFloor), false);
});

test('Phase D.10.2: computeRoomWallInsets handles exterior, interior, and open edges and yields zero wall-slab penetrations across synthetic rooms and D.7 Plan A/B', () => {
  const synthFloor = D10_FLOOR({
    id: 'f-synth',
    name: 'Test Floor',
    rooms: [
      D10_ROOM({
        id: 'r-bed',
        floorId: 'f-synth',
        name: 'Master Bedroom',
        type: 'bedroom',
        boundary: [{ x: 0, z: 0 }, { x: 4.5, z: 0 }, { x: 4.5, z: 4.2 }, { x: 0, z: 4.2 }],
      }),
      D10_ROOM({
        id: 'r-liv',
        floorId: 'f-synth',
        name: 'Living Room',
        type: 'living',
        boundary: [{ x: 4.5, z: 0 }, { x: 9.5, z: 0 }, { x: 9.5, z: 4.2 }, { x: 4.5, z: 4.2 }],
      }),
    ],
    walls: [
      D10_WALL({ id: 'w-ext-w', floorId: 'f-synth', start: { x: 0, z: 0 }, end: { x: 0, z: 4.2 }, thickness: 0.23, height: 3, isExternal: true, source: 'detected' }),
      D10_WALL({ id: 'w-ext-n', floorId: 'f-synth', start: { x: 0, z: 0 }, end: { x: 4.5, z: 0 }, thickness: 0.23, height: 3, isExternal: true, source: 'detected' }),
      D10_WALL({ id: 'w-int-m', floorId: 'f-synth', start: { x: 4.5, z: 0 }, end: { x: 4.5, z: 4.2 }, thickness: 0.12, height: 3, isExternal: false, source: 'detected' }),
      // South edge intentionally wall-less to verify openFallback
    ],
    openings: [
      D10_OP({ id: 'd-mid', floorId: 'f-synth', wallId: 'w-int-m', type: 'door', width: 0.9, height: 2.1, sillHeight: 0, offsetAlongWall: 3.4, source: 'detected' }),
    ],
  });

  const bedInsets = computeRoomWallInsets(synthFloor.rooms[0], synthFloor);
  assert.ok(Math.abs(bedInsets.west - (0.115 + PLASTER_CLEARANCE_GAP)) < 1e-6, 'Exterior west wall inset must be half thickness + plaster gap');
  assert.ok(Math.abs(bedInsets.north - (0.115 + PLASTER_CLEARANCE_GAP)) < 1e-6, 'Exterior north wall inset must be half thickness + plaster gap');
  assert.ok(Math.abs(bedInsets.east - (0.06 + PLASTER_CLEARANCE_GAP)) < 1e-6, 'Interior east wall inset must be half thickness + plaster gap');
  assert.ok(Math.abs(bedInsets.south - 0.03) < 1e-6, 'Open wall-less south edge should fall back to 0.03 m');

  const synthFurn = autoFurnishFloor(synthFloor);
  const synthWallOBBs = buildWallSlabOBBs(synthFloor, 0);
  const requiredCategories = ['bed', 'nightstand', 'wardrobe', 'sofa', 'tv_unit'];
  for (const cat of requiredCategories) {
    assert.ok(synthFurn.some((it) => it.category === cat), `Expected category ${cat} in synthetic floor`);
  }
  for (const it of synthFurn) {
    if (it.category === 'rug') continue;
    const obb: OBB2D = {
      center: { x: it.position.x, z: it.position.z },
      width: it.dimensions.width,
      depth: it.dimensions.depth,
      rotation: -it.rotation,
    };
    for (const w of synthWallOBBs) {
      assert.equal(obbOverlapSAT(obb, w, 0.002).overlapping, false, `${it.category} (${it.id}) must not penetrate wall slab`);
    }
  }

  // Confirmed and locked furniture preservation during repairFloorFurniture
  const bed = synthFurn.find((i) => i.category === 'bed')!;
  const lockedPos = { x: bed.position.x, z: bed.position.z };
  const confirmedFloor: Floor = {
    ...synthFloor,
    furniture: synthFurn.map((i) => (i.id === bed.id ? { ...i, source: 'confirmed' as const } : i)),
  };
  const repaired = repairFloorFurniture(confirmedFloor, { lockedItemIds: [bed.id] });
  const bedAfter = repaired.floor.furniture.find((i) => i.id === bed.id)!;
  assert.deepEqual(bedAfter.position, lockedPos, 'Locked confirmed furniture must not be moved by repairFloorFurniture');

  // Verify D.7 Plan A & Plan B have zero real wall-slab penetrations and retain kitchen counters/showers
  for (const name of ['planA', 'planB'] as const) {
    const p = `/tmp/alteria-d7-audit/${name}-result.json`;
    if (!fs.existsSync(p)) continue;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const model = convertAiAnalysisToBuilding(raw.rawAnalysis || raw.analysis || raw, `d10-clearance-${name}`);
    const floor = model.floors[0];
    const walls = buildWallSlabOBBs(floor, 0);
    for (const it of floor.furniture) {
      if (it.category === 'rug') continue;
      const obb: OBB2D = {
        center: { x: it.position.x, z: it.position.z },
        width: it.dimensions.width,
        depth: it.dimensions.depth,
        rotation: -it.rotation,
      };
      for (const w of walls) {
        assert.equal(
          obbOverlapSAT(obb, w, 0.002).overlapping,
          false,
          `${name}: ${it.category} (${it.id}) penetrated wall slab`,
        );
      }
      if (it.category === 'kitchen_counter') {
        const overlapsWin = doesKitchenCounterOverlapWindow(it, floor);
        if (overlapsWin) {
          assert.equal(it.hideOverheadCabinets, true, `${name}: under-window counter must hide overhead cabinets`);
        }
      }
    }
  }
});

test('Phase D.10.3: footprint loops, column integration, and roof-terrace gating stay exact across 7 architectural topologies', () => {
  const mkRoom = (id: string, name: string, pts: Array<[number, number]>, type: Room['type'] = 'living'): Room =>
    D10_ROOM({
      id,
      floorId: 'f0',
      name,
      type,
      boundary: pts.map(([x, z]) => ({ x, z })),
    });
  const mkFloor = (rooms: Room[], extra?: Partial<Floor>): Floor =>
    D10_FLOOR({
      id: 'f0',
      name: 'Ground',
      rooms,
      ...extra,
    });

  // 1. Rectangular
  const rectLoops = computeFloorFootprintLoops(mkFloor([mkRoom('r1', 'Hall', [[0, 0], [6, 0], [6, 4], [0, 4]])]));
  assert.equal(rectLoops.outers.length, 1);
  assert.equal(rectLoops.holes.length, 0);
  assert.ok(Math.abs(Math.abs(signedPolygonArea(rectLoops.outers[0])) - 24) < 0.05);

  // 2. L-shaped
  const lLoops = computeFloorFootprintLoops(
    mkFloor([
      mkRoom('r1', 'Main', [[0, 0], [6, 0], [6, 4], [0, 4]]),
      mkRoom('r2', 'Wing', [[0, 4], [3, 4], [3, 7], [0, 7]]),
    ]),
  );
  assert.equal(lLoops.outers.length, 1);
  assert.ok(lLoops.outers[0].length >= 6, 'L-shape must preserve 6+ corners');
  assert.ok(Math.abs(Math.abs(signedPolygonArea(lLoops.outers[0])) - 33) < 0.05);

  // 3. Stepped footprint
  const stepLoops = computeFloorFootprintLoops(
    mkFloor([
      mkRoom('r1', 'A', [[0, 0], [4, 0], [4, 3], [0, 3]]),
      mkRoom('r2', 'B', [[2, 3], [6, 3], [6, 6], [2, 6]]),
      mkRoom('r3', 'C', [[4, 6], [8, 6], [8, 9], [4, 9]]),
    ]),
  );
  assert.equal(stepLoops.outers.length, 1);
  assert.ok(stepLoops.outers[0].length >= 10, 'Stepped footprint must preserve all notches');
  assert.ok(Math.abs(Math.abs(signedPolygonArea(stepLoops.outers[0])) - 36) < 0.05);

  // 4. Concave U-shaped
  const uLoops = computeFloorFootprintLoops(
    mkFloor([
      mkRoom('r1', 'Base', [[0, 0], [9, 0], [9, 3], [0, 3]]),
      mkRoom('r2', 'LeftArm', [[0, 3], [3, 3], [3, 7], [0, 7]]),
      mkRoom('r3', 'RightArm', [[6, 3], [9, 3], [9, 7], [6, 7]]),
    ]),
  );
  assert.equal(uLoops.outers.length, 1);
  assert.ok(uLoops.outers[0].length >= 8, 'U-shape must preserve courtyard notch');
  assert.ok(Math.abs(Math.abs(signedPolygonArea(uLoops.outers[0])) - 51) < 0.05);

  // 5. Courtyard building (ring with hole)
  const courtLoops = computeFloorFootprintLoops(
    mkFloor([
      mkRoom('r1', 'North', [[0, 0], [9, 0], [9, 3], [0, 3]]),
      mkRoom('r2', 'South', [[0, 6], [9, 6], [9, 9], [0, 9]]),
      mkRoom('r3', 'West', [[0, 3], [3, 3], [3, 6], [0, 6]]),
      mkRoom('r4', 'East', [[6, 3], [9, 3], [9, 6], [6, 6]]),
    ]),
  );
  assert.equal(courtLoops.outers.length, 1);
  assert.equal(courtLoops.holes.length, 1, 'Courtyard building must emit an inner courtyard hole');
  assert.ok(Math.abs(Math.abs(signedPolygonArea(courtLoops.outers[0])) - 81) < 0.05);
  assert.ok(Math.abs(Math.abs(signedPolygonArea(courtLoops.holes[0])) - 9) < 0.05);

  // 6. Multiple projecting sections (cross / cruciform)
  const crossLoops = computeFloorFootprintLoops(
    mkFloor([
      mkRoom('r1', 'Center', [[3, 3], [6, 3], [6, 6], [3, 6]]),
      mkRoom('r2', 'N', [[3, 0], [6, 0], [6, 3], [3, 3]]),
      mkRoom('r3', 'S', [[3, 6], [6, 6], [6, 9], [3, 9]]),
      mkRoom('r4', 'W', [[0, 3], [3, 3], [3, 6], [0, 6]]),
      mkRoom('r5', 'E', [[6, 3], [9, 3], [9, 6], [6, 6]]),
    ]),
  );
  assert.equal(crossLoops.outers.length, 1);
  assert.ok(crossLoops.outers[0].length >= 12, 'Cruciform must preserve all 4 projecting bays');
  assert.ok(Math.abs(Math.abs(signedPolygonArea(crossLoops.outers[0])) - 45) < 0.05);

  // 7. Multiple rooms with shared boundaries: no floating roof-terrace deck, no duplicate interior columns
  const sharedFloor = mkFloor(
    [
      mkRoom('r1', 'Living', [[0, 0], [4, 0], [4, 4], [0, 4]]),
      mkRoom('r2', 'Kitchen', [[4, 0], [8, 0], [8, 4], [4, 4]], 'kitchen'),
    ],
    {
      walls: [
        D10_WALL({ id: 'w-shared', floorId: 'f0', start: { x: 4, z: 0 }, end: { x: 4, z: 4 }, thickness: 0.14, height: 3, isExternal: false, source: 'detected' }),
        D10_WALL({ id: 'w-cross', floorId: 'f0', start: { x: 0, z: 2 }, end: { x: 8, z: 2 }, thickness: 0.14, height: 3, isExternal: false, source: 'detected' }),
        D10_WALL({ id: 'w-north', floorId: 'f0', start: { x: 0, z: 0 }, end: { x: 8, z: 0 }, thickness: 0.23, height: 3, isExternal: true, source: 'detected' }),
      ],
      openings: [
        D10_OP({ id: 'd-shared', floorId: 'f0', wallId: 'w-shared', type: 'door', width: 0.9, height: 2.1, sillHeight: 0, offsetAlongWall: 3.1, source: 'detected' }),
      ],
      columns: [
        D10_COL({ id: 'c-int-junc', floorId: 'f0', position: { x: 4, z: 2 }, width: 0.3, depth: 0.3, height: 3, source: 'inferred' }),
        D10_COL({ id: 'c-int-single', floorId: 'f0', position: { x: 4, z: 1 }, width: 0.3, depth: 0.3, height: 3, source: 'inferred' }),
        D10_COL({ id: 'c-ext', floorId: 'f0', position: { x: 4, z: 0 }, width: 0.3, depth: 0.3, height: 3, source: 'inferred' }),
      ],
    },
  );
  const sharedLoops = computeFloorFootprintLoops(sharedFloor);
  assert.equal(sharedLoops.outers.length, 1);
  assert.ok(Math.abs(Math.abs(signedPolygonArea(sharedLoops.outers[0])) - 32) < 0.05);
  assert.equal(resolveColumnRenderSpec(sharedFloor.columns[0], sharedFloor).render, false, 'Inferred interior column at 2-wall junction should be suppressed');
  assert.equal(resolveColumnRenderSpec(sharedFloor.columns[1], sharedFloor).width, 0.14, 'Inferred interior column on 1 wall should clamp flush to wall thickness');
  assert.equal(resolveColumnRenderSpec(sharedFloor.columns[2], sharedFloor).useFacadeMaterial, true, 'Inferred exterior corner column should flush-tint as pilaster');
  assert.equal(shouldRenderRoofTerraceDeck({ floors: [sharedFloor] } as CanonicalBuilding), false, 'Single-floor building with no terrace must not render floating deck');
});



