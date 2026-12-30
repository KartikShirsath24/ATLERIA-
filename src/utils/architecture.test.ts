import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyScaleCalibration,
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
} from './geometryMath';
import {
  MAX_GRID_CELLS,
  analyzeRoomCirculation,
  buildCirculationGrid,
} from './circulationGrid';
import { autoFurnishFloor, repairFloorFurniture, repairRoomLayout } from './autoFurnish';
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
} from './aiToCanonical';
import {
  clipStairHoleToPolygon,
  computeWallEndpointExtensions,
  getOpenBalconyEdges,
  resolveExteriorNormalSign,
} from '../engine/buildingBuilder';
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



