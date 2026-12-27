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
import { buildSeedTwoFloorBuilding, createSeedProject } from '../data/seedProject';
import { generateBlenderPythonScript } from './blenderExporter';
import { AiFloorAnalysisSchema } from './validation';
import { enrichBuildingRelationships, validateArchitecture } from './architecturalValidator';
import { convertAiAnalysisToBuilding } from './aiToCanonical';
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

test('seed two-floor building passes deterministic architectural validation with zero hard errors', () => {
  const bldg = buildSeedTwoFloorBuilding();
  const report = validateArchitecture(bldg);
  assert.equal(
    report.errorCount,
    0,
    `Expected zero validation errors on seed building, got: ${JSON.stringify(report.issues.filter((i) => i.severity === 'error'), null, 2)}`,
  );
  assert.ok(report.isValid);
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

