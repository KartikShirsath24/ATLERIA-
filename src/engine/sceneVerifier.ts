import * as THREE from 'three';
import {
  CanonicalBuilding,
  SceneVerificationIssue,
  SceneVerificationReport,
} from '../types/architecture';
import { wallAngle, wallLength } from '../utils/geometryMath';
import { BuiltBuildingResult, getStairWorldBounds } from './buildingBuilder';

function checkNaNOrEmptyMesh(mesh: THREE.Mesh): 'nan' | 'empty' | null {
  const pos = mesh.geometry?.getAttribute('position');
  if (!pos || pos.count === 0) return 'empty';
  const arr = pos.array as Float32Array;
  // Fast strided check for huge meshes while checking all vertices for normal architectural geometry
  const step = arr.length > 9000 ? Math.max(3, Math.floor(arr.length / 9000) * 3) : 1;
  for (let i = 0; i < arr.length; i += step) {
    if (!Number.isFinite(arr[i])) return 'nan';
  }
  return null;
}

/**
 * Lightweight post-build Three.js geometry verifier (<10 ms typical).
 * Runs ONLY when the canonical scene rebuilds, never inside the render loop.
 */
export function verifyBuiltScene(
  building: CanonicalBuilding,
  built: BuiltBuildingResult,
  gltfErrors: string[] = [],
  furnitureBuiltCount?: number,
): SceneVerificationReport {
  const t0 = performance.now();
  const issues: SceneVerificationIssue[] = [];
  let issueIdx = 0;
  const push = (
    severity: SceneVerificationIssue['severity'],
    category: SceneVerificationIssue['category'],
    message: string,
    opts?: { floorId?: string; entityId?: string },
  ) => {
    issues.push({
      id: `sv-${issueIdx++}`,
      severity,
      category,
      message,
      floorId: opts?.floorId,
      entityId: opts?.entityId,
    });
  };

  built.root.updateMatrixWorld(true);

  let meshCount = 0;
  const builtRoomIds = new Set<string>();
  const builtWallIds = new Set<string>();
  const builtOpeningIds = new Set<string>();
  const builtFurnitureIds = new Set<string>();
  const wallBoxesByFloor = new Map<string, Array<{ wallId: string; box: THREE.Box3 }>>();
  const wallMeshesById = new Map<string, THREE.Box3[]>();
  const treeEntries: Array<{ pos: THREE.Vector3; radius: number }> = [];
  const tempBox = new THREE.Box3();

  built.root.traverse((obj) => {
    if (obj.userData?.kind === 'room' && typeof obj.userData.roomId === 'string') {
      builtRoomIds.add(obj.userData.roomId);
    }
    if (obj.userData?.kind === 'tree') {
      const worldPos = new THREE.Vector3();
      obj.getWorldPosition(worldPos);
      treeEntries.push({
        pos: worldPos,
        radius: Number(obj.userData.canopyRadius) || 1.1,
      });
    }
    if (obj instanceof THREE.Mesh) {
      meshCount++;
      const bad = checkNaNOrEmptyMesh(obj);
      if (bad === 'empty') {
        push('warning', 'mesh_integrity', `Mesh "${obj.name || 'unnamed'}" has 0 vertices.`);
      } else if (bad === 'nan') {
        push('error', 'mesh_integrity', `Mesh "${obj.name || 'unnamed'}" contains NaN/Infinity vertex coordinates.`);
      }
      if (obj.userData?.kind === 'wall' && typeof obj.userData.wallId === 'string') {
        builtWallIds.add(obj.userData.wallId);
        const wb = new THREE.Box3().setFromObject(obj);
        const arr = wallMeshesById.get(obj.userData.wallId) ?? [];
        arr.push(wb);
        wallMeshesById.set(obj.userData.wallId, arr);
        if (typeof obj.userData.floorId === 'string') {
          const fArr = wallBoxesByFloor.get(obj.userData.floorId) ?? [];
          fArr.push({ wallId: obj.userData.wallId, box: wb });
          wallBoxesByFloor.set(obj.userData.floorId, fArr);
        }
      }
    }
    if (obj.userData?.kind === 'opening' && typeof obj.userData.openingId === 'string') {
      builtOpeningIds.add(obj.userData.openingId);
    }
    if (obj.userData?.kind === 'furniture' && typeof obj.userData.furnitureId === 'string') {
      builtFurnitureIds.add(obj.userData.furnitureId);
    }
  });

  // 1. GLTF load failures
  for (const errUrl of gltfErrors) {
    push('error', 'asset_load', `Custom GLB/GLTF asset failed to load: ${errUrl}`);
  }

  let expectedRooms = 0;
  let expectedWalls = 0;
  let expectedOpenings = 0;
  let expectedFurniture = 0;
  let minBldX = Infinity;
  let maxBldX = -Infinity;
  let minBldZ = Infinity;
  let maxBldZ = -Infinity;

  building.floors.forEach((floor, floorIdx) => {
    expectedRooms += floor.rooms.length;
    expectedWalls += floor.walls.filter((w) => wallLength(w) >= 0.05).length;
    expectedOpenings += floor.openings.filter((o) => floor.walls.some((w) => w.id === o.wallId)).length;
    expectedFurniture += floor.furniture.length;
    floor.rooms.forEach((r) =>
      r.boundary.forEach((p) => {
        minBldX = Math.min(minBldX, p.x);
        maxBldX = Math.max(maxBldX, p.x);
        minBldZ = Math.min(minBldZ, p.z);
        maxBldZ = Math.max(maxBldZ, p.z);
      }),
    );

    const fGroup = built.floorGroups.get(floor.id);
    if (!fGroup) return;

    // 2. Opening bounds & ALL-wall cutout obstruction verification (catches overlapping/duplicate walls too)
    const floorWalls = wallBoxesByFloor.get(floor.id) ?? [];
    for (const op of floor.openings) {
      const parentWall = floor.walls.find((w) => w.id === op.wallId);
      if (!parentWall) {
        push('error', 'opening_bounds', `Opening "${op.id}" references missing host wall "${op.wallId}".`, {
          floorId: floor.id,
          entityId: op.id,
        });
        continue;
      }
      const wLen = wallLength(parentWall);
      if (op.width > wLen + 0.04) {
        push(
          'warning',
          'opening_bounds',
          `Opening "${op.label ?? op.id}" (${op.width.toFixed(2)}m) exceeds host wall length (${wLen.toFixed(2)}m).`,
          { floorId: floor.id, entityId: op.id },
        );
      }
      if (op.sillHeight + op.height > parentWall.height + 0.05) {
        push(
          'warning',
          'opening_bounds',
          `Opening "${op.label ?? op.id}" top (${(op.sillHeight + op.height).toFixed(2)}m) exceeds wall height (${parentWall.height.toFixed(2)}m).`,
          { floorId: floor.id, entityId: op.id },
        );
      }

      // Check that NO solid wall mesh on this floor (host or overlapping duplicate) blocks the opening center
      const ang = wallAngle(parentWall);
      const clampedOff = Math.max(op.width * 0.5 + 0.05, Math.min(wLen - op.width * 0.5 - 0.05, op.offsetAlongWall));
      const cx = parentWall.start.x + Math.cos(ang) * clampedOff;
      const cz = parentWall.start.z + Math.sin(ang) * clampedOff;
      const cy = fGroup.position.y + op.sillHeight + op.height * 0.45;
      const testPt = new THREE.Vector3(cx, cy, cz);
      const candidates = floorWalls.length > 0 ? floorWalls : (wallMeshesById.get(parentWall.id) ?? []).map((box) => ({ wallId: parentWall.id, box }));
      for (const entry of candidates) {
        if (entry.box.clone().expandByScalar(-0.025).containsPoint(testPt)) {
          const reason = entry.wallId === parentWall.id ? 'Solid host wall mesh' : `Overlapping wall "${entry.wallId}"`;
          push(
            'error',
            'opening_cutout',
            `${reason} blocks opening "${op.label ?? op.id}" at center (${cx.toFixed(1)}, ${cz.toFixed(1)}).`,
            { floorId: floor.id, entityId: op.id },
          );
          break;
        }
      }
    }

    // 3. Furniture & staircase grounding (within ±0.035m of floor elevation + elevationOffset)
    const groundY = fGroup.position.y;
    fGroup.children.forEach((child) => {
      if (child.userData?.kind === 'furniture') {
        tempBox.setFromObject(child);
        if (Number.isFinite(tempBox.min.y)) {
          const itemId = String(child.userData.furnitureId ?? '');
          const item = floor.furniture.find((it) => it.id === itemId);
          const expectedMinY = groundY + (item?.elevationOffset ?? 0);
          const delta = tempBox.min.y - expectedMinY;
          if (Math.abs(delta) > 0.035) {
            push(
              'warning',
              'grounding',
              `Furniture "${child.userData.label ?? itemId}" is ${delta > 0 ? 'floating' : 'sunken'} by ${Math.abs(delta).toFixed(2)}m.`,
              { floorId: floor.id, entityId: itemId },
            );
          }
        }
      } else if (child.userData?.kind === 'staircase') {
        tempBox.setFromObject(child);
        if (Number.isFinite(tempBox.min.y)) {
          const delta = tempBox.min.y - groundY;
          if (Math.abs(delta) > 0.04) {
            push(
              'warning',
              'grounding',
              `Staircase "${child.name || 'stair'}" bottom Y differs from floor elevation by ${delta.toFixed(2)}m.`,
              { floorId: floor.id },
            );
          }
        }
      }
    });

    // 4. Upper-floor stairwell void clearance check across ALL blocking horizontal meshes (slabs, fascia, trim, ceilings)
    if (floorIdx > 0) {
      const lowerStairs = building.floors[floorIdx - 1].staircases;
      const blockers: THREE.Mesh[] = [];
      fGroup.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        const kind = obj.userData?.kind;
        if (kind === 'room' || kind === 'fascia' || kind === 'fascia_trim' || (!kind && obj.name.startsWith('Ceiling_'))) {
          blockers.push(obj);
        }
      });
      for (const lst of lowerStairs) {
        const sb = getStairWorldBounds(lst);
        const stairCenterX = (sb.minX + sb.maxX) * 0.5;
        const stairCenterZ = (sb.minZ + sb.maxZ) * 0.5;
        const samplePts = [
          new THREE.Vector3(stairCenterX, groundY + 0.6, stairCenterZ),
          new THREE.Vector3(stairCenterX - 0.35, groundY + 0.6, stairCenterZ),
          new THREE.Vector3(stairCenterX + 0.35, groundY + 0.6, stairCenterZ),
        ];
        const hitNames = new Set<string>();
        for (const origin of samplePts) {
          const ray = new THREE.Raycaster(origin, new THREE.Vector3(0, -1, 0), 0, 1.1);
          const hits = ray.intersectObjects(blockers, false);
          for (const h of hits) {
            const label = String(h.object.userData?.label ?? h.object.userData?.kind ?? h.object.name ?? 'mesh');
            if (!hitNames.has(label)) {
              hitNames.add(label);
              push(
                'error',
                'stair_clearance',
                `Upper-floor "${label}" obstructs lower-floor staircase void near (${origin.x.toFixed(1)}, ${origin.z.toFixed(1)}).`,
                { floorId: floor.id, entityId: lst.id },
              );
            }
          }
        }
      }
    }
  });

  // 5. Tree vs. building/roof clearance check
  if (Number.isFinite(minBldX) && treeEntries.length > 0) {
    const overhang = building.exterior.roofStyle === 'cantilever_overhang' || building.exterior.roofStyle === 'pergola_terrace' ? 1.05 : 0.45;
    const rMinX = minBldX - overhang;
    const rMaxX = maxBldX + overhang;
    const rMinZ = minBldZ - overhang * 0.6;
    const rMaxZ = maxBldZ + overhang * 0.6;
    for (const tr of treeEntries) {
      const dx = Math.max(rMinX - tr.pos.x, 0, tr.pos.x - rMaxX);
      const dz = Math.max(rMinZ - tr.pos.z, 0, tr.pos.z - rMaxZ);
      const dist = Math.hypot(dx, dz);
      if (dist < tr.radius - 0.15) {
        push(
          'warning',
          'site_clearance',
          `Tree canopy at (${tr.pos.x.toFixed(1)}, ${tr.pos.z.toFixed(1)}) intersects roof/wall overhang (clearance ${dist.toFixed(2)}m < ${tr.radius.toFixed(2)}m).`,
        );
      }
    }
  }

  // 6. Uncalibrated aspect-ratio distortion check (surfaces squashed reconstructions like 3.5:1 strips)
  if (Number.isFinite(minBldX) && !building.calibration?.isCalibrated) {
    const fpW = maxBldX - minBldX;
    const fpD = maxBldZ - minBldZ;
    const ratio = Math.max(fpW, fpD) / Math.max(0.5, Math.min(fpW, fpD));
    if (ratio > 2.6) {
      push(
        'warning',
        'scale_proportion',
        `Building footprint (${fpW.toFixed(1)}m × ${fpD.toFixed(1)}m, ratio ${ratio.toFixed(1)}:1) appears unusually elongated and uncalibrated.`,
      );
    }
  }

  // 7. Parity summary (rooms, unique canonical walls, openings)
  const missingRooms = expectedRooms - builtRoomIds.size;
  const missingWalls = expectedWalls - builtWallIds.size;
  const missingOpenings = expectedOpenings - builtOpeningIds.size;
  if (missingRooms > 0) {
    push('warning', 'parity', `${missingRooms} canonical room(s) were not built into 3D geometry.`);
  }
  if (missingWalls > 0) {
    push('warning', 'parity', `${missingWalls} canonical wall(s) were not built into 3D geometry.`);
  }
  if (missingOpenings > 0) {
    push('warning', 'parity', `${missingOpenings} canonical opening(s) were not built into 3D geometry.`);
  }
  const actualFurniture = furnitureBuiltCount ?? builtFurnitureIds.size;
  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;

  let builtWallSegments = 0;
  wallMeshesById.forEach((boxes) => {
    builtWallSegments += boxes.length;
  });

  return {
    timestamp: new Date().toISOString(),
    durationMs: Math.round((performance.now() - t0) * 100) / 100,
    passed: errorCount === 0,
    errorCount,
    warningCount,
    metrics: {
      canonicalRooms: expectedRooms,
      builtRoomSlabs: builtRoomIds.size,
      canonicalWalls: expectedWalls,
      builtUniqueWalls: builtWallIds.size,
      builtWallSegments,
      canonicalOpenings: expectedOpenings,
      builtOpenings: builtOpeningIds.size,
      canonicalFurniture: expectedFurniture,
      builtFurniture: actualFurniture,
    },
    issues,
  };
}
