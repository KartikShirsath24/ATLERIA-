import * as THREE from 'three';
import { findMaterial } from '../data/materials';
import {
  CanonicalBuilding,
  Floor,
  MaterialSpec,
  Opening,
  Point2D,
  Room,
  Staircase,
  Wall,
} from '../types/architecture';
import {
  computeRoomBounds,
  computeWallSegments,
  wallAngle,
  wallLength,
} from '../utils/geometryMath';
import { buildArchitecturalTree, buildFurnitureGroup } from './furnitureFactory';
import {
  applyWorldBoxUVs,
  createLabelSprite,
  createLawnTexture,
  getGroundContactAoTexture,
  getMaterialTileMeters,
  getSharedMaterial,
  getThreeMaterial,
} from './proceduralTextures';

export interface BuildSceneOptions {
  visibleFloorIds?: string[];
  showRoof: boolean;
  showCeilings: boolean;
  showFurniture: boolean;
  showLabels: boolean;
  showDimensions: boolean;
  explodedAmount: number;
  selectedId?: string | null;
  maxAnisotropy: number;
  isSoftwareGl: boolean;
  onAsyncAssetReady?: () => void;
}

export interface BuiltBuildingResult {
  root: THREE.Group;
  floorGroups: Map<string, THREE.Group>;
  roofGroup: THREE.Group;
  interactables: THREE.Object3D[];
  center: THREE.Vector3;
  size: THREE.Vector3;
}

export function disposeBuildingGroup(root: THREE.Group): void {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.LineSegments) {
      obj.geometry?.dispose();
      const mat = obj.material;
      if (Array.isArray(mat)) {
        mat.forEach((m) => {
          if (!m.userData?.cachedShared) m.dispose();
        });
      } else if (mat && !mat.userData?.cachedShared) {
        mat.dispose();
      }
    } else if (obj instanceof THREE.Sprite) {
      if (!obj.material.userData?.cachedShared) {
        obj.material.dispose();
      }
    }
  });
}

function makeWorldBox(w: number, h: number, d: number, metersPerTile = 2.2): THREE.BufferGeometry {
  return applyWorldBoxUVs(new THREE.BoxGeometry(w, h, d), metersPerTile);
}

/**
 * Builds an exact extruded horizontal slab directly from arbitrary room polygon vertices
 * (supports L-shaped rooms like Living & Dining Hall without overlapping parking porticos).
 */
function buildPolygonSlabGeometry(
  boundary: Point2D[],
  thickness: number,
  metersPerTile: number,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  // Map world (x, z) onto shape (x, -z) so rotating -PI/2 around X yields exact world (x, y, z)
  shape.moveTo(boundary[0].x, -boundary[0].z);
  for (let i = 1; i < boundary.length; i++) {
    shape.lineTo(boundary[i].x, -boundary[i].z);
  }
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: false,
  });
  geo.rotateX(-Math.PI / 2);
  // Shift top face precisely to y = +0.004 and bottom to -thickness + 0.004
  geo.translate(0, -thickness + 0.004, 0);
  return applyWorldBoxUVs(geo, metersPerTile);
}

function buildPolygonOutline(boundary: Point2D[], y: number, color: string): THREE.Line {
  const pts = boundary.map((p) => new THREE.Vector3(p.x, y, p.z));
  pts.push(new THREE.Vector3(boundary[0].x, y, boundary[0].z));
  return new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(pts),
    new THREE.LineBasicMaterial({ color }),
  );
}

function buildOpeningAssembly(
  op: Opening,
  wall: Wall,
  customMaterials: MaterialSpec[],
  exteriorWindowStyle: CanonicalBuilding['exterior']['windowStyle'],
  maxAnisotropy: number,
  isSoftwareGl: boolean,
): THREE.Group {
  const g = new THREE.Group();
  g.userData = {
    kind: 'opening',
    openingId: op.id,
    wallId: wall.id,
    floorId: wall.floorId,
    label: op.label ?? op.type,
  };

  const frameMat = getThreeMaterial(
    findMaterial(
      exteriorWindowStyle === 'teak_framed' ? 'mat-wood-teak' : op.frameMaterialId ?? 'mat-metal-bronze',
      customMaterials,
    ),
    maxAnisotropy,
    isSoftwareGl,
  );
  const doorWoodMat = getThreeMaterial(findMaterial('mat-wood-teak', customMaterials), maxAnisotropy, isSoftwareGl);
  const brassMat = getThreeMaterial(findMaterial('mat-metal-brass', customMaterials), maxAnisotropy, isSoftwareGl);
  const glassMat = getThreeMaterial(findMaterial('mat-glass-clear', customMaterials), maxAnisotropy, isSoftwareGl);
  const concreteMat = getThreeMaterial(findMaterial('mat-concrete-arch', customMaterials), maxAnisotropy, isSoftwareGl);

  const w = op.width;
  const h = op.height;
  const t = wall.thickness + 0.04;
  const frameBar = 0.055;

  const leftJamb = new THREE.Mesh(makeWorldBox(frameBar, h, t, 1.5), frameMat);
  leftJamb.position.set(-w * 0.5 + frameBar * 0.5, h * 0.5, 0);
  g.add(leftJamb);

  const rightJamb = new THREE.Mesh(makeWorldBox(frameBar, h, t, 1.5), frameMat);
  rightJamb.position.set(w * 0.5 - frameBar * 0.5, h * 0.5, 0);
  g.add(rightJamb);

  const head = new THREE.Mesh(makeWorldBox(w, frameBar, t, 1.5), frameMat);
  head.position.set(0, h - frameBar * 0.5, 0);
  g.add(head);

  if (op.type === 'window' || op.type === 'vent' || op.type === 'sliding_door') {
    const sill = new THREE.Mesh(
      makeWorldBox(w + 0.08, op.type === 'sliding_door' ? 0.045 : 0.065, t + 0.08, 1.5),
      op.type === 'window' && wall.isExternal ? concreteMat : frameMat,
    );
    sill.position.set(0, 0.02, 0);
    sill.castShadow = wall.isExternal;
    sill.receiveShadow = true;
    g.add(sill);

    const glass = new THREE.Mesh(
      new THREE.BoxGeometry(w - frameBar * 2, h - frameBar * 2, 0.02),
      glassMat,
    );
    glass.position.set(0, h * 0.5, 0);
    g.add(glass);

    // Subtle exterior chajja / architectural sunshade hood on exterior windows
    if (op.type === 'window' && wall.isExternal) {
      const chajja = new THREE.Mesh(
        makeWorldBox(w + 0.24, 0.075, 0.36, 2.0),
        concreteMat,
      );
      chajja.position.set(0, h + 0.04, 0.0);
      chajja.castShadow = true;
      chajja.receiveShadow = true;
      g.add(chajja);
    }

    if (w >= 1.15) {
      const mullion = new THREE.Mesh(makeWorldBox(0.042, h - frameBar, 0.065, 1.5), frameMat);
      mullion.position.set(0, h * 0.5, 0);
      g.add(mullion);
    }
    if (op.type === 'vent') {
      const louver = new THREE.Mesh(makeWorldBox(w - frameBar * 2, 0.035, 0.08, 1.5), frameMat);
      louver.position.set(0, h * 0.5, 0);
      g.add(louver);
    }
  } else if (op.type === 'door') {
    const leafW = w - frameBar * 2;
    const leafH = h - frameBar;
    const leaf = new THREE.Mesh(makeWorldBox(leafW, leafH, 0.055, 1.6), doorWoodMat);
    leaf.castShadow = true;
    leaf.receiveShadow = true;
    const hingeGroup = new THREE.Group();
    hingeGroup.position.set(-leafW * 0.5, 0, 0);
    leaf.position.set(leafW * 0.5, leafH * 0.5, 0);
    // Raised teak trim inlay on main door
    const handle = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.03, 0.12), brassMat);
    handle.position.set(leafW - 0.1, 1.0, 0.028);
    hingeGroup.add(leaf);
    hingeGroup.add(handle);
    hingeGroup.rotation.y = op.direction === 'outward_right' ? 0.25 : -0.22;
    g.add(hingeGroup);

    // Subtle porch canopy overhang for external entry doors
    if (wall.isExternal && op.label?.toLowerCase().includes('main')) {
      const canopy = new THREE.Mesh(makeWorldBox(w + 0.9, 0.1, 0.95, 2.0), concreteMat);
      canopy.position.set(0, h + 0.12, 0.42);
      canopy.castShadow = true;
      g.add(canopy);
      const downGlow = getSharedMaterial(
        'entry-canopy-glow',
        () => new THREE.MeshStandardMaterial({ color: '#ffeaC2', emissive: '#f5be60', emissiveIntensity: 1.6 }),
      );
      const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.02, 12), downGlow);
      disc.position.set(0, h + 0.06, 0.42);
      g.add(disc);
    }
  }

  const len = wallLength(wall);
  const clampedOffset = Math.max(op.width * 0.5 + 0.05, Math.min(len - op.width * 0.5 - 0.05, op.offsetAlongWall));
  const ang = wallAngle(wall);
  const ux = Math.cos(ang);
  const uz = Math.sin(ang);
  g.position.set(
    wall.start.x + ux * clampedOffset,
    op.sillHeight,
    wall.start.z + uz * clampedOffset,
  );
  g.rotation.y = -ang;
  return g;
}

function buildStaircaseAssembly(
  st: Staircase,
  floorHeight: number,
  slabThickness: number,
  customMaterials: MaterialSpec[],
  maxAnisotropy: number,
  isSoftwareGl: boolean,
): THREE.Group {
  const g = new THREE.Group();
  g.userData = {
    kind: 'staircase',
    floorId: st.floorId,
    label: 'Dog-Leg Staircase',
  };

  const stepSpec = findMaterial(st.materialId, customMaterials);
  const stepMat = getThreeMaterial(stepSpec, maxAnisotropy, isSoftwareGl);
  const railMat = getThreeMaterial(findMaterial(st.railingMaterialId, customMaterials), maxAnisotropy, isSoftwareGl);
  const glassMat = getThreeMaterial(findMaterial('mat-glass-clear', customMaterials), maxAnisotropy, isSoftwareGl);
  const tileM = getMaterialTileMeters(stepSpec);

  const totalRise = floorHeight + slabThickness;
  const halfSteps = Math.floor(st.stepsCount / 2);
  const riser = totalRise / st.stepsCount;
  const flightW = st.width * 0.44;
  const tread = Math.min(st.treadDepth, (st.length - 0.85) / Math.max(1, halfSteps));

  for (let i = 0; i < halfSteps; i++) {
    const h = (i + 1) * riser;
    const step = new THREE.Mesh(makeWorldBox(flightW, riser, tread + 0.025, tileM), stepMat);
    step.position.set(flightW * 0.5, h - riser * 0.5, 0.25 + i * tread);
    step.castShadow = true;
    step.receiveShadow = true;
    g.add(step);
  }

  const midY = halfSteps * riser;
  const landing = new THREE.Mesh(makeWorldBox(st.width, 0.16, 0.88, tileM), stepMat);
  landing.position.set(st.width * 0.5, midY - 0.08, st.length - 0.44);
  landing.castShadow = true;
  landing.receiveShadow = true;
  g.add(landing);

  const remSteps = st.stepsCount - halfSteps;
  for (let i = 0; i < remSteps; i++) {
    const h = midY + (i + 1) * riser;
    const step = new THREE.Mesh(makeWorldBox(flightW, riser, tread + 0.025, tileM), stepMat);
    step.position.set(st.width - flightW * 0.5, h - riser * 0.5, st.length - 0.9 - i * tread);
    step.castShadow = true;
    step.receiveShadow = true;
    g.add(step);
  }

  // Central glass balustrade + bronze handrail on both flights
  const railHeight = 0.86;
  const spanLen = Math.max(0.2, halfSteps * tread);
  const pitch = Math.atan2(midY, spanLen);

  const handrail1 = new THREE.Mesh(makeWorldBox(0.055, 0.055, spanLen, 1.5), railMat);
  handrail1.position.set(flightW + 0.04, midY * 0.5 + railHeight, 0.25 + spanLen * 0.5);
  handrail1.rotation.x = -pitch;
  g.add(handrail1);

  const balustrade1 = new THREE.Mesh(new THREE.BoxGeometry(0.024, railHeight * 0.8, spanLen), glassMat);
  balustrade1.position.set(flightW + 0.04, midY * 0.5 + railHeight * 0.42, 0.25 + spanLen * 0.5);
  balustrade1.rotation.x = -pitch;
  g.add(balustrade1);

  const handrail2 = new THREE.Mesh(makeWorldBox(0.055, 0.055, spanLen, 1.5), railMat);
  handrail2.position.set(st.width - flightW - 0.04, midY * 1.5 + railHeight, st.length - 0.9 - spanLen * 0.5);
  handrail2.rotation.x = pitch;
  g.add(handrail2);

  g.position.set(st.position.x, 0, st.position.z);
  g.rotation.y = st.rotation;
  return g;
}

function buildBalconyRailing(
  room: Room,
  building: CanonicalBuilding,
  customMaterials: MaterialSpec[],
  maxAnisotropy: number,
  isSoftwareGl: boolean,
): THREE.Group {
  const g = new THREE.Group();
  const b = computeRoomBounds(room.boundary);
  const railH = 1.05;
  const style = building.exterior.railingStyle;
  const metalMat = getThreeMaterial(findMaterial('mat-metal-bronze', customMaterials), maxAnisotropy, isSoftwareGl);
  const glassMat = getThreeMaterial(findMaterial('mat-glass-clear', customMaterials), maxAnisotropy, isSoftwareGl);
  const wallMat = getThreeMaterial(findMaterial(building.exterior.facadeMaterialId, customMaterials), maxAnisotropy, isSoftwareGl);

  const isRear = b.centerZ < building.footprint.depth * 0.25;
  const outerZ = isRear ? b.minZ + 0.06 : b.maxZ - 0.06;

  const addSpan = (sx: number, sz: number, ex: number, ez: number) => {
    const len = Math.hypot(ex - sx, ez - sz);
    if (len < 0.2) return;
    const ang = Math.atan2(ez - sz, ex - sx);
    const span = new THREE.Group();
    span.position.set((sx + ex) * 0.5, 0, (sz + ez) * 0.5);
    span.rotation.y = -ang;

    if (style === 'solid_parapet') {
      const p = new THREE.Mesh(makeWorldBox(len, railH, 0.14, 2.2), wallMat);
      p.position.y = railH * 0.5;
      p.castShadow = true;
      span.add(p);
      const cap = new THREE.Mesh(makeWorldBox(len + 0.02, 0.055, 0.19, 1.5), metalMat);
      cap.position.y = railH + 0.02;
      span.add(cap);
    } else if (style === 'frameless_glass') {
      const pane = new THREE.Mesh(new THREE.BoxGeometry(len, railH - 0.08, 0.024), glassMat);
      pane.position.y = railH * 0.5;
      span.add(pane);
      const rail = new THREE.Mesh(makeWorldBox(len, 0.048, 0.062, 1.5), metalMat);
      rail.position.y = railH;
      span.add(rail);
      const posts = Math.max(2, Math.round(len / 1.8) + 1);
      for (let i = 0; i < posts; i++) {
        const px = -len * 0.5 + (i / (posts - 1)) * len;
        const post = new THREE.Mesh(makeWorldBox(0.045, railH, 0.045, 1.5), metalMat);
        post.position.set(px, railH * 0.5, 0);
        span.add(post);
      }
    } else {
      const railTop = new THREE.Mesh(makeWorldBox(len, 0.05, 0.06, 1.5), metalMat);
      railTop.position.y = railH;
      span.add(railTop);
      const railBot = new THREE.Mesh(makeWorldBox(len, 0.04, 0.05, 1.5), metalMat);
      railBot.position.y = 0.08;
      span.add(railBot);
      if (style === 'horizontal_louver') {
        for (let h = 0.25; h < railH - 0.08; h += 0.2) {
          const bar = new THREE.Mesh(makeWorldBox(len, 0.03, 0.04, 1.5), metalMat);
          bar.position.y = h;
          span.add(bar);
        }
      } else {
        const count = Math.max(3, Math.floor(len / 0.16));
        for (let i = 0; i <= count; i++) {
          const px = -len * 0.5 + (i / count) * len;
          const bar = new THREE.Mesh(makeWorldBox(0.025, railH - 0.08, 0.025, 1.5), metalMat);
          bar.position.set(px, railH * 0.5, 0);
          span.add(bar);
        }
      }
    }
    g.add(span);
  };

  addSpan(b.minX + 0.05, outerZ, b.maxX - 0.05, outerZ);
  addSpan(b.minX + 0.06, b.minZ + 0.05, b.minX + 0.06, b.maxZ - 0.05);
  addSpan(b.maxX - 0.06, b.minZ + 0.05, b.maxX - 0.06, b.maxZ - 0.05);
  return g;
}

export function buildCanonicalBuildingScene(
  building: CanonicalBuilding,
  customMaterials: MaterialSpec[],
  options: BuildSceneOptions,
): BuiltBuildingResult {
  const root = new THREE.Group();
  root.name = `building-${building.id}`;
  const floorGroups = new Map<string, THREE.Group>();
  const interactables: THREE.Object3D[] = [];

  const extFacadeSpec = findMaterial(building.exterior.facadeMaterialId, customMaterials);
  const accentCladSpec = findMaterial(building.exterior.accentCladdingMaterialId, customMaterials);
  const plinthSpec = findMaterial(building.exterior.plinthMaterialId, customMaterials);
  const concreteSpec = findMaterial('mat-concrete-arch', customMaterials);

  const extFacadeMat = getThreeMaterial(extFacadeSpec, options.maxAnisotropy, options.isSoftwareGl);
  const accentCladMat = getThreeMaterial(accentCladSpec, options.maxAnisotropy, options.isSoftwareGl);
  const plinthMat = getThreeMaterial(plinthSpec, options.maxAnisotropy, options.isSoftwareGl);
  const concreteMat = getThreeMaterial(concreteSpec, options.maxAnisotropy, options.isSoftwareGl);
  const bronzeMat = getThreeMaterial(
    findMaterial('mat-metal-bronze', customMaterials),
    options.maxAnisotropy,
    options.isSoftwareGl,
  );

  const extTileM = getMaterialTileMeters(extFacadeSpec);
  const accentTileM = getMaterialTileMeters(accentCladSpec);
  const plinthTileM = getMaterialTileMeters(plinthSpec);
  const concreteTileM = getMaterialTileMeters(concreteSpec);

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  building.floors.forEach((f) => {
    f.rooms.forEach((r) =>
      r.boundary.forEach((p) => {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
      }),
    );
  });
  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 10;
    minZ = 0;
    maxZ = 10;
  }
  const centerX = (minX + maxX) * 0.5;
  const centerZ = (minZ + maxZ) * 0.5;
  const fpW = maxX - minX;
  const fpD = maxZ - minZ;

  // ---------------- SITE, LAWN, DRIVEWAY, BOUNDARY WALL, TREES (NO UNRELATED TOWERS) ----------------
  const siteGroup = new THREE.Group();
  siteGroup.name = 'site-context';

  const plotW = Math.max(fpW + 8, building.plotDimensions.width + 2);
  const plotD = Math.max(fpD + 10, building.plotDimensions.depth + 2);

  const outerGroundMat = getSharedMaterial(
    'site-outer-ground',
    () => new THREE.MeshStandardMaterial({ color: '#1b1f26', roughness: 0.96, metalness: 0 }),
  );
  const outerGround = new THREE.Mesh(new THREE.PlaneGeometry(160, 160), outerGroundMat);
  outerGround.rotation.x = -Math.PI / 2;
  outerGround.position.set(centerX, -0.26, centerZ);
  outerGround.receiveShadow = true;
  siteGroup.add(outerGround);

  const lawnMat = getSharedMaterial(
    'site-lawn',
    () =>
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: createLawnTexture(options.maxAnisotropy),
        roughness: 0.94,
        metalness: 0,
      }),
  );
  const plotPad = new THREE.Mesh(new THREE.BoxGeometry(plotW, 0.14, plotD), lawnMat);
  plotPad.position.set(centerX, -0.19, centerZ + 1.1);
  plotPad.receiveShadow = true;
  siteGroup.add(plotPad);

  // Soft radial contact shadow decal grounding the entire building plinth on the lawn
  const siteAoMat = getSharedMaterial(
    'site-building-contact-ao',
    () =>
      new THREE.MeshBasicMaterial({
        map: getGroundContactAoTexture(),
        transparent: true,
        depthWrite: false,
        opacity: 0.65,
      }),
  );
  const siteAo = new THREE.Mesh(new THREE.PlaneGeometry(fpW + 3.2, fpD + 3.2), siteAoMat);
  siteAo.rotation.x = -Math.PI / 2;
  siteAo.position.set(centerX, -0.115, centerZ);
  siteGroup.add(siteAo);

  // Raised plinth with recessed reveal groove
  const plinth = new THREE.Mesh(makeWorldBox(fpW + 0.54, 0.2, fpD + 0.54, plinthTileM), plinthMat);
  plinth.position.set(centerX, -0.1, centerZ);
  plinth.receiveShadow = true;
  plinth.castShadow = true;
  siteGroup.add(plinth);

  const reveal = new THREE.Mesh(makeWorldBox(fpW + 0.42, 0.06, fpD + 0.42, 1.5), bronzeMat);
  reveal.position.set(centerX, -0.22, centerZ);
  siteGroup.add(reveal);

  // Front entry steps
  for (let s = 0; s < 2; s++) {
    const step = new THREE.Mesh(makeWorldBox(2.8, 0.1, 0.34, plinthTileM), plinthMat);
    step.position.set(centerX + 0.8, -0.05 - s * 0.08, maxZ + 0.38 + s * 0.32);
    step.receiveShadow = true;
    step.castShadow = true;
    siteGroup.add(step);
  }

  // Stone paved driveway & entry walkway
  if (building.exterior.showDriveway) {
    const drive = new THREE.Mesh(makeWorldBox(4.1, 0.06, 6.2, plinthTileM), plinthMat);
    drive.position.set(minX + 1.9, -0.09, maxZ + 2.8);
    drive.receiveShadow = true;
    siteGroup.add(drive);

    const walk = new THREE.Mesh(makeWorldBox(2.4, 0.06, 5.2, plinthTileM), plinthMat);
    walk.position.set(centerX + 0.8, -0.09, maxZ + 2.8);
    walk.receiveShadow = true;
    siteGroup.add(walk);
  }

  // Boundary compound wall with bronze coping trim
  if (building.exterior.showBoundaryWall) {
    const bwH = 1.45;
    const bwT = 0.2;
    const wallMinX = centerX - plotW * 0.5 + 0.1;
    const wallMaxX = centerX + plotW * 0.5 - 0.1;
    const wallMinZ = centerZ + 1.1 - plotD * 0.5 + 0.1;
    const wallMaxZ = centerZ + 1.1 + plotD * 0.5 - 0.1;

    const addBw = (cx: number, cz: number, w: number, d: number, mat = extFacadeMat, tileM = extTileM) => {
      const m = new THREE.Mesh(makeWorldBox(w, bwH, d, tileM), mat);
      m.position.set(cx, bwH * 0.5 - 0.16, cz);
      m.castShadow = true;
      m.receiveShadow = true;
      siteGroup.add(m);
      const cap = new THREE.Mesh(makeWorldBox(w + 0.04, 0.045, d + 0.04, 1.5), bronzeMat);
      cap.position.set(cx, bwH - 0.14, cz);
      siteGroup.add(cap);
    };
    addBw(centerX, wallMinZ, plotW, bwT);
    addBw(wallMinX, centerZ + 1.1, bwT, plotD);
    addBw(wallMaxX, centerZ + 1.1, bwT, plotD);
    addBw(wallMinX + 2.0, wallMaxZ, 4.0, bwT);
    addBw(wallMaxX - 3.0, wallMaxZ, 6.0, bwT);
    addBw(wallMinX + 4.1, wallMaxZ, 0.44, 0.44, plinthMat, plinthTileM);
    addBw(wallMaxX - 6.1, wallMaxZ, 0.44, 0.44, plinthMat, plinthTileM);
  }

  // Landscaping trees
  if (building.exterior.showLandscaping && building.exterior.treeDensity !== 'none') {
    const candidates = [
      { x: minX - 2.6, z: maxZ - 1.2, h: 5.4 },
      { x: maxX + 2.6, z: minZ + 2.0, h: 6.2 },
      { x: minX - 2.4, z: minZ + 1.2, h: 4.8 },
      { x: maxX + 2.5, z: maxZ - 2.2, h: 4.5 },
      { x: maxX + 2.2, z: maxZ + 2.6, h: 3.6 },
      { x: minX - 2.1, z: maxZ + 3.4, h: 4.2 },
    ];
    const count =
      building.exterior.treeDensity === 'minimal'
        ? 2
        : building.exterior.treeDensity === 'moderate'
          ? 4
          : candidates.length;
    candidates.slice(0, count).forEach((t, idx) => {
      const tree = buildArchitecturalTree(t.h, idx + 1, options.maxAnisotropy, options.isSoftwareGl);
      tree.position.set(t.x, -0.12, t.z);
      siteGroup.add(tree);
    });
  }

  // Outdoor warm bollard lights along walkway
  if (building.exterior.showOutdoorLighting) {
    const bollardGlow = getSharedMaterial(
      'site-bollard-glow',
      () =>
        new THREE.MeshStandardMaterial({
          color: '#ffdf9e',
          emissive: '#f5b855',
          emissiveIntensity: 1.5,
          roughness: 0.3,
        }),
    );
    const bollardPositions = [
      { x: minX + 4.1, z: maxZ + 1.6 },
      { x: maxX - 1.2, z: maxZ + 1.6 },
      { x: minX + 4.1, z: maxZ + 4.0 },
      { x: maxX - 1.2, z: maxZ + 4.0 },
    ];
    bollardPositions.forEach((p) => {
      const post = new THREE.Mesh(makeWorldBox(0.11, 0.58, 0.11, 1.2), bronzeMat);
      post.position.set(p.x, 0.2, p.z);
      siteGroup.add(post);
      const lens = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.12, 0.09), bollardGlow);
      lens.position.set(p.x, 0.44, p.z);
      siteGroup.add(lens);
    });
  }

  root.add(siteGroup);

  // ---------------- FLOORS ----------------
  const totalFloors = building.floors.length;

  building.floors.forEach((floor: Floor, floorIdx: number) => {
    const isVisible = !options.visibleFloorIds || options.visibleFloorIds.includes(floor.id);
    const fGroup = new THREE.Group();
    fGroup.name = `floor-${floor.id}`;
    fGroup.visible = isVisible;
    fGroup.userData = { floorId: floor.id, floorIdx, baseElevation: floor.elevation };
    const explodeOffset = floorIdx * options.explodedAmount * 2.8;
    fGroup.position.y = floor.elevation + explodeOffset;

    const lowerFloorHasStair = floorIdx > 0 && building.floors[floorIdx - 1].staircases.length > 0;

    // Exact polygon room floor slabs with world-space UVs (zero L-shape overlap!)
    floor.rooms.forEach((room) => {
      if (room.boundary.length < 3) return;
      const b = computeRoomBounds(room.boundary);
      if (b.width <= 0.1 || b.depth <= 0.1) return;

      const matSpec = findMaterial(room.floorMaterialId, customMaterials);
      const mat = getThreeMaterial(matSpec, options.maxAnisotropy, options.isSoftwareGl);
      const tileM = getMaterialTileMeters(matSpec);

      // Leave upper-floor stairwell bay open so lower stairs rise visibly through the cutout
      if (room.type === 'staircase' && lowerFloorHasStair) {
        // Build slim perimeter collar curb around stairwell opening
        const edgeRim = new THREE.Mesh(makeWorldBox(b.width, 0.08, 0.28, tileM), concreteMat);
        edgeRim.position.set(b.centerX, -0.04, b.minZ + 0.14);
        edgeRim.receiveShadow = true;
        fGroup.add(edgeRim);

        // Glass safety guard along open landing west edge
        const glassMat = getThreeMaterial(findMaterial('mat-glass-clear', customMaterials), options.maxAnisotropy, options.isSoftwareGl);
        const guard = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.92, b.depth * 0.48), glassMat);
        guard.position.set(b.minX + 0.06, 0.46, b.maxZ - b.depth * 0.26);
        fGroup.add(guard);
      } else {
        const slabGeo = buildPolygonSlabGeometry(room.boundary, floor.slabThickness, tileM);
        const slab = new THREE.Mesh(slabGeo, mat);
        slab.name = `RoomSlab_${room.name.replace(/[^a-zA-Z0-9]+/g, '_')}_${room.id}`;
        slab.receiveShadow = true;
        slab.castShadow = floorIdx > 0;
        slab.userData = {
          kind: 'room',
          roomId: room.id,
          floorId: floor.id,
          label: room.name,
        };
        fGroup.add(slab);
        interactables.push(slab);
      }

      // Selection highlight rim tracing exact polygon perimeter
      if (options.selectedId && options.selectedId === room.id) {
        fGroup.add(buildPolygonOutline(room.boundary, 0.05, '#c9a25e'));
      }

      if (room.type === 'balcony') {
        fGroup.add(buildBalconyRailing(room, building, customMaterials, options.maxAnisotropy, options.isSoftwareGl));
      }

      if (
        options.showCeilings &&
        options.explodedAmount < 0.05 &&
        room.type !== 'balcony' &&
        room.type !== 'utility' &&
        room.type !== 'staircase'
      ) {
        const ceilSpec =
          room.type === 'verandah' || room.type === 'parking'
            ? accentCladSpec
            : findMaterial('mat-paint-warm-white', customMaterials);
        const ceilMat = getThreeMaterial(ceilSpec, options.maxAnisotropy, options.isSoftwareGl);
        const ceilGeo = buildPolygonSlabGeometry(room.boundary, 0.04, getMaterialTileMeters(ceilSpec));
        const ceil = new THREE.Mesh(ceilGeo, ceilMat);
        ceil.name = `Ceiling_${room.name.replace(/[^a-zA-Z0-9]+/g, '_')}_${room.id}`;
        ceil.position.y = floor.height;
        fGroup.add(ceil);
      }

      if (options.showLabels) {
        const label = createLabelSprite(room.name, `${room.area.toFixed(1)} m²`);
        label.position.set(b.centerX, floor.height * 0.62, b.centerZ);
        fGroup.add(label);
      }
    });

    // Walls split cleanly around every opening with world-space UV tiling
    floor.walls.forEach((wall) => {
      const len = wallLength(wall);
      if (len < 0.05) return;
      const ang = wallAngle(wall);
      const ux = Math.cos(ang);
      const uz = Math.sin(ang);

      const wallSpec = wall.isExternal
        ? extFacadeSpec
        : findMaterial(wall.materialId, customMaterials);
      const wallMat = wall.isExternal
        ? extFacadeMat
        : getThreeMaterial(wallSpec, options.maxAnisotropy, options.isSoftwareGl);
      const wallTileM = getMaterialTileMeters(wallSpec);

      const segments = computeWallSegments(wall, floor.openings);
      segments.forEach((seg) => {
        const segLen = seg.endOffset - seg.startOffset;
        const segH = seg.topY - seg.bottomY;
        if (segLen <= 0.01 || segH <= 0.01) return;
        const mid = (seg.startOffset + seg.endOffset) * 0.5;
        const mesh = new THREE.Mesh(
          makeWorldBox(segLen, segH, wall.thickness, wallTileM),
          wallMat,
        );
        mesh.name = `Wall_${wall.id}_${seg.startOffset.toFixed(1)}`;
        mesh.position.set(
          wall.start.x + ux * mid,
          seg.bottomY + segH * 0.5,
          wall.start.z + uz * mid,
        );
        mesh.rotation.y = -ang;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData = {
          kind: 'wall',
          wallId: wall.id,
          floorId: floor.id,
          label: wall.isExternal ? 'Exterior Wall' : 'Interior Partition',
        };
        fGroup.add(mesh);
        interactables.push(mesh);
      });

      if (options.selectedId && options.selectedId === wall.id) {
        const edge = new THREE.LineSegments(
          new THREE.EdgesGeometry(new THREE.BoxGeometry(len, wall.height, wall.thickness + 0.04)),
          new THREE.LineBasicMaterial({ color: '#c9a25e' }),
        );
        edge.position.set((wall.start.x + wall.end.x) * 0.5, wall.height * 0.5, (wall.start.z + wall.end.z) * 0.5);
        edge.rotation.y = -ang;
        fGroup.add(edge);
      }
    });

    // Openings with chajja sunshades, sills, frames & entry canopy
    floor.openings.forEach((op) => {
      const parentWall = floor.walls.find((w) => w.id === op.wallId);
      if (!parentWall) return;
      const opGroup = buildOpeningAssembly(
        op,
        parentWall,
        customMaterials,
        building.exterior.windowStyle,
        options.maxAnisotropy,
        options.isSoftwareGl,
      );
      opGroup.name = `Opening_${op.type}_${op.id}`;
      fGroup.add(opGroup);
      interactables.push(opGroup);
    });

    // Structural RCC columns
    floor.columns.forEach((col) => {
      const isSlate = col.materialId === 'mat-stone-slate';
      const colMat = isSlate ? plinthMat : concreteMat;
      const mesh = new THREE.Mesh(
        makeWorldBox(col.width, col.height, col.depth, isSlate ? plinthTileM : concreteTileM),
        colMat,
      );
      mesh.name = `Column_${col.id}`;
      mesh.position.set(col.position.x, col.height * 0.5, col.position.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      fGroup.add(mesh);
    });

    // Architectural teak louver accent screens & wall sconces on upper front elevation
    if (building.exterior.showLouvers && floorIdx === 1) {
      const louverXPositions = [minX + 0.35, minX + 0.52, minX + 0.69, maxX - 0.69, maxX - 0.52, maxX - 0.35];
      louverXPositions.forEach((lx) => {
        const fin = new THREE.Mesh(makeWorldBox(0.06, floor.height, 0.24, accentTileM), accentCladMat);
        fin.position.set(lx, floor.height * 0.5, maxZ - 0.08);
        fin.castShadow = true;
        fGroup.add(fin);
      });
    }

    if (building.exterior.showOutdoorLighting && floorIdx === 0) {
      const sconceGlow = getSharedMaterial(
        'facade-sconce-glow',
        () => new THREE.MeshStandardMaterial({ color: '#ffe8bf', emissive: '#f5b855', emissiveIntensity: 1.5 }),
      );
      for (const sx of [minX + 0.0, minX + 3.6, maxX - 0.0]) {
        const body = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.28, 0.1), bronzeMat);
        body.position.set(sx, 2.05, maxZ + 0.18);
        fGroup.add(body);
        const cap = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.04, 0.08), sconceGlow);
        cap.position.set(sx, 1.9, maxZ + 0.18);
        fGroup.add(cap);
      }
    }

    // Dog-leg staircase core
    floor.staircases.forEach((st) => {
      if (floorIdx < totalFloors - 1 || totalFloors === 1) {
        const stairNode = buildStaircaseAssembly(
          st,
          floor.height,
          floor.slabThickness,
          customMaterials,
          options.maxAnisotropy,
          options.isSoftwareGl,
        );
        stairNode.name = `Staircase_${st.id}`;
        fGroup.add(stairNode);
      }
    });

    // Horizontal architectural cornice & slab fascia separating floors
    if (floorIdx > 0) {
      const fascia = new THREE.Mesh(makeWorldBox(fpW + 0.62, 0.24, fpD - 0.85, concreteTileM), concreteMat);
      fascia.position.set(centerX, -0.1, centerZ);
      fascia.castShadow = true;
      fascia.receiveShadow = true;
      fGroup.add(fascia);

      const trim = new THREE.Mesh(makeWorldBox(fpW + 0.66, 0.04, fpD - 0.81, 1.5), bronzeMat);
      trim.position.set(centerX, -0.22, centerZ);
      fGroup.add(trim);
    }

    // Furniture (sculpted built-in + custom GLB/GLTF swap support)
    if (options.showFurniture) {
      floor.furniture.forEach((item) => {
        const fMesh = buildFurnitureGroup(
          item,
          customMaterials,
          options.maxAnisotropy,
          options.isSoftwareGl,
          options.onAsyncAssetReady,
        );
        fGroup.add(fMesh);
        interactables.push(fMesh);
        if (options.selectedId && options.selectedId === item.id) {
          const box = new THREE.LineSegments(
            new THREE.EdgesGeometry(
              new THREE.BoxGeometry(item.dimensions.width + 0.08, item.dimensions.height + 0.08, item.dimensions.depth + 0.08),
            ),
            new THREE.LineBasicMaterial({ color: '#c9a25e' }),
          );
          box.position.set(0, item.dimensions.height * 0.5, 0);
          fMesh.add(box);
        }
      });
    }

    root.add(fGroup);
    floorGroups.set(floor.id, fGroup);
  });

  // ---------------- ROOF & FACADE CROWN ----------------
  const roofGroup = new THREE.Group();
  roofGroup.name = 'roof-assembly';
  const topFloor = building.floors[building.floors.length - 1];
  const roofBaseY = topFloor ? topFloor.elevation + topFloor.height : 3.2;
  roofGroup.userData = { baseElevation: roofBaseY, floorIdx: building.floors.length };
  roofGroup.position.y = roofBaseY + building.floors.length * options.explodedAmount * 2.8;
  roofGroup.visible =
    options.showRoof && (!options.visibleFloorIds || options.visibleFloorIds.length === building.floors.length);

  const roofStyle = building.exterior.roofStyle;
  const overhang = roofStyle === 'cantilever_overhang' || roofStyle === 'pergola_terrace' ? 1.05 : 0.45;
  const roofSlab = new THREE.Mesh(
    makeWorldBox(fpW + overhang * 2, 0.28, fpD + overhang * 1.15, concreteTileM),
    concreteMat,
  );
  roofSlab.position.set(centerX, 0.14, centerZ);
  roofSlab.castShadow = true;
  roofSlab.receiveShadow = true;
  roofGroup.add(roofSlab);

  if (roofStyle === 'flat_parapet' || roofStyle === 'cantilever_overhang') {
    const pH = 0.82;
    const pT = 0.2;
    const rw = fpW + overhang * 2;
    const rd = fpD + overhang * 1.15;
    const pN = new THREE.Mesh(makeWorldBox(rw, pH, pT, extTileM), extFacadeMat);
    pN.position.set(centerX, 0.28 + pH * 0.5, centerZ - rd * 0.5 + pT * 0.5);
    const pS = pN.clone();
    pS.position.z = centerZ + rd * 0.5 - pT * 0.5;
    const pW = new THREE.Mesh(makeWorldBox(pT, pH, rd, extTileM), extFacadeMat);
    pW.position.set(centerX - rw * 0.5 + pT * 0.5, 0.28 + pH * 0.5, centerZ);
    const pE = pW.clone();
    pE.position.x = centerX + rw * 0.5 - pT * 0.5;
    roofGroup.add(pN, pS, pW, pE);

    const cN = new THREE.Mesh(makeWorldBox(rw + 0.08, 0.065, pT + 0.08, 1.5), bronzeMat);
    cN.position.set(centerX, 0.28 + pH + 0.03, centerZ - rd * 0.5 + pT * 0.5);
    const cS = cN.clone();
    cS.position.z = centerZ + rd * 0.5 - pT * 0.5;
    const cW = new THREE.Mesh(makeWorldBox(pT + 0.08, 0.065, rd + 0.08, 1.5), bronzeMat);
    cW.position.set(centerX - rw * 0.5 + pT * 0.5, 0.28 + pH + 0.03, centerZ);
    const cE = cW.clone();
    cE.position.x = centerX + rw * 0.5 - pT * 0.5;
    roofGroup.add(cN, cS, cW, cE);

    const deck = new THREE.Mesh(makeWorldBox(fpW * 0.52, 0.04, fpD * 0.44, accentTileM), accentCladMat);
    deck.position.set(minX + fpW * 0.3, 0.3, maxZ - fpD * 0.28);
    deck.receiveShadow = true;
    roofGroup.add(deck);

    const stairCore = topFloor?.staircases[0];
    if (stairCore) {
      const mx = stairCore.position.x + stairCore.width * 0.5;
      const mz = stairCore.position.z + stairCore.length * 0.5;
      const mw = stairCore.width + 0.28;
      const md = stairCore.length + 0.28;
      const mh = 2.35;
      const mumtyBody = new THREE.Mesh(makeWorldBox(mw, mh, md, extTileM), extFacadeMat);
      mumtyBody.position.set(mx, 0.28 + mh * 0.5, mz);
      mumtyBody.castShadow = true;
      mumtyBody.receiveShadow = true;
      roofGroup.add(mumtyBody);

      const mumtyCap = new THREE.Mesh(makeWorldBox(mw + 0.55, 0.16, md + 0.55, concreteTileM), concreteMat);
      mumtyCap.position.set(mx, 0.28 + mh + 0.08, mz);
      mumtyCap.castShadow = true;
      roofGroup.add(mumtyCap);

      const mumtyBand = new THREE.Mesh(makeWorldBox(mw + 0.04, 0.32, md + 0.04, accentTileM), accentCladMat);
      mumtyBand.position.set(mx, 0.28 + mh - 0.16, mz);
      roofGroup.add(mumtyBand);

      const glassSlot = getThreeMaterial(
        findMaterial('mat-glass-clear', customMaterials),
        options.maxAnisotropy,
        options.isSoftwareGl,
      );
      const stairWinFrame = new THREE.Mesh(makeWorldBox(0.92, 1.5, 0.1, 1.5), bronzeMat);
      stairWinFrame.position.set(mx, 0.28 + 1.15, mz + md * 0.5 + 0.01);
      const stairWinGlass = new THREE.Mesh(new THREE.BoxGeometry(0.76, 1.34, 0.12), glassSlot);
      stairWinGlass.position.set(mx, 0.28 + 1.15, mz + md * 0.5 + 0.01);
      roofGroup.add(stairWinFrame, stairWinGlass);
    }
  } else if (roofStyle === 'pergola_terrace') {
    const beamCount = 9;
    const spanW = fpW + 1.4;
    for (let i = 0; i < beamCount; i++) {
      const bx = centerX - spanW * 0.46 + (i / (beamCount - 1)) * (spanW * 0.92);
      const beam = new THREE.Mesh(makeWorldBox(0.14, 0.26, fpD * 0.42, accentTileM), accentCladMat);
      beam.position.set(bx, 0.42, maxZ - 1.1);
      beam.castShadow = true;
      roofGroup.add(beam);
    }
  } else if (roofStyle === 'sloped_hip') {
    const cone = new THREE.Mesh(new THREE.ConeGeometry(Math.max(fpW, fpD) * 0.78, 2.6, 4), accentCladMat);
    cone.rotation.y = Math.PI / 4;
    cone.position.set(centerX, 1.55, centerZ);
    cone.castShadow = true;
    roofGroup.add(cone);
  }

  root.add(roofGroup);

  if (options.showDimensions) {
    const dimMat = getSharedMaterial('dim-line-gold', () => new THREE.LineBasicMaterial({ color: '#c9a25e' }));
    const ptsX = [new THREE.Vector3(minX, 0.12, maxZ + 0.8), new THREE.Vector3(maxX, 0.12, maxZ + 0.8)];
    root.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(ptsX), dimMat));
    const widthSprite = createLabelSprite(`${fpW.toFixed(2)} m`, 'Footprint Width');
    widthSprite.position.set(centerX, 0.45, maxZ + 0.9);
    widthSprite.scale.set(2.1, 0.52, 1);
    root.add(widthSprite);

    const ptsZ = [new THREE.Vector3(maxX + 0.8, 0.12, minZ), new THREE.Vector3(maxX + 0.8, 0.12, maxZ)];
    root.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(ptsZ), dimMat));
    const depthSprite = createLabelSprite(`${fpD.toFixed(2)} m`, 'Footprint Depth');
    depthSprite.position.set(maxX + 1.1, 0.45, centerZ);
    depthSprite.scale.set(2.1, 0.52, 1);
    root.add(depthSprite);
  }

  const totalHeight = roofBaseY + (options.showRoof ? 1.4 : 0.3);
  return {
    root,
    floorGroups,
    roofGroup,
    interactables,
    center: new THREE.Vector3(centerX, totalHeight * 0.42, centerZ),
    size: new THREE.Vector3(fpW, totalHeight, fpD),
  };
}
